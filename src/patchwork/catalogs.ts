/**
 * The injection engine behind the pop system tray.
 *
 * Watches the module settings the ModuleWatcher already knows about, and for
 * each installed package injects two import maps:
 *
 *   - the package's own `imports.json`, scoped to the package's path
 *   - the `scopes.json` of whatever catalog its `package.json#patchwork.catalog`
 *     names, injected once per catalog
 *
 * Neither is ever injected as global `imports`. Nothing here claims a name for
 * anyone else, so two catalogs can be installed at once without colliding.
 *
 * It keeps what it did — and what failed — so the tray can show it. An import
 * map only affects modules loaded *after* it is inserted, so a package that
 * came up before its scope did is the failure mode worth being able to see.
 *
 * Packages with long (automerge-repo 3) ids are read through the tray's own
 * automerge-repo 3 node instead of over http, since the page's service worker
 * resolves with automerge-repo 2 (see ./repo3/). Their plugins go into the
 * page's package database from their `package.json`, and the tray answers the
 * service worker's requests for their files.
 *
 * This exists as a tool rather than in the loader so the behaviour can ship
 * without being core, and so it can be replaced by anyone who disagrees with it.
 */

import { isLongAutomergeUrl } from "./repo3/ids.ts";
import { type Follower, follow } from "./repo3/follow.ts";
import type { Created, DatatypeInfo, Repo3Package } from "./repo3/index.ts";
import { type OverlayRepoClass, patchOverlayRepo } from "./repo3/overlay.ts";
import { type Answerer, isLongRequest, serveHandoffs } from "./repo3/serve.ts";
import { scopesWithRepo3, withRepo3 } from "./repo3/shared.ts";
import { onSyncServer, syncServer } from "./servers.ts";

export type PackageState = {
  url: string;
  name?: string;
  catalog?: string;
  imports?: number;
  error?: string;
  /** Read through the tray's automerge-repo 3 node. */
  repo3?: boolean;
  /** For a repo 3 package, the heads last read. */
  version?: string;
};

export type CatalogState = {
  url: string;
  scopes?: number;
  error?: string;
};

/** A datatype a repo 3 package brings, to make new documents of. */
export type DatatypeChoice = {
  packageUrl: string;
  packageName: string;
  id: string;
  name: string;
  icon?: string;
};

export type Repo3State = {
  status: "starting" | "ready" | "failed";
  /** Whose key it signs with: the user's, or the tray's own. */
  identity?: "you" | "tray";
  network?: string;
  warnings: string[];
  error?: string;
};

export type State = {
  catalogs: CatalogState[];
  packages: PackageState[];
  /** Undefined until a long id turns up. */
  repo3?: Repo3State;
  /** What "create new" offers: the repo 3 packages' datatypes. */
  datatypes: DatatypeChoice[];
  /** The sync server repo 3 talks to, or will once it starts. */
  server: string;
};

type SettingsDoc = { modules?: string[] };

type SettingsHandle = {
  doc?: () => SettingsDoc | undefined;
  on?: (event: "change", listener: () => void) => void;
  off?: (event: "change", listener: () => void) => void;
};

/** The page's package database (patchwork-filesystem's PackageDatabase). */
type PackageDatabaseLike = {
  add(entry: {
    key: string;
    version: string;
    importUrl: string;
    base?: string;
    packageJson?: Record<string, unknown>;
    plugins: Array<Record<string, unknown>>;
    addedBy: { by: "package-list"; entry: string };
  }): unknown;
  get?(key: string): { version: string } | undefined;
  announce?(key: string): void;
};

type ModuleWatcherLike = {
  doneLoading?: Promise<void>;
  handles?: Record<string, SettingsHandle>;
  staticManifests?: Record<string, SettingsDoc>;
  database?: PackageDatabaseLike;
  /** Look the packages at `key` up again (newer ModuleWatchers have it). */
  recheck?(key: string): void;
};

