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
 * This exists as a tool rather than in the loader so the behaviour can ship
 * without being core, and so it can be replaced by anyone who disagrees with it.
 */

export type PackageState = {
  url: string;
  name?: string;
  catalog?: string;
  imports?: number;
  error?: string;
};

export type CatalogState = {
  url: string;
  scopes?: number;
  error?: string;
};

export type State = {
  catalogs: CatalogState[];
  packages: PackageState[];
};

type SettingsDoc = { modules?: string[] };

type SettingsHandle = {
  doc?: () => SettingsDoc | undefined;
  on?: (event: "change", listener: () => void) => void;
  off?: (event: "change", listener: () => void) => void;
};

type ModuleWatcherLike = {
  doneLoading?: Promise<void>;
  handles?: Record<string, SettingsHandle>;
  staticManifests?: Record<string, SettingsDoc>;
};

const packages = new Map<string, PackageState>();
const catalogs = new Map<string, CatalogState>();
const injected = new Set<string>();
const listeners = new Set<() => void>();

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
  try {
    const scopes = await fetchJson(
      new URL("scopes.json", new URL(path, documentBaseOrigin())).href
    );
    if (!isMap(scopes)) {
      entry.error = "no scopes.json";
    } else {
      entry.scopes = Object.keys(scopes).length;
      injectScopes(scopes, path);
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

  const base = new URL(catalogPath(packageUrl), documentBaseOrigin());
  try {
    const pkg = await fetchJson(new URL("package.json", base).href);
    if (typeof pkg?.name === "string") entry.name = pkg.name;

    const catalog = pkg?.patchwork?.catalog;
    if (typeof catalog === "string" && catalog.startsWith("automerge:")) {
      entry.catalog = catalog;
      await installCatalog(catalog);
    }

    // Only ask for imports.json when the package says it has one. Asking
    // every package and taking the 404 makes the automerge worker log a
    // resolution failure per package per load, which drowns everything else.
    const declared = pkg?.exports?.["./imports.json"];
    if (declared === undefined) {
      entry.imports = 0;
    } else {
      const at = typeof declared === "string" ? declared : "imports.json";
      const imports = await fetchJson(new URL(at, base).href);
      entry.imports = isMap(imports) ? Object.keys(imports).length : 0;
      if (isMap(imports) && entry.imports) {
        injectScopes({ [base.pathname]: imports }, base.pathname);
      }
    }
  } catch (error) {
    entry.error = String(error);
  }
  changed();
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

  void refresh();

  return () => {
    stopped = true;
    for (const handle of attached) handle.off?.("change", listener);
  };
}
