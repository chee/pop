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
import { find } from "./find.ts";
import { repo3Imports } from "./shared.ts";

export type { Node, Repo3Package };

export const log = (...args: unknown[]) => console.log(...args);

let started: Promise<Node> | undefined;

/**
 * The node, started on first call. A failed start is tried again next call.
 * Once it's up its Repo is `window.__repo`, to poke at from the console: the
 * page's own `window.repo` is automerge-repo 2.
 */
export function node(): Promise<Node> {
  started ??= startNode({ log }).then((node) => {
    (globalThis as { __repo?: unknown }).__repo = node.repo;
    log("pop: repo 3 is window.__repo", node.repo);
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

/** Call `onChange` whenever the document at `url` gets new heads. */
export function watch(url: string, onChange: () => void): () => void {
  let handle: DocHandle<unknown> | undefined;
  let stopped = false;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // a push lands as a burst of changes: wait for it to settle
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, 500);
  };
  void node()
    .then(({ repo }) => find<unknown>(repo, url as AutomergeUrl, stop.signal, log))
    .then((found) => {
      if (stopped) return;
      handle = found;
      handle.on("heads-changed", changed);
    })
    .catch(() => {});
  return () => {
    stopped = true;
    stop.abort();
    clearTimeout(timer);
    handle?.off("heads-changed", changed);
  };
}