const packages = new Map<string, PackageState>();
const catalogs = new Map<string, CatalogState>();
const injected = new Set<string>();
const listeners = new Set<() => void>();
let repo3: Repo3State | undefined;
const repo3Follows = new Map<string, Follower>();
/** Each repo 3 package as last installed, by its url. */
const repo3Packages = new Map<string, Repo3Package>();
/** The datatypes each brings, from its manifest or its entry module. */
const repo3Datatypes = new Map<string, DatatypeInfo[]>();

const loadRepo3 = () => import("./repo3/index.ts");

/** The repo 3 node, started (and its state kept for the tray) on first use. */
async function repo3Node() {
  if (!repo3) {
    console.log("pop: starting repo 3");
    repo3 = { status: "starting", warnings: [] };
    changed();
  }
  try {
    const module = await loadRepo3().catch((error) => {
      throw new Error(`couldn't load the repo 3 chunk: ${error}`, { cause: error });
    });
    const node = await module.node();
    if (repo3.status !== "ready") {
      repo3 = {
        status: "ready",
        identity: node.identity,
        network: node.network.status,
        warnings: node.warnings,
      };
      node.network.subscribe((status) => {
        if (repo3) repo3.network = status;
        changed();
      });
      changed();
    }
    return module;
  } catch (error) {
    console.error("pop: repo 3 failed", error);
    repo3 = { status: "failed", warnings: [], error: String(error) };
    changed();
    throw error;
  }
}

function changed(): void {
  for (const listener of listeners) listener();
}

onSyncServer(() => changed());

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function state(): State {
  const by = (a: string, b: string) => a.localeCompare(b);
  return {
    // copies: the tray's lists redraw a row only for a new object
    catalogs: [...catalogs.values()].map((c) => ({ ...c })).sort((a, b) => by(a.url, b.url)),
    packages: [...packages.values()].map((p) => ({ ...p })).sort((a, b) =>
      by(a.name ?? a.url, b.name ?? b.url)
    ),
    repo3: repo3 && { ...repo3 },
    datatypes: datatypes().sort((a, b) =>
      by(a.name, b.name) || by(a.packageName, b.packageName)
    ),
    server: syncServer(),
  };
}

function datatypes(): DatatypeChoice[] {
  const choices: DatatypeChoice[] = [];
  for (const [packageUrl, list] of repo3Datatypes) {
    const pkg = repo3Packages.get(packageUrl);
    const packageName = typeof pkg?.packageJson.name === "string" ? pkg.packageJson.name : packageUrl;
    for (const datatype of list) choices.push({ packageUrl, packageName, ...datatype });
  }
  return choices;
}

function moduleWatcher(): ModuleWatcherLike | undefined {
  try {
    return (globalThis as { window?: { patchwork?: { packages?: ModuleWatcherLike } } })
      .window?.patchwork?.packages;
  } catch {
    return undefined;
  }
}

function documentBaseOrigin(): string {
  try {
    return new URL(document.baseURI).origin;
  } catch {
    return location.origin;
  }
}

export function catalogPath(catalog: string): string {
  return `/${encodeURIComponent(catalog)}/`;
}

function injectScopes(scopes: Record<string, unknown>, key: string): void {
  if (injected.has(key)) return;
  injected.add(key);
  const script = document.createElement("script");
  script.type = "importmap";
  script.textContent = JSON.stringify({ scopes });
  document.head.append(script);
}

