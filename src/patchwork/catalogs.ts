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
import { type Answerer, isLongRequest, serveHandoffs } from "./repo3/serve.ts";
import { scopesWithRepo3, withRepo3 } from "./repo3/shared.ts";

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
};

const packages = new Map<string, PackageState>();
const catalogs = new Map<string, CatalogState>();
const injected = new Set<string>();
const listeners = new Set<() => void>();
let repo3: Repo3State | undefined;
const repo3Watches = new Map<string, () => void>();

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

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function state(): State {
  const by = (a: string, b: string) => a.localeCompare(b);
  return {
    catalogs: [...catalogs.values()].sort((a, b) => by(a.url, b.url)),
    packages: [...packages.values()].sort((a, b) =>
      by(a.name ?? a.url, b.name ?? b.url)
    ),
    repo3: repo3 && { ...repo3 },
  };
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
 * database. Read again whenever its document changes.
 */
async function installRepo3Package(entry: PackageState): Promise<void> {
  entry.repo3 = true;
  const install = async () => {
    const module = await repo3Node();
    const pkg = await module.read(entry.url);
    if (pkg.version === entry.version) return;
    entry.version = pkg.version;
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

    // A package whose plugins are in its entry module rather than its
    // package.json is the page's to add: its ModuleWatcher imports the entry
    // through the service worker, which this answers.
    const database = moduleWatcher()?.database;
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
    }
  };

  try {
    await install();
    entry.error = undefined;
  } catch (error) {
    entry.error = String(error);
  }
  changed();

  if (!repo3Watches.has(entry.url)) {
    const module = await loadRepo3();
    repo3Watches.set(
      entry.url,
      module.watch(entry.url, () =>
        void install()
          .then(() => (entry.error = undefined))
          .catch((error) => (entry.error = String(error)))
          .finally(changed)
      ),
    );
  }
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
    for (const handle of attached) handle.off?.("change", listener);
  };
}
