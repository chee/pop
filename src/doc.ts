import { extname } from "node:path";
import { reexporter } from "./reexport.ts";
import { splitPackage, type Files, type Pkg } from "./materialise.ts";
import type { Maps } from "./generate.ts";

/** A patchwork `UnixFileEntry`, before its content becomes an ImmutableString. */
export type FileEntry = {
  name: string;
  extension: string;
  mimeType: string;
  content: string | Uint8Array;
};

/**
 * A directory becomes its own doc, so the resolver hops into it rather than
 * walking one enormous object — and two catalogs naming the same package share
 * the doc rather than a copy of it.
 */
export type Dir = { entries: Record<string, Dir | FileEntry> };

export function isDir(node: Dir | FileEntry): node is Dir {
  return "entries" in node;
}

export function file(name: string, mimeType: string, content: string | Uint8Array): FileEntry {
  return { name, extension: extname(name).replace(/^\./, ""), mimeType, content };
}

function place(root: Dir, path: string, entry: FileEntry): void {
  const segments = path.split("/");
  let dir = root;
  for (const segment of segments.slice(0, -1)) {
    const next = dir.entries[segment];
    if (next && isDir(next)) {
      dir = next;
    } else {
      const made: Dir = { entries: {} };
      dir.entries[segment] = made;
      dir = made;
    }
  }
  dir.entries[segments[segments.length - 1]] = entry;
}

export type Catalog = {
  /** One per package, keyed `name@version`; each becomes a doc tree. */
  packages: Map<string, Dir>;
  /** Files that live in the catalog doc itself: aliases and scopes.json. */
  root: Record<string, FileEntry>;
  reexporters: string[];
};

export async function buildCatalog(
  files: Files,
  packages: Map<string, Pkg>,
  maps: Maps,
  catalogPath: string
): Promise<Catalog> {
  const trees = new Map<string, Dir>();
  for (const [path, entry] of files) {
    const [key, rest] = splitPackage(path);
    let tree = trees.get(key);
    if (!tree) trees.set(key, (tree = { entries: {} }));
    const name = rest.slice(rest.lastIndexOf("/") + 1);
    place(tree, rest, file(name, entry.mimeType, entry.content));
  }

  const root: Record<string, FileEntry> = {};
  const reexporters: string[] = [];
  const prefix = catalogPath.endsWith("/") ? catalogPath : `${catalogPath}/`;

  for (const pkg of packages.values()) {
    const entry = entryFor(pkg.name, maps, prefix);
    if (!entry) continue;
    const target = `.${entry.slice(prefix.length - 1)}`;
    const source = sourceOf(files, entry, prefix);
    const { content, mimeType } = await reexporter(target, source);
    root[pkg.name] = file(pkg.name, mimeType, content);
    reexporters.push(pkg.name);
  }

  root["scopes.json"] = file(
    "scopes.json",
    "application/json",
    JSON.stringify(maps.scopes, null, 2) + "\n"
  );

  return { packages: trees, root, reexporters };
}

function entryFor(name: string, maps: Maps, prefix: string): string | undefined {
  const direct = maps.imports[name];
  if (direct?.startsWith(prefix)) return direct;
  for (const scope of Object.values(maps.scopes)) {
    const scoped = scope[name];
    if (scoped?.startsWith(prefix)) return scoped;
  }
  return undefined;
}

function sourceOf(files: Files, entry: string, prefix: string): string {
  const found = files.get(entry.slice(prefix.length));
  return typeof found?.content === "string" ? found.content : "";
}

/** Every file in the tree, as posix paths, for staging to disk. */
export function* walk(
  dir: Dir,
  prefix = ""
): Generator<[path: string, entry: FileEntry]> {
  for (const [name, node] of Object.entries(dir.entries)) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (isDir(node)) yield* walk(node, path);
    else yield [path, node];
  }
}

/** One doc per directory, so this is how many docs a push creates. */
export function countDirs(total: number, dir: Dir): number {
  total += 1;
  for (const node of Object.values(dir.entries)) {
    if (isDir(node)) total = countDirs(total, node);
  }
  return total;
}
