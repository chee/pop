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
import { absolute, type Imports, rewriteImports, scopeFor } from "./rewrite.ts";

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

const isJavaScript = (type: string, path: string[]) =>
  /\b(java|ecma)script\b/.test(type) || /\.m?js$/.test(path[path.length - 1] ?? "");

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type RewriteOptions = {
  /** The tray's repo 3 stack's names and where they are (shared.ts). */
  repo3: () => Imports;
  /** What relative addresses in an import map are relative to: the page. */
  base: string;
};

export function createAnswerer(
  getRepo: () => Promise<Repo>,
  options: {
    timeoutMs?: number;
    log?: (...args: unknown[]) => void;
    /** Rewrite bare imports in JavaScript files (rewrite.ts). Off if unset. */
    rewrite?: RewriteOptions;
  } = {},
): Answerer {
  const timeoutMs = options.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const log = options.log ?? (() => {});

  /**
   * A package version's imports.json and scopes.json, read once: pinned to
   * its heads, a version's never change.
   */
  const maps = new Map<string, Promise<{ imports?: unknown; scopes?: unknown }>>();
  const mapsOf = (
    repo: Repo,
    root: string,
    view: DocHandle<unknown>,
    signal: AbortSignal,
  ) => {
    let found = maps.get(root);
    if (!found) {
      const json = async (parts: string[]) => {
        const resolved = await resolvePath(repo, view, parts, signal);
        if (!resolved) return undefined;
        try {
          return JSON.parse(
            typeof resolved.content === "string"
              ? resolved.content
              : new TextDecoder().decode(resolved.content),
          );
        } catch {
          return undefined;
        }
      };
      found = (async () => {
        const pkg = await json(["package.json"]);
        const declared = pkg?.exports?.["./imports.json"];
        const at = typeof declared === "string" ? declared : "imports.json";
        return {
          imports: await json(at.replace(/^\.\//, "").split("/")),
          scopes: await json(["scopes.json"]),
        };
      })();
      found.catch(() => maps.delete(root));
      maps.set(root, found);
    }
    return found;
  };

  /** The file's bare imports resolved, as the scopes the tray injects would. */
  const rewrite = async (
    id: string,
    repo: Repo,
    root: string,
    view: DocHandle<unknown>,
    path: string[],
    source: string,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    const settings = options.rewrite;
    if (!settings) return undefined;
    const { imports, scopes } = await mapsOf(repo, root, view, signal);
    // the most specific scope wins, and the tray's repo 3 over everything
    const map = {
      ...absolute(
        {
          ...(isMap(imports) ? imports : {}),
          ...(isMap(scopes) ? scopeFor(scopes, path.join("/")) : {}),
        },
        settings.base,
      ),
      ...settings.repo3(),
    };
    let result;
    try {
      result = rewriteImports(source, map);
    } catch (error) {
      log(`pop: handoff ${id} couldn't lex /${path.join("/")}, serving it as it is: ${error}`);
      return undefined;
    }
    if (result.unmapped.length) {
      log(`pop: handoff ${id} nothing maps ${result.unmapped.join(", ")}, left for the import map`);
    }
    if (!result.rewritten.length) return undefined;
    log(
      `pop: handoff ${id} rewrote ${result.rewritten.length} imports in /${path.join("/")}:`,
      Object.fromEntries(result.rewritten),
    );
    return result.code;
  };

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
    const view = base.view(heads);
    const decoded = path.map(decodeURIComponent);
    const resolved = await resolvePath(repo, view, decoded, signal);
    if (!resolved) {
      log(`pop: handoff ${id} nothing at /${path.join("/")}`);
      return text(id, 404, `nothing at ${path.join("/")} in ${root}`);
    }
    log(`pop: handoff ${id} found ${resolved.type}${resolved.pinned ? ", pinned" : ""}`);

    // Rewritten, it holds URLs into this version of the tray, so it mustn't
    // outlive it in the service worker's cache.
    if (options.rewrite && isJavaScript(resolved.type, decoded)) {
      const source = typeof resolved.content === "string"
        ? resolved.content
        : new TextDecoder().decode(resolved.content);
      const code = await rewrite(id, repo, root, view, decoded, source, signal);
      if (code !== undefined) {
        return {
          id,
          type: "response",
          response: {
            status: 200,
            body: code,
            headers: { "content-type": resolved.type, "cache-control": "no-store" },
          },
        };
      }
    }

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
