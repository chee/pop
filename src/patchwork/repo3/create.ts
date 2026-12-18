/**
 * New repo 3 documents from a package's datatypes, the way the sidebar's
 * "new" makes repo 2 ones (base's sideboard create-new, filesystem's
 * createDocOfDatatype2): the datatype's `init`, then `@patchwork` saying what
 * it is and where its code is. The node's keyhive makes the document, so it
 * is private: only this node's key can open it.
 */

import type { AutomergeUrl, Repo } from "automerge-repo-3/slim";
import { resolve } from "resolve.exports";
import type { PluginRecord, Repo3Package } from "./packages.ts";

export const DATATYPE = "patchwork:datatype";

/** What a datatype plugin's module gives. */
export type DatatypeModule = {
  init(doc: any, repo: Repo): void;
  getTitle?(doc: any): string | undefined | Promise<string | undefined>;
};

/** filesystem's `defaultImportConditions`. */
const CONDITIONS = ["patchwork", "browser", "import"];

/**
 * The file a package exports as `subpath`, as the package database finds it
 * (filesystem's resolvePackageExport): its `exports`, or `main` for `.`.
 */
export function exportPath(packageJson: Record<string, any>, subpath = "."): string {
  try {
    const resolved = resolve(packageJson, subpath, { conditions: CONDITIONS });
    if (resolved?.[0]) return resolved[0];
  } catch {
    // not in `exports`
  }
  if (subpath === "." && typeof packageJson.main === "string") return packageJson.main;
  throw new Error(`no export "${subpath}" or main in package.json`);
}

/** A datatype plugin's module, as the database unwraps one: its default, if any. */
export function datatypeModule(imported: unknown, id: string): DatatypeModule {
  const mod = imported && typeof imported === "object" && "default" in imported
    ? (imported as { default: unknown }).default
    : imported;
  if (typeof (mod as DatatypeModule | undefined)?.init !== "function") {
    throw new Error(`the ${id} datatype's module has no init`);
  }
  return mod as DatatypeModule;
}

/** The datatype plugin `id` of `pkg`, or undefined. */
export function datatypeOf(pkg: Repo3Package, id: string): PluginRecord | undefined {
  return pkg.plugins.find((plugin) => plugin.type === DATATYPE && plugin.id === id);
}

/** Where `plugin`'s code is: its export, from the package's pinned base. */
export function moduleUrl(pkg: Repo3Package, plugin: PluginRecord): string {
  const path = exportPath(pkg.packageJson, plugin.export ?? ".");
  return new URL(path, pkg.base).href;
}

/** A plugin as an entry module exports it: live, with its code behind `load`. */
export type LivePlugin = {
  type: string;
  id: string;
  name?: string;
  icon?: string;
  unlisted?: boolean;
  load?(): unknown;
  import?: string;
};

/** What "create new" shows of a datatype. */
export type DatatypeInfo = { id: string; name: string; icon?: string };

type Import = (url: string) => Promise<unknown>;

/** The plugins an entry module exports: `plugins`, or its default's. */
export function pluginsOf(mod: unknown): LivePlugin[] {
  const m = mod as { plugins?: unknown; default?: { plugins?: unknown } | unknown[] } | undefined;
  const list = m?.plugins ??
    (Array.isArray(m?.default) ? m.default : (m?.default as { plugins?: unknown } | undefined)?.plugins);
  return Array.isArray(list)
    ? list.filter((p): p is LivePlugin => typeof p?.type === "string" && typeof p?.id === "string")
    : [];
}

/** The package's entry module: its `.` export, or `main`. */
export function entryUrl(pkg: Repo3Package): string {
  return new URL(exportPath(pkg.packageJson, "."), pkg.base).href;
}

/**
 * The datatypes `pkg` brings: those its package.json lists under
 * `patchwork.plugins`, or, for a package with no such list, those its entry
 * module exports (an index.js package, as the page's ModuleWatcher reads one).
 * A datatype marked `unlisted` isn't offered: it's there to open, not to make.
 */
export async function datatypesIn(pkg: Repo3Package, importModule: Import): Promise<DatatypeInfo[]> {
  const info = (p: { id: string; name?: unknown; icon?: unknown }): DatatypeInfo => ({
    id: p.id,
    name: typeof p.name === "string" ? p.name : p.id,
    ...(typeof p.icon === "string" ? { icon: p.icon } : {}),
  });
  const listed = (p: { type: string; unlisted?: unknown }) => p.type === DATATYPE && p.unlisted !== true;
  if (pkg.plugins.length) return pkg.plugins.filter(listed).map(info);
  return pluginsOf(await importModule(entryUrl(pkg))).filter(listed).map(info);
}

/** The code of `pkg`'s datatype `id`, from wherever `pkg` keeps its plugins. */
export async function loadDatatype(
  pkg: Repo3Package,
  id: string,
  importModule: Import,
): Promise<DatatypeModule> {
  const record = datatypeOf(pkg, id);
  if (record) return datatypeModule(await importModule(moduleUrl(pkg, record)), id);
  const live = pluginsOf(await importModule(entryUrl(pkg)))
    .find((p) => p.type === DATATYPE && p.id === id);
  if (!live) throw new Error(`${pkg.packageJson.name ?? pkg.key} has no datatype ${id}`);
  const loaded = typeof live.load === "function"
    ? await live.load()
    : typeof live.import === "string"
    ? await importModule(new URL(live.import, entryUrl(pkg)).href)
    : undefined;
  return datatypeModule(loaded, id);
}

export type Created = { url: AutomergeUrl; name: string; type: string };

/**
 * A new document of datatype `type`: `init`, then its `@patchwork` metadata,
 * with the package it came from as where to find a tool (unpinned, so it
 * follows the package). Named by the datatype's `getTitle`, if it has one.
 */
export async function createDoc(
  repo: Repo,
  datatype: { type: string; module: DatatypeModule; packageUrl?: string },
  log: (...args: unknown[]) => void = () => {},
): Promise<Created> {
  const { type, module, packageUrl } = datatype;
  const handle = await repo.create<Record<string, unknown>>({});
  log(`pop: repo 3 created ${handle.url}, running ${type}'s init`);
  await handle.change((doc) => {
    module.init(doc, repo);
    doc["@patchwork"] = {
      type,
      ...(packageUrl ? { suggestedImportUrl: packageUrl } : {}),
    };
  });
  let name: string | undefined;
  try {
    name = await module.getTitle?.(handle.doc());
  } catch (error) {
    log(`pop: ${type}'s getTitle threw`, error);
  }
  return { url: handle.url, name: name || `new ${type}`, type };
}
