/**
 * `repo.find`, patient with documents the server isn't showing this node yet.
 *
 * A public document is unavailable to a fresh node for a few seconds after it
 * connects (about 2–3s against staging), until the server has taken in the
 * Anyone groups' ops it sends (node.ts). Keyhive says nothing when that's
 * done, so "unavailable" is taken to mean "not yet" and asked again until the
 * caller's signal gives up. Anything else, deleted or failed, is final.
 */

import {
  type AutomergeUrl,
  type DocHandle,
  parseAutomergeUrl,
  type Repo,
  stringifyAutomergeUrl,
  type UrlHeads,
} from "automerge-repo-3/slim";

const isUnavailable = (error: unknown) =>
  error instanceof Error && / is unavailable$/.test(error.message);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

export async function find<T>(
  repo: Repo,
  url: AutomergeUrl,
  signal: AbortSignal,
  log: (...args: unknown[]) => void = () => {},
): Promise<DocHandle<T>> {
  let wait = 250;
  for (let attempt = 1; ; attempt++) {
    try {
      return await repo.find<T>(url, { signal });
    } catch (error) {
      if (!isUnavailable(error) || signal.aborted) throw error;
      log(`pop: repo 3 ${url} unavailable (try ${attempt}), asking again in ${wait}ms`);
      await sleep(wait, signal);
      if (signal.aborted) throw error;
      wait = Math.min(wait * 2, 4000);
    }
  }
}

/** Whether `handle` gets `heads` before `signal` gives up. */
export function waitForHeads(
  handle: DocHandle<unknown>,
  heads: UrlHeads,
  signal: AbortSignal,
): Promise<boolean> {
  if (handle.hasHeads(heads)) return Promise.resolve(true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (found: boolean) => {
      handle.off("heads-changed", check);
      signal.removeEventListener("abort", aborted);
      resolve(found);
    };
    const check = () => {
      if (handle.hasHeads(heads)) done(true);
    };
    const aborted = () => done(false);
    handle.on("heads-changed", check);
    signal.addEventListener("abort", aborted);
    check();
  });
}

/**
 * The document `url` names, patiently (see {@link find}); for a url pinned to
 * heads, its view at those heads, once the document has them.
 */
export async function findAt<T>(
  repo: Repo,
  url: string,
  signal: AbortSignal,
  log: (...args: unknown[]) => void = () => {},
): Promise<DocHandle<T>> {
  const { documentId, heads } = parseAutomergeUrl(url as AutomergeUrl);
  const handle = await find<T>(repo, stringifyAutomergeUrl({ documentId }), signal, log);
  if (!heads) return handle;
  if (!handle.hasHeads(heads)) {
    log(`pop: repo 3 ${documentId} has ${handle.heads().join(",")}, waiting for ${heads.join(",")}`);
  }
  if (!(await waitForHeads(handle as DocHandle<unknown>, heads, signal))) {
    throw new Error(`pop: repo 3 never got heads ${heads.join(",")} of ${documentId}`);
  }
  return handle.view(heads);
}
