/**
 * Everything the tray needs from automerge-repo 3, behind one dynamic import:
 * this and what it reaches (repo 3, subduction, keyhive) are a chunk of their
 * own, loaded when the tray starts watching. Their wasm is fetched separately,
 * from beside the chunk (node.ts).
 */

import type { AutomergeUrl, DocHandle } from "automerge-repo-3/slim";
import { createAnswerer } from "./handoff.ts";
import { type Node, startNode } from "./node.ts";
import { readPackage, type Repo3Package } from "./packages.ts";
import { resolvePath } from "./resolve.ts";
import { find, findAt } from "./find.ts";
import { createDoc, type Created, type DatatypeInfo, datatypesIn, loadDatatype } from "./create.ts";
import { repo3Imports } from "./shared.ts";
import { onSyncServer, syncServer } from "../servers.ts";

export type { Created, DatatypeInfo, Node, Repo3Package };

export const log = (...args: unknown[]) => console.log(...args);

let started: Promise<Node> | undefined;

/**
 * The node, started on first call. A failed start is tried again next call.
 * Once it's up its Repo is `window.__repo` and its keyhive (a LocalKeyhive:
 * `.keyhive()` is the raw Keyhive, `.queue` serializes calls) is
 * `window.__hive`, to poke at from the console: the page's own `window.repo`
 * and `window.hive` are automerge-repo 2's.
 */
export function node(): Promise<Node> {
  started ??= startNode({ log, server: syncServer() }).then((node) => {
    // picked in the tray while it ran, or while it started
    const follow = (url: string) => {
      log("pop: repo 3 switching to", url);
      void node.network.switchTo(url);
    };
    if (node.network.url !== syncServer()) follow(syncServer());
    onSyncServer(follow);
    const hive = node.backend.keyhive();
    Object.assign(globalThis, { __repo: node.repo, __hive: hive });
    log("pop: repo 3 is window.__repo", node.repo);
    log("pop: repo 3's keyhive is window.__hive", hive);
    return node;
  });
  started.catch((error) => {
    console.error("pop: repo 3 didn't start", error);
    started = undefined;
  });
  return started;
}

export const answerer = createAnswerer(async () => (await node()).repo, {
  log,
  rewrite: { repo3: () => repo3Imports(), base: document.baseURI },
});

/**
 * A package's code, imported from its pinned path, which the service worker
 * hands to this tray: the same url the package database imports, so the same
 * module.
 */
const importModule = (url: string): Promise<unknown> => import(url);

/** The datatypes `pkg` brings, for "create new". */
export function datatypes(pkg: Repo3Package): Promise<DatatypeInfo[]> {
  return datatypesIn(pkg, importModule);
}

/** A new, private repo 3 document of `pkg`'s datatype `id`. */
export async function createFromDatatype(pkg: Repo3Package, id: string): Promise<Created> {
  log(`pop: repo 3 creating a ${id} from ${pkg.packageJson.name ?? pkg.key}`);
  const module = await loadDatatype(pkg, id, importModule);
  const { repo } = await node();
  const created = await createDoc(repo, { type: id, module, packageUrl: pkg.key }, log);
  log(`pop: repo 3 created ${created.name} (${id}) at ${created.url}`);
  return created;
}

/** A long url for a `<patchwork-view>`: its document, or its view at heads. */
export async function findForView(url: string, signal: AbortSignal): Promise<DocHandle<unknown>> {
  const { repo } = await node();
  return findAt(repo, url, signal, log);
}

export async function read(url: string): Promise<Repo3Package> {
  const { repo } = await node();
  return readPackage(repo, url, location.origin, AbortSignal.timeout(30_000));
}

/** A JSON file in a long-id document, or undefined if there's none at `path`. */
export async function readJson(url: string, path: string[]): Promise<unknown> {
  const { repo } = await node();
  const signal = AbortSignal.timeout(30_000);
  const handle = await find<unknown>(repo, url as AutomergeUrl, signal, log);
  const resolved = await resolvePath(repo, handle.view(handle.heads()), path, signal);
  if (!resolved) return undefined;
  const text = typeof resolved.content === "string"
    ? resolved.content
    : new TextDecoder().decode(resolved.content);
  return JSON.parse(text);
}

/**
 * Call `onChange` whenever the document at `url` gets new heads. Resolves to
 * what stops it once the document is found; rejects if it isn't, within 30s,
 * for the caller to try again (follow.ts settles the bursts).
 */
export async function watch(url: string, onChange: () => void): Promise<() => void> {
  const { repo } = await node();
  const handle = await find<unknown>(repo, url as AutomergeUrl, AbortSignal.timeout(30_000), log);
  const changed = () => onChange();
  handle.on("heads-changed", changed);
  return () => void handle.off("heads-changed", changed);
}
