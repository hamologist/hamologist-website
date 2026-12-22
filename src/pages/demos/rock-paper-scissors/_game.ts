// The page: decides which screen to show and draws it. All game state comes from
// the latest snapshot sent by the backend.
import {
  codeOf, createGame, createPlayer, GameClient, RpsError, verifyGame, verifyPlayer,
  type Move, type Snapshot,
} from './_client';
import { inviteLink, savedGame, savedInvite, savedPlayer, takeInviteFromAddress, type Credentials } from './_storage';
import {
  describeChange, finalScore, hasResult, issuedRematch, me, MOVE_NAMES, opponent, opponentName, resultDetail,
  resultHeading, splitName, USERNAME_HINT, usernameProblem, winner,
} from './_wording';

type Screen =
  | { name: 'loading' }
  | { name: 'username'; invited: boolean; host: string | null }
  | { name: 'game' }
  | { name: 'over'; reason: 'left' | 'player_expired' | 'you_left' | 'ended' | 'expired' }
  | { name: 'bad_invite'; reason: 'full' | 'ended' | 'not_found' }
  | { name: 'other_tab' }
  | { name: 'unreachable' };

// The screens for a game in progress.
type GameView =
  | 'waiting' | 'choosing' | 'locked' | 'reveal'
  | 'result' | 'rematch_asked' | 'rematch_offered' | 'rematch_declined';

interface Target extends Credentials {
  invite: boolean;
}

interface Reveal {
  before: Snapshot;
  after: Snapshot;
  // How many of REVEAL_WORDS have been reached.
  step: number;
  timers: number[];
}

const REVEAL_WORDS = ['', 'Rock…', 'Paper…', 'Scissors…', 'Shoot!'];
const REVEAL_BEAT = 500;
const REVEAL_LENGTH = 2900;
const SHOOT = REVEAL_WORDS.length - 1;

// Hides the flicker of an opponent who is only reloading.
const OFFLINE_DELAY = 2000;

const BAD_INVITE = {
  full: ['This game is full', 'Two people are already playing. You can start your own game and invite someone.'],
  ended: ['This game has ended', 'You can start your own game and invite someone.'],
  not_found: [
    "This link doesn't work",
    'It may be incomplete, or the game may have expired. You can start your own game and invite someone.',
  ],
};

const isUsable = (element: HTMLElement) => element.checkVisibility({ visibilityProperty: true }) && !element.matches(':disabled');

export class RockPaperScissors extends HTMLElement {
  #screen: Screen = { name: 'loading' };
  // The latest snapshot, and the one that is drawn. They differ during a reveal.
  #snapshot: Snapshot | null = null;
  #drawn: Snapshot | null = null;
  #reveal: Reveal | null = null;

  // Chosen but not sent.
  #pick: Move | null = null;
  #confirmingLeave = false;
  #declined = false;
  // Waiting for the backend, so nothing else may be sent.
  #busy = false;
  #online = false;
  #opponentOffline = false;
  #offlineTimer: number | undefined;
  #copiedTimer: number | undefined;
  #usernameError: string | null = null;

  // Counts fresh starts, so that work begun before the latest one can tell.
  #run = 0;
  #shownKey = '';
  #lastFocused: HTMLElement | null = null;

