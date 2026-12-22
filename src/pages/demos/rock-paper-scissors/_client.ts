// Talks to rps-backend: HTTP, the WebSocket, and reconnecting. Nothing in here
// knows about the page. The API is documented at
// https://github.com/hamologist/rps-backend/blob/main/docs/API.md
import { API_URL, WS_URL } from './_config';
import type { Credentials, Player } from './_storage';

export type Move = 'ROCK' | 'PAPER' | 'SCISSORS';
export type Seat = 'HOST' | 'GUEST';
export type Status =
  | 'WAITING_FOR_GUEST_TO_JOIN'
  | 'ACTIVE'
  | 'COMPLETE'
  | 'HOST_ISSUED_REMATCH'
  | 'GUEST_ISSUED_REMATCH'
  | 'CLOSED';

export interface PlayerView {
  player_id: string;
  display_name: string;
  connected: boolean;
  locked_in: boolean;
  move: Move | null;
  wins: number;
}

export interface Snapshot {
  game_id: string;
  status: Status;
  game_state: 'WAITING_FOR_MOVES' | 'HOST_WON' | 'GUEST_WON' | 'DRAW';
  you: Seat;
  host: PlayerView | null;
  guest: PlayerView | null;
  draws: number;
}

// `code` is the server's error code, or one of ours: `unreachable`, `timeout`
// and `connection_lost`.
export class RpsError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
  }
}

const REQUEST_TIMEOUT = 10_000;
const REPLY_TIMEOUT = 5_000;
const FIRST_RETRY = 500;
const LONGEST_RETRY = 15_000;
const CHECK_INTERVAL = 10_000;
const ATTEMPTS_BEFORE_GIVING_UP = 3;

async function post<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  let data: any;
  try {
    response = await fetch(API_URL + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    data = await response.json();
  } catch {
    throw new RpsError('unreachable');
  }
  if (!response.ok) {
    throw new RpsError(data?.error?.code ?? 'unreachable', response.status);
  }
  return data;
}

const playerCredentials = ({ id, secret }: Credentials) => ({ player_id: id, player_secret: secret });
const gameCredentials = ({ id, secret }: Credentials) => ({ game_id: id, game_secret: secret });

export async function createPlayer(username: string): Promise<Player> {
  const { id, secret, display_name } = await post<Player>('/players', { username });
  return { id, secret, display_name };
}

export function verifyPlayer(player: Credentials): Promise<unknown> {
  return post('/players/verify', playerCredentials(player));
}

export async function createGame(player: Credentials): Promise<Credentials> {
  const { id, secret } = await post<Credentials>('/games', playerCredentials(player));
  return { id, secret };
}

export function verifyGame(game: Credentials): Promise<{ status: Status; host_display_name: string | null }> {
  return post('/games/verify', gameCredentials(game));
}

interface PendingReply {
  resolve(payload: any): void;
  reject(error: RpsError): void;
  timer: number;
}

// One WebSocket. Matches replies to actions, and reports its end exactly once.
class Socket {
  authenticated = false;
  readonly opened: Promise<void>;

  #ws = new WebSocket(WS_URL);
  #pending = new Map<string, PendingReply>();
  #nextId = 1;
  #onClose: (code: number) => void;

