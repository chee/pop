/**
 * Which sync server the tray's repo 3 node talks to: prod, staging, or any
 * websocket url typed in. The choice is kept in localStorage, so it outlasts a
 * reload, and changing it re-dials the running node (repo3/switchable.ts).
 *
 * Nothing here loads repo 3: the tray reads and sets this before the node
 * starts, and the node reads it when it does.
 */

export type SyncServer = { name: string; url: string };

export const SERVERS: readonly SyncServer[] = [
  { name: "prod", url: "wss://subduction.sync.inkandswitch.com" },
  { name: "staging", url: "wss://staging.subduction.sync.inkandswitch.com" },
];

export const DEFAULT_SERVER = SERVERS[0].url;

const KEY = "pop:sync-server";
const listeners = new Set<(url: string) => void>();
/** Where it's kept when there's no localStorage to keep it in. */
let fallback: string | undefined;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * `text` as a websocket url, or undefined if it can't be one. A bare host gets
 * `wss://`; `https://` and `http://` become `wss://` and `ws://`.
 */
export function normalise(text: string): string | undefined {
  let given = text.trim();
  if (!given) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) given = `wss://${given}`;
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return undefined;
  }
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && url.protocol !== "ws:") return undefined;
  if (!url.hostname) return undefined;
  // `new URL` adds a slash to a bare origin; the known servers are written without
  const out = url.href;
  return url.pathname === "/" && !url.search && !url.hash ? out.replace(/\/$/, "") : out;
}

export function syncServer(): string {
  const stored = storage()?.getItem(KEY) ?? fallback;
  return (stored && normalise(stored)) || DEFAULT_SERVER;
}

/** The known server's name for `url`, or its host. */
export function serverName(url: string): string {
  const known = SERVERS.find((server) => server.url === url);
  if (known) return known.name;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Use `text` from now on. Throws if it isn't a websocket url. */
export function setSyncServer(text: string): string {
  const url = normalise(text);
  if (!url) throw new Error(`not a sync server url: ${text}`);
  if (url === syncServer()) return url;
  const store = storage();
  if (store) {
    if (url === DEFAULT_SERVER) store.removeItem(KEY);
    else store.setItem(KEY, url);
  }
  fallback = url;
  for (const listener of listeners) listener(url);
  return url;
}

export function onSyncServer(listener: (url: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