  #client = new GameClient<Target>({
    chooseGame: () => this.#chooseGame(),
    joined: ({ id, secret, invite }, snapshot) => {
      savedGame.set({ id, secret });
      if (invite) {
        savedInvite.clear();
      }
      this.#receive(snapshot);
    },
    rejected: ({ invite }, code) => {
      if (invite) {
        const reasons = { game_full: 'full', game_closed: 'ended' } as const;
        this.#rejectInvite(reasons[code as keyof typeof reasons] ?? 'not_found');
      } else {
        this.#endGame('ended');
      }
    },
    event: (type, payload) => {
      if (type === 'game::state') {
        this.#receive(payload);
      } else if (type === 'game::closed') {
        this.#endGame(payload.reason === 'player_expired' ? 'player_expired' : 'left');
      } else if (type === 'game::opponent_disconnected') {
        this.#opponentDropped();
      }
      // The other events are always followed by a snapshot, or by a close code,
      // that says the same thing.
    },
    dropped: () => {
      if (this.#online) {
        this.#online = false;
        this.#announce('Connection lost. Reconnecting…');
      }
      this.#busy = false;
      this.#render();
    },
    unreachable: () => this.#show({ name: 'unreachable' }),
    signedOut: () => {
      savedPlayer.clear();
      savedGame.clear();
      this.#forgetSnapshot();
      this.#askForUsername();
    },
    replaced: () => this.#show({ name: 'other_tab' }),
    expired: () => this.#endGame('expired'),
  });

  connectedCallback() {
    this.#find('username-form').addEventListener('submit', (event) => {
      event.preventDefault();
      this.#submitUsername();
    });
    this.#find('username').addEventListener('input', () => {
      if (this.#usernameError) {
        this.#usernameError = null;
        this.#render();
      }
    });

    for (const button of this.#moveButtons()) {
      button.addEventListener('click', () => {
        this.#pick = button.dataset.move as Move;
        this.#render();
      });
    }
    this.#onClick('lock-in', () => this.#act('game::move', { move: this.#pick }));
    this.#onClick('rematch', () => this.#act('game::rematch'));
    this.#onClick('accept', () => this.#act('game::rematch'));
    this.#onClick('decline', () => this.#act('game::rematch_decline'));
    this.#onClick('leave', () => this.#confirmLeave(true));
    this.#onClick('keep-playing', () => this.#confirmLeave(false));
    this.#onClick('confirm-leave', () => this.#leave());
    this.#onClick('copy', () => this.#copyLink());
    this.#onClick('share', () => {
      // Rejects when the person closes the share sheet, which is fine.
      navigator.share({ url: this.#find<HTMLInputElement>('link').value }).catch(() => {});
    });
    this.#onClick('notice-action', () => this.#noticeAction());
    this.#find('share').hidden = !('share' in navigator);

    this.#watchFocus();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        this.#client.wake();
      }
    });
    window.addEventListener('online', () => this.#client.wake());
    // Pasting an invite into a tab that has the page open doesn't reload it.
    window.addEventListener('hashchange', () => {
      if (takeInviteFromAddress()) {
        this.#start();
      }
    });

    takeInviteFromAddress();
    this.#start();
  }

  // Starting up

  async #start() {
    const run = ++this.#run;
    this.#client.stop();
    this.#forgetSnapshot();
    this.#show({ name: 'loading' });

    const player = savedPlayer.get();
    if (!player) {
      await this.#askForUsername();
      return;
    }
    try {
      await verifyPlayer(player);
    } catch (error) {
      if (run !== this.#run) {
        return;
      }
      if (!(error instanceof RpsError) || error.status !== 401) {
        this.#show({ name: 'unreachable' });
        return;
      }
      savedPlayer.clear();
      savedGame.clear();
      await this.#askForUsername();
      return;
    }
    if (run === this.#run) {
      this.#client.enter(player);
    }
  }

  async #askForUsername() {
    const run = this.#run;
    const invite = savedInvite.get();
    this.#usernameError = null;
    if (!invite) {
      this.#show({ name: 'username', invited: false, host: null });
      return;
    }
    try {
      const { status, host_display_name } = await verifyGame(invite);
      if (run !== this.#run) {
        return;
      }
      if (status === 'WAITING_FOR_GUEST_TO_JOIN') {
        this.#show({ name: 'username', invited: true, host: host_display_name });
      } else {
        this.#rejectInvite(status === 'CLOSED' ? 'ended' : 'full');
      }
    } catch (error) {
      if (run !== this.#run) {
        return;
      }
      if (error instanceof RpsError && error.status === 401) {
        this.#rejectInvite('not_found');
      } else {
        this.#show({ name: 'unreachable' });
      }
    }
  }

  async #submitUsername() {
    if (this.#busy) {
      return;
    }
    const run = this.#run;
    const input = this.#find<HTMLInputElement>('username');
    const name = input.value.trim();
    this.#usernameError = usernameProblem(name);
    if (this.#usernameError) {
      this.#render();
      input.focus();
      return;
    }

    this.#busy = true;
    this.#render();
    try {
      const player = await createPlayer(name);
      if (run === this.#run) {
        savedPlayer.set(player);
        this.#client.enter(player);
      }
    } catch (error) {
      if (run !== this.#run) {
        return;
      }
      const problems: Record<string, string> = {
        username_exhausted: 'That username is taken. Try another one.',
        invalid_username: USERNAME_HINT,
      };
      this.#usernameError = problems[codeOf(error)] ?? null;
      if (!this.#usernameError) {
        this.#show({ name: 'unreachable' });
        return;
      }
      this.#busy = false;
      this.#render();
      input.focus();
    }
  }

  async #chooseGame(): Promise<Target> {
    const invite = savedInvite.get();
    if (invite) {
      return { ...invite, invite: true };
    }
    let game = savedGame.get();
    if (!game) {
      const run = this.#run;
      game = await createGame(savedPlayer.get()!);
      if (run === this.#run) {
        savedGame.set(game);
      }
    }
    return { ...game, invite: false };
  }

  #rejectInvite(reason: 'full' | 'ended' | 'not_found') {
    savedInvite.clear();
    this.#show({ name: 'bad_invite', reason });
  }

  // The button on every screen that is only a message
  #noticeAction() {
    const player = savedPlayer.get();
    if (this.#screen.name === 'unreachable') {
      this.#start();
    } else if (player) {
      // Joins the saved game, or creates one.
      this.#busy = true;
      this.#render();
      this.#client.enter(player);
    } else {
      this.#askForUsername();
    }
  }

  // Playing

  #receive(snapshot: Snapshot) {
    const before = this.#snapshot?.game_id === snapshot.game_id ? this.#snapshot : null;
    if (!before) {
      this.#forgetSnapshot();
    } else {
      // An expired player is missing from the snapshot, but still has a name and a score.
      snapshot.host ??= before.host;
      snapshot.guest ??= before.guest;
    }
    this.#snapshot = snapshot;
    this.#busy = false;

    if (snapshot.status === 'CLOSED') {
      if (this.#screen.name === 'over') {
        this.#render();
      } else {
        this.#endGame('ended');
      }
      return;
    }

    this.#online = true;
    this.#screen = { name: 'game' };
    this.#trackOpponent(opponent(snapshot)?.connected ?? true);

    // The only way back from our own request to COMPLETE is that they declined.
    if (snapshot.status !== 'COMPLETE') {
      this.#declined = false;
    } else if (before && issuedRematch(before) === 'me') {
      this.#declined = true;
    }
    // A pick that was sent belongs to its own round.
    if (snapshot.status !== 'ACTIVE' || (before && me(before).locked_in && !me(snapshot).locked_in)) {
      this.#pick = null;
    }
    if (before?.status === 'ACTIVE' && hasResult(snapshot)) {
      this.#confirmingLeave = false;
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        this.#startReveal(before, snapshot);
      }
    }
    this.#render();
  }

  async #act(action: string, payload?: object) {
    if (this.#busy) {
      return;
    }
    const run = this.#run;
    this.#busy = true;
    this.#render();
    try {
      await this.#client.act(action, payload);
      // Stays busy until the snapshot that follows.
    } catch (error) {
      // Either we are out of step with the backend, and a fresh snapshot fixes
      // that, or the connection dropped and reconnecting brings one.
      codeOf(error);
      if (run === this.#run) {
        this.#client.refresh();
      }
    }
  }

  #confirmLeave(confirming: boolean) {
    this.#confirmingLeave = confirming;
    this.#render();
    this.#find(confirming ? 'keep-playing' : 'leave').focus();
  }

  async #leave() {
    if (this.#busy) {
      return;
    }
    const run = this.#run;
    this.#busy = true;
    this.#render();
    try {
      await this.#client.act('game::leave');
      if (run === this.#run) {
        this.#endGame('you_left');
      }
    } catch (error) {
      codeOf(error);
      if (run === this.#run) {
        this.#client.refresh();
      }
    }
  }

  #endGame(reason: (Screen & { name: 'over' })['reason']) {
    this.#client.release();
    savedGame.clear();
    // If the opponent is gone, a reveal still finishes before we say so.
    const opponentGone = reason === 'left' || reason === 'player_expired';
    if (this.#reveal && opponentGone) {
      this.#screen = { name: 'over', reason };
      return;
    }
    this.#show({ name: 'over', reason });
    if (reason !== 'you_left') {
      this.#announceGameOver();
    }
  }

  #opponentDropped() {
    clearTimeout(this.#offlineTimer);
    this.#offlineTimer = window.setTimeout(() => {
      this.#offlineTimer = undefined;
      this.#setOpponentOffline(true);
      this.#render();
    }, OFFLINE_DELAY);
  }

  #trackOpponent(connected: boolean) {
    if (connected) {
      clearTimeout(this.#offlineTimer);
      this.#offlineTimer = undefined;
      this.#setOpponentOffline(false);
    } else if (this.#offlineTimer === undefined) {
      this.#setOpponentOffline(true);
    }
  }

  #setOpponentOffline(offline: boolean) {
    if (offline === this.#opponentOffline) {
      return;
    }
    this.#opponentOffline = offline;
    if (this.#screen.name === 'game' && this.#snapshot) {
      const name = opponentName(this.#snapshot);
      this.#announce(offline ? `${name} lost connection. The game will wait for them.` : `${name} is back.`);
    }
  }

  // The reveal

  #startReveal(before: Snapshot, after: Snapshot) {
    this.#cancelReveal();
    const reveal: Reveal = { before, after, step: 0, timers: [] };
    const at = (time: number, run: () => void) => reveal.timers.push(window.setTimeout(run, time));
    for (let step = 1; step < REVEAL_WORDS.length; step++) {
      at(step * REVEAL_BEAT, () => {
        reveal.step = step;
        this.#render();
      });
    }
    at(REVEAL_LENGTH, () => {
      this.#reveal = null;
      this.#render();
      if (this.#screen.name === 'over') {
        this.#announceGameOver(describeChange(before, after, false));
      }
    });
    this.#reveal = reveal;
  }

  #cancelReveal() {
    this.#reveal?.timers.forEach(clearTimeout);
    this.#reveal = null;
  }

  // The invite link

  async #copyLink() {
    const link = this.#find<HTMLInputElement>('link');
    try {
      await navigator.clipboard.writeText(link.value);
    } catch {
      link.focus();
      link.select();
      return;
    }
    const button = this.#find('copy');
    button.textContent = 'Copied';
    clearTimeout(this.#copiedTimer);
    this.#copiedTimer = window.setTimeout(() => {
      button.textContent = 'Copy link';
    }, 2000);
  }

  // Drawing

  #forgetSnapshot() {
    this.#cancelReveal();
    clearTimeout(this.#offlineTimer);
    this.#offlineTimer = undefined;
    this.#snapshot = null;
    this.#drawn = null;
    this.#pick = null;
    this.#confirmingLeave = false;
    this.#declined = false;
    this.#opponentOffline = false;
  }

  // Changes to a screen that doesn't wait for a reveal.
  #show(screen: Screen) {
    this.#cancelReveal();
    this.#screen = screen;
    this.#busy = false;
    this.#render();
  }

  #render() {
    const screen = this.#screen;
    // The last reveal plays out even if the game is over.
    const inGame = this.#snapshot !== null && (screen.name === 'game' || this.#reveal !== null);
    const isNotice = !inGame && screen.name !== 'loading' && screen.name !== 'username' && screen.name !== 'game';

    this.#find('title-hands').hidden = inGame;
    this.#find('loading').hidden = inGame || screen.name !== 'loading';
    this.#find('username-form').hidden = inGame || screen.name !== 'username';
    this.#find('notice').hidden = !isNotice;
    this.#find('game').hidden = !inGame;

    let key: string = screen.name;
    let focusTarget: HTMLElement | null = null;
    if (inGame) {
      const view = this.#gameView(this.#snapshot!);
      this.#renderGame(view);
      key = `${this.#snapshot!.game_id} ${view}`;
      focusTarget = this.#find(view === 'waiting' ? 'invite-heading' : 'arena-heading');
    } else if (screen.name === 'username') {
      this.#renderUsername(screen);
      focusTarget = this.#find('username');
    } else if (isNotice) {
      this.#renderNotice();
      focusTarget = this.#find('notice-heading');
    }
    this.#renderBanner(inGame);
    this.#keepFocus(key, focusTarget);
  }

  #renderUsername({ invited, host }: Screen & { name: 'username' }) {
    const heading = this.#find('username-heading');
    if (!invited) {
      heading.textContent = 'Pick a username';
    } else {
      heading.textContent = host ? `${host} wants to play` : "You've been invited to play";
    }
    this.#text('username-intro', invited
      ? 'Pick a username to join the game.'
      : "You'll get a link to play against a friend.");
    this.#text('username-hint', this.#usernameError ?? USERNAME_HINT);
    this.#find('username-hint').toggleAttribute('data-error', this.#usernameError !== null);
    this.#find('username').setAttribute('aria-invalid', String(this.#usernameError !== null));
    const submit = this.#find<HTMLButtonElement>('username-submit');
    submit.textContent = invited ? 'Join game' : 'Start a game';
    submit.disabled = this.#busy;
  }

  #renderNotice() {
    const screen = this.#screen;
    let heading = '';
    let text = '';
    let action = '';
    switch (screen.name) {
      case 'over':
        [heading, text] = this.#gameOverWording(screen.reason);
        action = 'New game';
        break;
      case 'bad_invite':
        [heading, text] = BAD_INVITE[screen.reason];
        action = savedGame.get() ? 'Back to your game' : 'Start a new game';
        break;
      case 'other_tab':
        heading = "You're playing in another tab";
        text = 'This game can only be open in one tab at a time.';
        action = 'Play here instead';
        break;
      case 'unreachable':
        heading = "Can't reach the game server";
        text = 'Check your connection and try again.';
        action = 'Try again';
        break;
    }
    this.#text('notice-heading', heading);
    this.#text('notice-text', text);
    this.#find('notice-text').hidden = text === '';
    const button = this.#find<HTMLButtonElement>('notice-action');
    // Joining a game saves it first, which must not change the label mid-way.
    if (!this.#busy) {
      button.textContent = action;
    }
    button.disabled = this.#busy;
  }

  #gameOverWording(reason: (Screen & { name: 'over' })['reason']): [heading: string, text: string] {
    const snapshot = this.#snapshot;
    const name = snapshot ? opponentName(snapshot) : 'Your opponent';
    const heading = {
      left: `${name} left the game`,
      player_expired: `${name}'s session expired`,
      you_left: 'You left the game',
      ended: 'This game has ended',
      expired: 'This game expired',
    }[reason];
    // If we were waiting for their move when we lost touch, the round may have
    // finished without us, so our score could be wrong.
    const outdated = reason === 'ended' && snapshot?.status === 'ACTIVE' && me(snapshot).locked_in;
    return [heading, snapshot && !outdated ? finalScore(snapshot) : ''];
  }

  #gameView(snapshot: Snapshot): GameView {
    if (this.#reveal) {
      return 'reveal';
    }
    switch (snapshot.status) {
      case 'WAITING_FOR_GUEST_TO_JOIN':
        return 'waiting';
      case 'ACTIVE':
        return me(snapshot).locked_in ? 'locked' : 'choosing';
      case 'COMPLETE':
        return this.#declined ? 'rematch_declined' : 'result';
      default:
        return issuedRematch(snapshot) === 'me' ? 'rematch_asked' : 'rematch_offered';
    }
  }

  #renderGame(view: GameView) {
    const reveal = this.#reveal;
    // During a reveal, the score stays as it was and later snapshots wait.
    const snapshot = reveal?.before ?? this.#snapshot!;
    const waiting = view === 'waiting';
    const playing = view === 'choosing' || view === 'locked' || view === 'reveal';
    const blocked = this.#busy || !this.#online;

    this.#find('scores').hidden = waiting;
    this.#find('invite').hidden = !waiting;
    this.#find('play').hidden = waiting;
    if (waiting) {
      this.#renderInvite(snapshot);
    } else {
      this.#renderScores(snapshot, view);
    }
    this.#renderArena(snapshot, view);
    if (waiting) {
      return;
    }

    // The moves, or what happened
    const name = opponentName(snapshot);
    const pick = reveal ? me(reveal.after).move : me(snapshot).move ?? this.#pick;
    this.#find('moves').hidden = !playing;
    for (const button of this.#moveButtons()) {
      button.setAttribute('aria-pressed', String(button.dataset.move === pick));
      button.disabled = view !== 'choosing' || blocked;
    }
    const message = this.#find('message');
    message.hidden = playing;
    message.classList.toggle('font-semibold', view === 'rematch_offered');
    if (view === 'rematch_offered') {
      message.textContent = `${name} wants a rematch.`;
    } else if (view === 'rematch_declined') {
      message.textContent = `${name} declined the rematch.`;
    } else if (!playing) {
      message.textContent = resultDetail(snapshot);
    }

    // The main button, or what we are waiting for
    const lockIn = this.#find<HTMLButtonElement>('lock-in');
    lockIn.hidden = view !== 'choosing';
    lockIn.disabled = !pick || blocked;
    if (pick) {
      lockIn.textContent = `Lock in ${MOVE_NAMES[pick]}`;
    } else {
      lockIn.textContent = this.#online ? 'Pick a move first' : 'Lock in';
    }
    const status: Partial<Record<GameView, string>> = {
      locked: `Waiting for ${name} to choose…`,
      reveal: 'Both locked in',
      rematch_asked: `Waiting for ${name} to accept the rematch…`,
    };
    this.#text('waiting-for', status[view] ?? '');
    this.#find('waiting-for').hidden = status[view] === undefined;
    const rematch = this.#find<HTMLButtonElement>('rematch');
    rematch.hidden = view !== 'result' && view !== 'rematch_declined';
    rematch.disabled = blocked;
    rematch.textContent = view === 'rematch_declined' ? 'Ask again' : 'Rematch';
    this.#find('answers').hidden = view !== 'rematch_offered';
    this.#find<HTMLButtonElement>('accept').disabled = blocked;
    this.#find<HTMLButtonElement>('decline').disabled = blocked;

    // Leaving. Both versions keep their space, so that the panel doesn't jump.
    this.#find('leave').hidden = view === 'reveal';
    this.#find('leaving').hidden = view === 'reveal';
    this.#find('actions').classList.toggle('invisible', this.#confirmingLeave);
    this.#find('leaving').classList.toggle('invisible', !this.#confirmingLeave);
    this.#find<HTMLButtonElement>('confirm-leave').disabled = blocked;

    // Everything up to here is on screen now.
    if (!reveal) {
      if (this.#drawn && this.#drawn !== snapshot) {
        this.#announce(describeChange(this.#drawn, snapshot, view === 'rematch_declined' && issuedRematch(this.#drawn) === 'me'));
      }
      this.#drawn = snapshot;
    }
  }

  #renderInvite(snapshot: Snapshot) {
    this.#text('signed-in-as', me(snapshot).display_name);
    this.#find<HTMLInputElement>('link').value = inviteLink(savedGame.get()!);
    this.#drawn = snapshot;
  }

  #renderScores(snapshot: Snapshot, view: GameView) {
    const them = opponent(snapshot);
    for (const [side, player] of [['my', me(snapshot)], ['their', them]] as const) {
      const [name, number] = splitName(player);
      this.#text(`${side}-name`, name);
      this.#text(`${side}-number`, number);
      this.#text(`${side}-score`, String(player?.wins ?? 0));
    }
    this.#text('draws', `Draws: ${snapshot.draws}`);

    let status = 'Online';
    if (view === 'reveal') {
      status = 'Ready';
    } else if (this.#opponentOffline) {
      status = 'Offline';
    } else if (view === 'choosing' || view === 'locked') {
      status = them?.locked_in ? 'Ready' : 'Choosing…';
    }
    const element = this.#find('their-status');
    element.textContent = status;
    element.dataset.status = status;
  }

  #renderArena(snapshot: Snapshot, view: GameView) {
    const reveal = this.#reveal;
    const over = view !== 'waiting' && view !== 'choosing' && view !== 'locked' && !reveal;
    const heading = this.#find('arena-heading');
    const word = this.#find('reveal-word');

    // The counted words are only for the eyes.
    heading.classList.toggle('sr-only', reveal !== null);
    word.hidden = reveal === null;
    if (reveal) {
      heading.textContent = 'Both locked in';
      word.textContent = REVEAL_WORDS[reveal.step];
    } else if (view === 'waiting') {
      heading.textContent = 'Waiting for a friend…';
    } else if (view === 'choosing') {
      heading.textContent = 'Make your move';
    } else if (view === 'locked') {
      heading.textContent = 'Locked in!';
    } else {
      heading.textContent = resultHeading(snapshot);
    }

    const shown = reveal?.step === SHOOT ? reveal.after : over ? snapshot : null;
    const motion = !reveal ? 'none' : reveal.step === SHOOT ? 'thrust' : 'lift';
    const won = over ? winner(snapshot) : null;
    for (const [side, player] of [['me', shown && me(shown)], ['opponent', shown && opponent(shown)]] as const) {
      const hand = this.#find(`${side}-hand`);
      hand.dataset.show = player?.move ?? 'ROCK';
      hand.dataset.motion = motion;
      hand.toggleAttribute('data-lost', won !== null && won !== side);
    }
    this.#find('opponent-hand').hidden = view === 'waiting';
    this.#find('empty-seat').hidden = view !== 'waiting';
  }

  #renderBanner(inGame: boolean) {
    let text = '';
    if (inGame && !this.#online) {
      text = 'Connection lost. Reconnecting…';
    } else if (inGame && this.#opponentOffline && !this.#reveal) {
      text = `${opponentName(this.#snapshot!)} lost connection. The game will wait for them.`;
    }
    this.#text('banner', text);
    this.#find('banner').hidden = text === '';
  }

  // Accessibility

  #watchFocus() {
    this.addEventListener('focusin', (event) => {
      this.#lastFocused = event.target as HTMLElement;
    });
    // Forget it when the person moves on. Losing it because the element was
    // hidden or disabled, or because the window lost focus, doesn't count.
    this.addEventListener('focusout', (event) => {
      if (document.hasFocus() && isUsable(event.target as HTMLElement)) {
        this.#lastFocused = null;
      }
    });
  }

  // If the focused element has gone, moves focus to the new screen, so that
  // keyboard and screen reader users don't end up at the top of the page.
  #keepFocus(key: string, target: HTMLElement | null) {
    const changed = key !== this.#shownKey;
    this.#shownKey = key;
    const last = this.#lastFocused;
    if (!last) {
      return;
    }
    const active = document.activeElement;
    if (isUsable(last)) {
      if (active === document.body) {
        last.focus();
      }
    } else if (changed && target && (active === last || active === document.body)) {
      target.focus();
    }
  }

  #announce(text: string) {
    if (text === '') {
      return;
    }
    const region = this.#find('announcer');
    // The same text twice in a row wouldn't be read again.
    region.textContent = region.textContent === text ? `${text}\u00a0` : text;
  }

  #announceGameOver(newsBefore = '') {
    if (this.#screen.name === 'over') {
      const [heading, text] = this.#gameOverWording(this.#screen.reason);
      this.#announce(`${newsBefore} ${heading}. ${text}`.trim());
    }
  }

  // Elements

  #find<T extends HTMLElement = HTMLElement>(name: string): T {
    return this.querySelector<T>(`[data-name="${name}"]`)!;
  }

  #text(name: string, text: string) {
    const element = this.#find(name);
    if (element.textContent !== text) {
      element.textContent = text;
    }
  }

  #moveButtons() {
    return this.querySelectorAll<HTMLButtonElement>('button[data-move]');
  }

  #onClick(name: string, run: () => void) {
    this.#find(name).addEventListener('click', run);
  }
}