  constructor(onEvent: (type: string, payload: any) => void, onClose: (code: number) => void) {
    this.#onClose = onClose;
    this.opened = new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new RpsError('timeout')), REQUEST_TIMEOUT);
      this.#ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      this.#ws.onclose = ({ code }) => {
        clearTimeout(timer);
        this.#onClose(code);
        this.#rejectPending();
        reject(new RpsError('connection_lost'));
      };
    });
    this.#ws.onmessage = ({ data }) => {
      const { type, request_id, payload } = JSON.parse(data);
      if (request_id === undefined) {
        onEvent(type, payload);
        return;
      }
      const reply = this.#pending.get(request_id);
      if (!reply) {
        return;
      }
      this.#pending.delete(request_id);
      clearTimeout(reply.timer);
      if (type === 'error') {
        reply.reject(new RpsError(payload.code));
      } else {
        reply.resolve(payload);
      }
    };
  }

  send(action: string, payload: object): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.#ws.readyState !== WebSocket.OPEN) {
        reject(new RpsError('connection_lost'));
        return;
      }
      const request_id = String(this.#nextId++);
      const timer = window.setTimeout(() => {
        this.#pending.delete(request_id);
        reject(new RpsError('timeout'));
      }, REPLY_TIMEOUT);
      this.#pending.set(request_id, { resolve, reject, timer });
      this.#ws.send(JSON.stringify({ action, request_id, payload }));
    });
  }

  // Closes without calling `onClose`. A dead connection can take minutes to
  // report its own end, so nobody should wait for it.
  close() {
    this.#onClose = () => {};
    this.#ws.onmessage = null;
    this.#ws.close();
    this.#rejectPending();
  }

  #rejectPending() {
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new RpsError('connection_lost'));
    }
    this.#pending.clear();
  }
}

// Ends a game that isn't the current one, over a connection of its own.
export async function leaveGame(player: Credentials, game: Credentials): Promise<void> {
  const socket = new Socket(() => {}, () => {});
  try {
    await socket.opened;
    await socket.send('player::authenticate', playerCredentials(player));
    await socket.send('game::connect', gameCredentials(game));
    await socket.send('game::leave', {});
  } finally {
    socket.close();
  }
}

export interface GameClientHandlers<Target extends Credentials> {
  // Picks the game to join. Runs on every connection, once authenticated.
  chooseGame(): Promise<Target>;
  joined(target: Target, snapshot: Snapshot): void;
  // The game can't be joined: `invalid_game_credentials`, `game_closed` or `game_full`.
  rejected(target: Target, code: string): void;
  event(type: string, payload: any): void;
  // The connection was lost and is being reopened.
  dropped(): void;
  // Gave up. Only happens before the game was ever joined, or after a bug.
  unreachable(): void;
  // The player is invalid or expired.
  signedOut(): void;
  // The player connected somewhere else.
  replaced(): void;
  // The current game expired.
  expired(): void;
}

const REJECTIONS = ['invalid_game_credentials', 'game_closed', 'game_full'];

// Keeps a player connected to one game at a time.
export class GameClient<Target extends Credentials> {
  #handlers: GameClientHandlers<Target>;
  #socket: Socket | null = null;
  #player: Player | null = null;
  // Whether we should be in a game, and so whether a lost connection matters.
  #wanted = false;
  // Whether we have been in the game since `enter`.
  #joined = false;
  #failures = 0;
  #retryTimer: number | undefined;
  #checkTimer: number | undefined;

  constructor(handlers: GameClientHandlers<Target>) {
    this.#handlers = handlers;
  }

  // Joins the game picked by `chooseGame`, on the open connection if there is one.
  enter(player: Player) {
    this.#player = player;
    this.#wanted = true;
    this.#joined = false;
    this.#failures = 0;
    if (this.#socket?.authenticated) {
      this.refresh();
    } else {
      this.#connect();
    }
  }

  // Asks for a fresh snapshot, which arrives through `joined`.
  refresh() {
    const socket = this.#socket;
    if (this.#wanted && socket?.authenticated) {
      this.#attempt(socket, () => this.#join(socket));
    }
  }

  // Call when the page becomes visible or the network returns. Reconnects now
  // instead of waiting, or checks that an open connection isn't really dead.
  wake() {
    if (this.#retryTimer !== undefined) {
      this.#connect();
    } else if (this.#joined) {
      this.refresh();
    }
  }

  // Sends a game action. It is never resent: after a lost connection, the next
  // snapshot shows whether it counted.
  async act(action: string, payload: object = {}): Promise<void> {
    const socket = this.#socket;
    if (!socket?.authenticated) {
      throw new RpsError('connection_lost');
    }
    try {
      await socket.send(action, payload);
    } catch (error) {
      if (codeOf(error) === 'timeout' && socket === this.#socket) {
        this.#abandonSocket();
      }
      throw error;
    }
  }

