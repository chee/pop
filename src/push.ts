import process from "node:process";
// Loading the node entry initialises the subduction wasm the repo needs; the
// Repo constructor reaches for it before anything else happens.
import "@automerge/automerge-subduction";
import {
  ImmutableString,
  Repo,
  isValidAutomergeUrl,
  setSubductionLogLevel,
} from "@automerge/automerge-repo";
import { isDir, type Catalog, type Dir, type FileEntry } from "./doc.ts";

export const DEFAULT_SYNC_SERVER =
  process.env.PATCHWORK_SYNC_SERVER ?? "wss://subduction.sync.inkandswitch.com";

export type PushOptions = {
  catalog: string;
  syncServer?: string;
  timeoutMs?: number;
  /** How long to give package docs before linking them. Not a deadline. */
  settleMs?: number;
  /** Quiet time after the catalog lands, for stragglers. */
  quiesceMs?: number;
  onProgress?: (landed: number, total: number) => void;
};

type SubductionRepo = Repo & {
  isSubductionConnected?(): boolean;
  connectedSubductionPeerIds?(): Promise<string[]>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms).unref?.());

/**
 * Text becomes an ImmutableString: a plain string would be a collaborative
 * text object, merged character by character. File contents are replaced
 * wholesale, never co-edited.
 */
function unixFile(entry: FileEntry) {
  return {
    "@patchwork": { type: "file" },
    name: entry.name,
    extension: entry.extension,
    mimeType: entry.mimeType,
    content:
      typeof entry.content === "string"
        ? new ImmutableString(entry.content)
        : entry.content,
  };
}

/**
 * Directories are docs, linked by url, so the resolver hops between them and
 * two catalogs naming the same package share one doc.
 */
function createTree(repo: Repo, dir: Dir, made: Synced[]): string {
  const doc: Record<string, unknown> = {
    "@patchwork": { type: "directory" },
  };
  for (const [name, node] of Object.entries(dir.entries)) {
    doc[name] = isDir(node) ? createTree(repo, node, made) : unixFile(node);
  }
  const handle = repo.create(doc);
  made.push(handle as unknown as Synced);
  return handle.url;
}

async function connect(syncServer: string, timeoutMs: number) {
  // Subduction does not go through a network adapter — it has its own endpoint
  // transport, and a WebSocketClientAdapter never reports as connected.
  const repo = new Repo({
    network: [],
    subductionWebsocketEndpoints: [syncServer],
  } as ConstructorParameters<typeof Repo>[0]) as SubductionRepo;

  // The Rust side logs through its own writer, and the Repo constructor pins
  // the filter to "warn" — which puts teardown chatter on stderr.
  if (!/subduction/i.test(process.env.DEBUG ?? "")) {
    try {
      setSubductionLogLevel("error");
    } catch {}
  }

  if (typeof repo.isSubductionConnected !== "function") return repo;

  const start = Date.now();
  while (!repo.isSubductionConnected() && Date.now() - start < timeoutMs) {
    await sleep(100);
  }
  if (!repo.isSubductionConnected()) {
    throw new Error(`pop: couldn't connect to ${syncServer}`);
  }
  return repo;
}

async function serverPeer(repo: SubductionRepo): Promise<string | undefined> {
  if (!repo.isSubductionConnected?.()) return undefined;
  try {
    return (await repo.connectedSubductionPeerIds!())[0];
  } catch {
    return undefined;
  }
}

type Synced = {
  url: string;
  heads(): string[];
  getSyncInfo(peer: string): { lastHeads: string[] } | undefined;
  containsHeads(heads: string[]): boolean;
};

function acknowledged(handle: Synced, peer: string): boolean {
  const info = handle.getSyncInfo(peer);
  if (!info?.lastHeads.length || !handle.containsHeads(info.lastHeads)) {
    return false;
  }
  const local = JSON.stringify([...handle.heads()].sort());
  return local === JSON.stringify([...info.lastHeads].sort());
}

/**
 * `getSyncInfo(peer).lastHeads` lags, and for some docs never arrives at all —
 * creating twenty docs at once reports about fourteen acknowledged, forever,
 * while all twenty are fetchable from a fresh process. So this is a progress
 * signal, not a gate: it returns whatever is still unconfirmed and the caller
 * decides what that is worth. pushwork waits on the root doc alone for the
 * same reason.
 */
async function waitForServer(
  repo: SubductionRepo,
  handles: Synced[],
  timeoutMs: number,
  onProgress?: (landed: number, total: number) => void
): Promise<Synced[]> {
  const pending = new Set(handles);
  const total = handles.length;
  const start = Date.now();
  let reported = -1;
  while (pending.size && Date.now() - start < timeoutMs) {
    // Looked up each time round: creating a few hundred file entries can block
    // long enough for the connection to blip, and a momentarily absent peer is
    // not the same as a doc that failed to land.
    const peer = await serverPeer(repo);
    if (peer) {
      for (const handle of pending) {
        if (acknowledged(handle, peer)) pending.delete(handle);
      }
    }
    const landed = total - pending.size;
    if (landed !== reported) {
      reported = landed;
      onProgress?.(landed, total);
    }
    if (!pending.size) break;
    await sleep(200);
  }
  return [...pending];
}

/** Bootstrap: there is no way to name a catalog in package.json until one exists. */
export async function createCatalog(
  syncServer: string = DEFAULT_SYNC_SERVER,
  timeoutMs = 120_000
): Promise<string> {
  const repo = await connect(syncServer, timeoutMs);
  try {
    const handle = repo.create<Record<string, unknown>>({
      "@patchwork": { type: "directory" },
    });
    await repo.flush();
    const stranded = await waitForServer(repo, [handle as unknown as Synced], timeoutMs);
    if (stranded.length) {
      throw new Error(
        `pop: created ${handle.url} but ${syncServer} never acknowledged it`
      );
    }
    return handle.url;
  } finally {
    await repo.shutdown();
  }
}

