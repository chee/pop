/**
 * Long urls in `<patchwork-view>` come from repo 3.
 *
 * Every view finds its document through an `OverlayRepo`
 * (patchwork-providers) over the page's automerge-repo 2, which looks a long
 * url up on its own sync server and never finds it. This patches the page's
 * `OverlayRepo.prototype.find` so a long url is found by repo 3 instead and
 * its handle handed back as it is: a repo 3 tool gets a real repo 3 handle,
 * and so does its `element.repo.find` of a linked long doc. Everything else
 * goes to the original find, untouched.
 *
 * A patched find skips the `repo:handle-descriptor` round trip, so no
 * provider (drafts, local-files…) remaps a long url. A repo 2 tool given one
 * gets the repo 3 handle too, and may not cope. Part of the eager tray: it
 * imports nothing of repo 3 (the find it's given loads that).
 */

import { isLongAutomergeUrl } from "./ids.ts";

type Find = (id: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;

/** What's patched: a class whose instances `find`. */
export type OverlayRepoClass = { prototype: { find: Find } };

/** Finds a long url in repo 3, giving up when `signal` does. */
export type FindLong = (url: string, signal: AbortSignal) => Promise<unknown>;

/** Marks a patched find, so a second patch leaves it be. */
const PATCHED = Symbol.for("pop.overlay-repo.patched");

/** How long a view's find waits for repo 3 before it fails. */
const FIND_TIMEOUT_MS = 30_000;

/**
 * Patch `OverlayRepo.prototype.find` to send long urls to `findLong`. Returns
 * what puts the original back; a class already patched is left as it is, and
 * that patch's restore does nothing.
 */
export function patchOverlayRepo(
  OverlayRepo: OverlayRepoClass,
  findLong: FindLong,
  log: (...args: unknown[]) => void = (...args) => console.log(...args),
  timeoutMs = FIND_TIMEOUT_MS,
): () => void {
  const prototype = OverlayRepo.prototype;
  if ((prototype.find as { [PATCHED]?: true })[PATCHED]) {
    log("pop: OverlayRepo.find is already patched");
    return () => {};
  }
  const original = prototype.find;

  const find: Find = async function (this: unknown, id, options = {}) {
    if (!isLongAutomergeUrl(id)) return original.call(this, id, options);
    const started = performance.now();
    const ms = () => Math.round(performance.now() - started);
    log(`pop: overlay find ${id}: long, asking repo 3`);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const handle = await findLong(id, signal);
      log(`pop: overlay find ${id}: found in repo 3 in ${ms()}ms`, handle);
      return handle;
    } catch (error) {
      log(`pop: overlay find ${id}: failed after ${ms()}ms: ${error}`);
      throw error;
    }
  };
  (find as { [PATCHED]?: true })[PATCHED] = true;
  prototype.find = find;
  log("pop: patched OverlayRepo.find: long urls come from repo 3");

  return () => {
    if (prototype.find !== find) return;
    prototype.find = original;
    log("pop: put OverlayRepo.find back");
  };
}
