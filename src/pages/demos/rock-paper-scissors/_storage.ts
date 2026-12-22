export interface Credentials {
  id: string;
  secret: string;
}

export interface Player extends Credentials {
  display_name: string;
}

// sessionStorage survives a reload but isn't shared with a new tab, so two tabs
// can be two different players.
function slot<T>(key: string) {
  return {
    get(): T | null {
      const value = sessionStorage.getItem(key);
      return value === null ? null : JSON.parse(value) as T;
    },
    set(value: T) {
      sessionStorage.setItem(key, JSON.stringify(value));
    },
    clear() {
      sessionStorage.removeItem(key);
    },
  };
}

export const savedPlayer = slot<Player>('rps.player');
export const savedGame = slot<Credentials>('rps.game');
export const savedInvite = slot<Credentials>('rps.invite');

// The credentials go after the `#`, which browsers don't send to web servers.
export function inviteLink({ id, secret }: Credentials): string {
  const base = location.origin + location.pathname;
  return `${base}#game=${encodeURIComponent(id)}&secret=${encodeURIComponent(secret)}`;
}

// Moves an invite from the address bar to storage. Returns whether there was one.
// A link that lost one of its halves still counts, so that the person is told it
// doesn't work.
export function takeInviteFromAddress(): boolean {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('game') && !params.has('secret')) {
    return false;
  }
  savedInvite.set({ id: params.get('game') ?? '', secret: params.get('secret') ?? '' });
  history.replaceState(history.state, '', location.pathname + location.search);
  return true;
}