/**
 * Check a catalog someone handed us before writing it into package.json — a
 * typo recorded here becomes a confusing failure on every later command.
 */
export async function checkCatalog(
  catalog: string,
  syncServer: string = DEFAULT_SYNC_SERVER,
  timeoutMs = 120_000
): Promise<{ packages: number }> {
  if (!isValidAutomergeUrl(catalog)) {
    throw new Error(`pop: ${catalog} is not an automerge url`);
  }
  const repo = await connect(syncServer, timeoutMs);
  try {
    const handle = await withTimeout(
      repo.find<Record<string, unknown>>(catalog),
      timeoutMs,
      `looking for ${catalog} on ${syncServer}`
    );
    const doc = handle.doc();
    const meta = doc?.["@patchwork"] as { type?: string } | undefined;
    if (meta?.type !== "directory") {
      throw new Error(
        `pop: ${catalog} is not a catalog` +
          (meta?.type ? ` — it is a ${meta.type}` : "")
      );
    }
    const packages = Object.values(doc).filter(
      (value) => typeof value === "string" && isValidAutomergeUrl(value)
    ).length;
    return { packages };
  } finally {
    await repo.shutdown();
  }
}

/** Every `name@version` the catalog holds, newest first per name. */
export async function catalogVersions(
  catalog: string,
  syncServer: string = DEFAULT_SYNC_SERVER,
  timeoutMs = 120_000
): Promise<Map<string, string[]>> {
  if (!isValidAutomergeUrl(catalog)) {
    throw new Error(`pop: ${catalog} is not an automerge url`);
  }
  const repo = await connect(syncServer, timeoutMs);
  try {
    const handle = await withTimeout(
      repo.find<Record<string, unknown>>(catalog),
      timeoutMs,
      `looking for ${catalog} on ${syncServer}`
    );
    const found = new Map<string, string[]>();
    for (const [key, value] of Object.entries(handle.doc() ?? {})) {
      if (typeof value !== "string" || !isValidAutomergeUrl(value)) continue;
      const at = key.lastIndexOf("@");
      if (at <= 0) continue;
      const name = key.slice(0, at);
      found.set(name, [...(found.get(name) ?? []), key.slice(at + 1)]);
    }
    return found;
  } finally {
    await repo.shutdown();
  }
}

export type PushResult = {
  url: string;
  packages: number;
  reused: number;
  docs: number;
  /** Docs the server never acknowledged. The signal lags; usually harmless. */
  unconfirmed: number;
  files: number;
};

/**
 * Replace the keys we own and leave everything else in the document alone — a
 * catalog is shared, so a push is a merge, not a stomp. A `name@version`
 * already in the catalog is left as it is: the version is in the key, so the
 * content behind it cannot have changed.
 */
export async function push(
  catalogTree: Catalog,
  {
    catalog,
    syncServer = DEFAULT_SYNC_SERVER,
    timeoutMs = 300_000,
    settleMs = 30_000,
    quiesceMs = 3_000,
    onProgress,
  }: PushOptions
): Promise<PushResult> {
  if (!isValidAutomergeUrl(catalog)) {
    throw new Error(`pop: ${catalog} is not a valid automerge url`);
  }

  const repo = await connect(syncServer, timeoutMs);

  try {
    const handle = await withTimeout(
      repo.find<Record<string, unknown>>(catalog),
      timeoutMs,
      `finding ${catalog} on ${syncServer}`
    );

    const existing = handle.doc();
    let reused = 0;
    const made: Synced[] = [];
    const links: Record<string, string> = {};
    for (const [key, tree] of catalogTree.packages) {
      const already = existing?.[key];
      if (typeof already === "string" && isValidAutomergeUrl(already)) {
        reused++;
        continue;
      }
      links[key] = createTree(repo, tree, made);
    }

    // Give the package docs a head start before the catalog points at them,
    // so a reader following a fresh link is less likely to beat the data.
    await repo.flush();
    const unconfirmed = await waitForServer(repo, made, settleMs, onProgress);

    handle.change((d) => {
      d["@patchwork"] ??= { type: "directory" };
      for (const [key, url] of Object.entries(links)) d[key] = url;
      for (const [name, entry] of Object.entries(catalogTree.root)) {
        d[name] = unixFile(entry);
      }
    });

    // The catalog is the one doc that must be confirmed: everything else is
    // reachable only through it, and it is the doc a reader starts from.
    await repo.flush();
    const stranded = await waitForServer(
      repo,
      [handle as unknown as Synced],
      timeoutMs
    );
    if (stranded.length) {
      throw new Error(
        `pop: ${syncServer} never acknowledged the catalog ${catalog}`
      );
    }
    // Let any straggling package doc finish before the connection goes away.
    await sleep(quiesceMs);

    return {
      url: catalog,
      packages: Object.keys(links).length,
      reused,
      docs: made.length,
      unconfirmed: unconfirmed.length,
      files: [...catalogTree.packages.values()].reduce(count, 0),
    };
  } finally {
    await repo.shutdown();
  }
}

function count(total: number, dir: Dir): number {
  for (const node of Object.values(dir.entries)) {
    total = isDir(node) ? count(total, node) : total + 1;
  }
  return total;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`pop: timed out after ${ms}ms ${what}`)),
        ms
      ).unref?.()
    ),
  ]);
}