  // The game is over. Keeps the connection for the next one.
  release() {
    this.#wanted = false;
    this.#joined = false;
    this.#cancelRetry();
    clearTimeout(this.#checkTimer);
  }

  stop() {
    this.release();
    this.#socket?.close();
    this.#socket = null;
  }

  #connect() {
    this.#cancelRetry();
    this.#socket?.close();
    const socket: Socket = new Socket(
      (type, payload) => {
        if (socket === this.#socket) {
          this.#handlers.event(type, payload);
        }
      },
      (code) => {
        if (socket === this.#socket) {
          this.#socket = null;
          this.#handleClose(code);
        }
      },
    );
    this.#socket = socket;
    this.#attempt(socket, async () => {
      await socket.opened;
      await socket.send('player::authenticate', playerCredentials(this.#player!));
      socket.authenticated = true;
      await this.#join(socket);
    });
  }

  async #join(socket: Socket) {
    const target = await this.#handlers.chooseGame();
    if (socket !== this.#socket || !this.#wanted) {
      return;
    }
    let snapshot: Snapshot;
    try {
      snapshot = await socket.send('game::connect', gameCredentials(target));
    } catch (error) {
      if (socket === this.#socket && this.#wanted && REJECTIONS.includes(codeOf(error))) {
        this.release();
        this.#handlers.rejected(target, codeOf(error));
        return;
      }
      throw error;
    }
    if (socket === this.#socket && this.#wanted) {
      this.#joined = true;
      this.#failures = 0;
      this.#scheduleCheck(socket);
      this.#handlers.joined(target, snapshot);
    }
  }

  // A connection can die without the browser noticing, and someone waiting for
  // their opponent sends nothing that would reveal it. So ask for a reply.
  #scheduleCheck(socket: Socket) {
    clearTimeout(this.#checkTimer);
    this.#checkTimer = window.setTimeout(async () => {
      try {
        // Always fails with `already_authenticated`. Unlike other actions, that
        // doesn't count as activity, so an open page can't keep a game from expiring.
        await socket.send('player::authenticate', {});
      } catch (error) {
        if (socket !== this.#socket || !this.#wanted) {
          return;
        }
        if (codeOf(error) === 'timeout') {
          this.#abandonSocket();
          return;
        }
      }
      if (socket === this.#socket && this.#wanted) {
        this.#scheduleCheck(socket);
      }
    }, CHECK_INTERVAL);
  }

  async #attempt(socket: Socket, steps: () => Promise<void>) {
    try {
      await steps();
    } catch (error) {
      if (socket !== this.#socket) {
        return; // The connection closed, which is handled already.
      }
      if (codeOf(error) === 'invalid_credentials') {
        this.stop();
        this.#handlers.signedOut();
      } else {
        this.#abandonSocket();
      }
    }
  }

  #handleClose(code: number) {
    switch (code) {
      case 4000:
        this.stop();
        this.#handlers.replaced();
        break;
      case 4002:
        this.stop();
        this.#handlers.signedOut();
        break;
      case 4003:
        this.stop();
        this.#handlers.expired();
        break;
      case 1009:
        this.stop();
        this.#handlers.unreachable();
        break;
      default:
        this.#retry();
    }
  }

  #abandonSocket() {
    this.#socket?.close();
    this.#socket = null;
    this.#retry();
  }

  #retry() {
    if (!this.#wanted) {
      return;
    }
    this.#failures++;
    if (!this.#joined && this.#failures >= ATTEMPTS_BEFORE_GIVING_UP) {
      this.stop();
      this.#handlers.unreachable();
      return;
    }
    const wait = FIRST_RETRY * 2 ** (this.#failures - 1) * (1 + Math.random() * 0.2);
    this.#retryTimer = window.setTimeout(() => this.#connect(), Math.min(wait, LONGEST_RETRY));
    if (this.#joined) {
      this.#handlers.dropped();
    }
  }

  #cancelRetry() {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }
}

export function codeOf(error: unknown): string {
  if (error instanceof RpsError) {
    return error.code;
  }
  throw error;
}
