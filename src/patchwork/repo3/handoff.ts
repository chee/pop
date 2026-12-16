/**
 * Answering the service worker for automerge-repo 3 documents.
 *
 * The service worker turns a fetch of `/automerge%3A<id>…/path` into a handoff
 * (patchwork-bootloader's types.ts and service-worker.ts). It asks each tab
 * first, posting `{type: "resolve", …}` with a port to reply on, and only if
 * none of them will answer does it broadcast `{type: "request", …}` on
 * `@patchwork/handoff` for the automerge worker. Both of those resolve with
 * automerge-repo 2, which can't find a repo 3 document, so for long ids this
 * answers both ways, with the same replies the bootloader's resolver gives:
 *
 *   - no heads: a 307 to the same path pinned to the document's heads now
 *   - heads: the file, `immutable` if every document on the way was pinned
 *   - heads that haven't arrived in time: `abort`, a network error, which
 *     nothing can cache
 *
 * Only the shapes are copied here, not the types: the bootloader's are tied to
 * automerge-repo 2, and stale workers on either side mean they only ever grow.
 */

import {
  parseAutomergeUrl,
  stringifyAutomergeUrl,
  type AutomergeUrl,
  type DocHandle,
  type Repo,
  type UrlHeads,
} from "automerge-repo-3/slim";
import { defaultBranch, resolvePath } from "./resolve.ts";
import {
  isLongRequest,
  type Answerer,
  type HandoffReply,
  type HandoffRequestMessage,
} from "./serve.ts";
import { find } from "./find.ts";

const RESOLVE_TIMEOUT_MS = 30_000;

class Abort extends Error {}

function text(id: string, status: number, body: string): HandoffReply {
  return {
    id,
    type: "response",
    response: { status, body, headers: { "content-type": "text/plain" } },
  };
}

function waitForHeads(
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

export function createAnswerer(
  getRepo: () => Promise<Repo>,
  options: { timeoutMs?: number; log?: (...args: unknown[]) => void } = {},
): Answerer {
  const timeoutMs = options.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const log = options.log ?? (() => {});

  const resolve = async (
    id: string,
    handoffURL: string,
    signal: AbortSignal,
  ): Promise<HandoffReply> => {
    const [root, ...path] = handoffURL.split("/");
    if (path.length && !path[path.length - 1]) path.pop();
    const repo = await getRepo();
    const { documentId, heads } = parseAutomergeUrl(root as AutomergeUrl);
    log(`pop: handoff ${id} document ${documentId}, ${heads ? `heads ${heads.join(",")}` : "no heads"}, path /${path.join("/")}`);

    if (!heads) {
      log(`pop: handoff ${id} finding ${documentId}`);
      let handle = await find<unknown>(repo, stringifyAutomergeUrl({ documentId }), signal, log);
      const branch = defaultBranch(handle.doc());
      if (branch) {
        log(`pop: handoff ${id} following its default branch to ${branch}`);
        handle = await find<unknown>(repo, branch, signal, log);
      }
      const pinned = stringifyAutomergeUrl({
        documentId: handle.documentId,
        heads: handle.heads(),
      });
      const rest = path.length ? `/${path.join("/")}` : "";
      return {
        id,
        type: "response",
        response: {
          status: 307,
          headers: {
            location: `/${encodeURIComponent(pinned)}${rest}`,
            "cache-control": "no-store",
          },
        },
      };
    }

    log(`pop: handoff ${id} finding ${documentId}`);
    const base = await find<unknown>(repo, stringifyAutomergeUrl({ documentId }), signal, log);
    if (!base.hasHeads(heads)) {
      log(`pop: handoff ${id} has ${base.heads().join(",")}, waiting for ${heads.join(",")}`);
    }
    if (!(await waitForHeads(base, heads, signal))) {
      throw new Abort(`heads not found for ${root} within ${timeoutMs}ms`);
    }
    log(`pop: handoff ${id} has the heads, walking /${path.join("/")}`);
    const resolved = await resolvePath(
      repo,
      base.view(heads),
      path.map(decodeURIComponent),
      signal,
    );
    if (!resolved) {
      log(`pop: handoff ${id} nothing at /${path.join("/")}`);
      return text(id, 404, `nothing at ${path.join("/")} in ${root}`);
    }
    log(`pop: handoff ${id} found ${resolved.type}${resolved.pinned ? ", pinned" : ""}`);
    return {
      id,
      type: "response",
      response: {
        status: 200,
        body: typeof resolved.content === "string"
          ? resolved.content
          : new Uint8Array(resolved.content),
        headers: {
          "content-type": resolved.type,
          "cache-control": resolved.pinned
            ? "public, max-age=31536000, immutable"
            : "no-store",
        },
      },
    };
  };

  return {
    answers: isLongRequest,

    async answer({ id, request }) {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        return await Promise.race([
          resolve(id, request.handoffURL, signal),
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () =>
              reject(new Abort(`no answer for ${request.handoffURL} within ${timeoutMs}ms`))
            )
          ),
        ]);
      } catch (error) {
        if (error instanceof Abort) return { id, type: "abort", reason: error.message };
        if (signal.aborted) {
          return { id, type: "abort", reason: `timed out after ${timeoutMs}ms` };
        }
        console.error("pop: couldn't resolve %s", request.handoffURL, error);
        return text(id, 557, error instanceof Error ? error.message : String(error));
      }
    },
  };
}