/** undefined for a 404 — that is a package without the file, not a failure. */
async function fetchJson(url: string): Promise<any | undefined> {
  const response = await fetch(url);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return await response.json();
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function installCatalog(catalog: string): Promise<void> {
  if (catalogs.has(catalog)) return;
  const entry: CatalogState = { url: catalog };
  catalogs.set(catalog, entry);
  changed();

  const path = catalogPath(catalog);
  const long = isLongAutomergeUrl(catalog);
  try {
    const scopes = long
      ? await (await repo3Node()).readJson(catalog, ["scopes.json"])
      : await fetchJson(
        new URL("scopes.json", new URL(path, documentBaseOrigin())).href
      );
    if (!isMap(scopes)) {
      entry.error = "no scopes.json";
      // its packages are repo 3's all the same
      if (long) injectScopes(scopesWithRepo3({}, path), path);
    } else {
      entry.scopes = Object.keys(scopes).length;
      // a long-id catalog is only read by repo 3 packages, so everything in it
      // gets the tray's repo 3 too
      injectScopes(long ? scopesWithRepo3(scopes, path) : scopes, path);
      if (long) console.log(`pop: repo 3 imports for catalog ${catalog} and its ${entry.scopes} scopes`);
    }
  } catch (error) {
    entry.error = String(error);
  }
  changed();
}

export async function installPackage(packageUrl: string): Promise<void> {
  if (packages.has(packageUrl)) return;
  const entry: PackageState = { url: packageUrl };
  packages.set(packageUrl, entry);
  changed();
  if (isLongAutomergeUrl(packageUrl)) return installRepo3Package(entry);

  const base = new URL(catalogPath(packageUrl), documentBaseOrigin());
  try {
    const pkg = await fetchJson(new URL("package.json", base).href);
    if (typeof pkg?.name === "string") entry.name = pkg.name;

    const catalog = pkg?.patchwork?.catalog;
    if (typeof catalog === "string" && catalog.startsWith("automerge:")) {
      entry.catalog = catalog;
      await installCatalog(catalog);
    }

    // The export says where it is, if the package bothered to say. Otherwise
    // ask for the usual place anyway and swallow the 404: a package with an
    // imports.json and no export for it still deserves to resolve.
    const declared = pkg?.exports?.["./imports.json"];
    const at = typeof declared === "string" ? declared : "imports.json";
    const imports = await fetchJson(new URL(at, base).href);
    entry.imports = isMap(imports) ? Object.keys(imports).length : 0;
    if (isMap(imports) && entry.imports) {
      injectScopes({ [base.pathname]: imports }, base.pathname);
    }
  } catch (error) {
    entry.error = String(error);
  }
  changed();
}

/**
 * A long-id package, read through automerge-repo 3: its catalog and its
 * imports as for any other package, and its plugins into the page's package
 * database. Followed to each new version the way the page's ModuleWatcher
 * follows the packages it can see (follow.ts), since it can't see these.
 */
async function installRepo3Package(entry: PackageState): Promise<void> {
  entry.repo3 = true;
  const following = repo3Follows.get(entry.url);
  if (following) return following.first;
  const follower = follow<Repo3Package>({
    name: `repo 3 package ${entry.url}`,
    watch: async (onChange) => (await loadRepo3()).watch(entry.url, onChange),
    read: async () => (await repo3Node()).read(entry.url),
    apply: (pkg) => applyRepo3Package(entry, pkg),
    onError: (error) => {
      entry.error = error === undefined ? undefined : String(error);
      changed();
    },
  });
  repo3Follows.set(entry.url, follower);
  return follower.first;
}

/** Install one version of a long-id package. */
async function applyRepo3Package(entry: PackageState, pkg: Repo3Package): Promise<void> {
  entry.version = pkg.version;
  repo3Packages.set(entry.url, pkg);
  // a package with no plugin list in its package.json keeps them in its entry
  // module, which this imports to find its datatypes; that failing mustn't
  // stop the install
  try {
    const found = await (await repo3Node()).datatypes(pkg);
    repo3Datatypes.set(entry.url, found);
    if (found.length) {
      console.log(`pop: ${pkg.packageJson.name ?? entry.url} brings datatypes ${found.map((d) => d.id).join(", ")}`);
    }
  } catch (error) {
    repo3Datatypes.delete(entry.url);
    console.error(`pop: couldn't find ${pkg.packageJson.name ?? entry.url}'s datatypes`, error);
  }
  if (typeof pkg.packageJson.name === "string") entry.name = pkg.packageJson.name;

  const catalog = pkg.packageJson.patchwork?.catalog;
  if (typeof catalog === "string" && catalog.startsWith("automerge:")) {
    entry.catalog = catalog;
    await installCatalog(catalog);
  }

  // Its own imports, and always the tray's repo 3 stack for the bare names
  // the page's map gives repo 2. Modules load from the pinned path the
  // service worker redirects to; the bare one is for anything that asks for
  // the package by its id.
  entry.imports = pkg.imports ? Object.keys(pkg.imports).length : 0;
  const imports = withRepo3(pkg.imports);
  const pinned = new URL(pkg.base).pathname;
  const bare = catalogPath(pkg.key);
  injectScopes({ [pinned]: imports }, pinned);
  injectScopes({ [bare]: imports }, bare);
  console.log(`pop: repo 3 imports for ${entry.name ?? entry.url} at ${pinned} and ${bare}`, imports);

  const watcher = moduleWatcher();
  const database = watcher?.database;
  if (database && pkg.plugins.length) {
    const isNew = database.get?.(pkg.key)?.version !== pkg.version;
    database.add({
      key: pkg.key,
      version: pkg.version,
      importUrl: pkg.importUrl,
      base: pkg.base,
      packageJson: pkg.packageJson,
      plugins: pkg.plugins,
      addedBy: { by: "package-list", entry: entry.url },
    });
    if (isNew) database.announce?.(pkg.key);
    console.log(`pop: ${entry.name ?? entry.url} ${pkg.version} is in the package database${isNew ? ", announced" : ""}`);
  } else if (watcher?.recheck) {
    // Its plugins are in its entry module, which the page's ModuleWatcher
    // imports through the service worker (answered here). It can't see a
    // long id move, so tell it to look again.
    watcher.recheck(entry.url);
    console.log(`pop: ${entry.name ?? entry.url} keeps its plugins in its entry module; asked the page's ModuleWatcher to look again`);
  }
  changed();
}

/** Answers the service worker for long ids, loading repo 3 if it isn't yet. */
const answerer: Answerer = {
  answers: isLongRequest,
  answer: async (message) => (await repo3Node()).answerer.answer(message),
};

let serving: { stop: () => void; count: number } | undefined;

/** Answer the service worker's long-id requests while anything is watching. */
function serve(): () => void {
  serving ??= { stop: serveHandoffs(answerer), count: 0 };
  serving.count++;
  let stopped = false;
  return () => {
    if (stopped || !serving) return;
    stopped = true;
    if (--serving.count > 0) return;
    serving.stop();
    serving = undefined;
  };
}

/** The page's `window.patchwork`, as far as "create new" uses it. */
type PatchworkLike = {
  repo?: { find(url: string): Promise<FolderHandle> };
  account?: { doc?(): { rootFolderUrl?: string } | undefined };
};

type FolderHandle = {
  change(fn: (doc: { docs?: Array<Record<string, unknown>> }) => void): void;
};

function patchwork(): PatchworkLike | undefined {
  try {
    return (globalThis as { window?: { patchwork?: PatchworkLike } }).window?.patchwork;
  } catch {
    return undefined;
  }
}

/**
 * A new, private repo 3 document of a package's datatype, linked at the top
 * of the user's root folder as the sidebar's "new" does. Opening it is the
 * caller's: the tray dispatches `patchwork:open-document`.
 */
export async function createDocument(packageUrl: string, id: string): Promise<Created> {
  const pkg = repo3Packages.get(packageUrl);
  if (!pkg) throw new Error(`pop: ${packageUrl} isn't installed`);
  const created = await (await repo3Node()).createFromDatatype(pkg, id);
  await linkInRootFolder(created).catch((error) =>
    console.error(`pop: couldn't link ${created.url} in the root folder`, error)
  );
  return created;
}

/** Put a link to `created` at the top of the account's root folder, as the sidebar's "new" does. */
export async function linkInRootFolder({ url, name, type }: Created): Promise<void> {
  const page = patchwork();
  const rootFolderUrl = page?.account?.doc?.()?.rootFolderUrl;
  if (!page?.repo || !rootFolderUrl) {
    console.log(`pop: no root folder on this page, so ${url} isn't linked anywhere`);
    return;
  }
  const folder = await page.repo.find(rootFolderUrl);
  folder.change((doc) => {
    if (!Array.isArray(doc.docs)) doc.docs = [];
    doc.docs.unshift({ name, type, url });
  });
  console.log(`pop: linked ${name} (${url}) at the top of the root folder ${rootFolderUrl}`);
}

// The page's shared copy, through its import map: the class every
// `<patchwork-view>` makes its overlay from. Named in a variable so neither
// esbuild nor deno tries to resolve it.
const PROVIDERS = "@inkandswitch/patchwork-providers";

let overlay: { restore: Promise<() => void>; count: number } | undefined;
// The last restore, which a new patch waits out: otherwise a quick remount
// finds the old patch still on, leaves it, and the restore then takes it off.
let restored: Promise<void> = Promise.resolve();

/**
 * Patch the page's `OverlayRepo` so views find long urls in repo 3, while
 * anything is watching. A page without patchwork-providers is left alone.
 */
function patchOverlay(): () => void {
  overlay ??= {
    count: 0,
    restore: restored.then(() =>
      import(PROVIDERS) as Promise<{ OverlayRepo?: OverlayRepoClass }>
    ).then(
      ({ OverlayRepo }) => {
        if (!OverlayRepo?.prototype?.find) {
          console.log("pop: this page's patchwork-providers has no OverlayRepo to patch");
          return () => {};
        }
        return patchOverlayRepo(OverlayRepo, async (url, signal) =>
          (await repo3Node()).findForView(url, signal));
      },
      (error) => {
        console.log(`pop: no ${PROVIDERS} on this page, so views find long urls as before:`, error);
        return () => {};
      },
    ),
  };
  overlay.count++;
  let stopped = false;
  return () => {
    if (stopped || !overlay) return;
    stopped = true;
    if (--overlay.count > 0) return;
    restored = overlay.restore.then((restore) => restore());
    overlay = undefined;
  };
}

/**
 * Every module url the ModuleWatcher's settings sources list, whether the
 * source is a live settings doc or a fetched static manifest.
 */
export function installedModules(): string[] {
  const watcher = moduleWatcher();
  if (!watcher) return [];
  const names = new Set([
    ...Object.keys(watcher.handles ?? {}),
    ...Object.keys(watcher.staticManifests ?? {}),
  ]);
  const urls = new Set<string>();
  for (const name of names) {
    let modules: string[] | undefined;
    try {
      modules = watcher.handles?.[name]?.doc?.()?.modules;
    } catch {
      // a handle that isn't ready yet; the manifest may still know
    }
    if (!modules) modules = watcher.staticManifests?.[name]?.modules;
    for (const url of modules ?? []) urls.add(url);
  }
  return [...urls];
}

/**
 * The watcher fills in `handles` only after its own init resolves, so a tray
 * that mounts early sees nothing until this waits for it.
 */
export async function sync(): Promise<void> {
  await moduleWatcher()?.doneLoading?.catch(() => {});
  await Promise.all(
    installedModules()
      .filter((url) => url.startsWith("automerge:"))
      .map(installPackage)
  );
}

/** Sync now, and again whenever a settings doc changes. */
export function watch(): () => void {
  let stopped = false;
  const attached = new Set<SettingsHandle>();
  const stopServing = serve();
  const stopPatching = patchOverlay();

  const refresh = async () => {
    if (stopped) return;
    await sync();
    if (stopped) return;
    for (const handle of Object.values(moduleWatcher()?.handles ?? {})) {
      if (attached.has(handle)) continue;
      attached.add(handle);
      handle.on?.("change", listener);
    }
  };
  const listener = () => void refresh();

  // up front rather than on the first long id, so `window.__repo` is there to
  // poke at and the first request doesn't wait for the wasm; only where its
  // storage can be, which every browser is (and a test's fake DOM isn't)
  if ("indexedDB" in globalThis) void repo3Node().catch(() => {});
  else console.log("pop: no IndexedDB here, so repo 3 waits for a long id");
  void refresh();

  return () => {
    stopped = true;
    stopServing();
    stopPatching();
    for (const handle of attached) handle.off?.("change", listener);
  };
}
