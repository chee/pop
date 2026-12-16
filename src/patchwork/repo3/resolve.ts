/**
 * A path in a package's folder document, resolved through an automerge-repo 3
 * Repo. It follows patchwork-filesystem's `resolvePath` (folder docs with a
 * `docs` list, directory docs keyed by path, file docs with `content` and
 * `mimeType`), which takes an automerge-repo 2 Repo and so can't be used here.
 */

import {
  Automerge,
  isValidAutomergeUrl,
  type AutomergeUrl,
  type DocHandle,
  type Repo,
} from "automerge-repo-3/slim";
import { find as findPatiently } from "./find.ts";

export type Resolved = {
  content: string | Uint8Array;
  type: string;
  /**
   * Every document on the path was addressed with heads, so these are the
   * bytes for good and can be cached as immutable.
   */
  pinned: boolean;
};

type Walk = { visited: Set<string>; pinned: boolean };

const hasHeads = (url: unknown) => String(url).includes("#");

function asLink(value: unknown): AutomergeUrl | undefined {
  const url = Automerge.isImmutableString(value) ? String(value) : value;
  return typeof url === "string" && isValidAutomergeUrl(url) ? url : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

type Find = (url: AutomergeUrl) => Promise<DocHandle<unknown>>;

async function materialize(
  find: Find,
  node: unknown,
  hint: string | undefined,
  walk: Walk,
): Promise<Resolved | undefined> {
  const link = asLink(node);
  if (link) {
    if (walk.visited.has(link)) return undefined;
    walk.visited.add(link);
    walk.pinned &&= hasHeads(link);
    return materialize(find, (await find(link)).doc(), hint, walk);
  }
  if (isRecord(node) && !Automerge.isImmutableString(node) && "content" in node) {
    const mimeType = typeof node.mimeType === "string" ? node.mimeType : hint;
    return materialize(find, node.content, mimeType, walk);
  }
  if (node instanceof Uint8Array) {
    return {
      content: node,
      type: hint ?? "application/octet-stream",
      pinned: walk.pinned,
    };
  }
  if (typeof node === "string" || Automerge.isImmutableString(node)) {
    const text = String(node);
    return hint
      ? { content: text, type: hint, pinned: walk.pinned }
      : {
        content: JSON.stringify(text),
        type: "application/json",
        pinned: walk.pinned,
      };
  }
  if (node !== undefined && node !== null) {
    try {
      return {
        content: JSON.stringify(node),
        type: hint ?? "application/json",
        pinned: walk.pinned,
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function walkDirectory(
  find: Find,
  node: unknown,
  parts: string[],
  walk: Walk,
): Promise<Resolved | undefined> {
  const link = asLink(node);
  if (link) {
    const key = `${link}|${parts.join("/")}`;
    if (walk.visited.has(key)) return undefined;
    walk.visited.add(key);
    walk.pinned &&= hasHeads(link);
    return resolveIn(find, await find(link), parts, walk);
  }
  if (parts.length === 0) return materialize(find, node, undefined, walk);
  if (!isRecord(node)) return undefined;
  // longest prefix first: "dist/index.js", then "dist"
  for (let i = parts.length; i >= 1; i--) {
    const key = parts.slice(0, i).join("/");
    if (key in node) return walkDirectory(find, node[key], parts.slice(i), walk);
  }
  return undefined;
}

function isFolder(doc: unknown): doc is { docs: Array<{ name?: unknown; url?: unknown }> } {
  return isRecord(doc) && Array.isArray(doc.docs);
}

function isDirectory(doc: unknown): boolean {
  if (!isRecord(doc)) return false;
  const meta = doc["@patchwork"];
  return isRecord(meta) && meta.type === "directory";
}

async function resolveIn(
  find: Find,
  handle: DocHandle<unknown>,
  parts: string[],
  walk: Walk,
): Promise<Resolved | undefined> {
  const doc = handle.doc();
  if (parts.length === 0) return materialize(find, doc, undefined, walk);
  if (isDirectory(doc)) return walkDirectory(find, doc, parts, walk);
  if (isFolder(doc)) {
    const entry = doc.docs.find((d) => String(d.name) === parts[0]);
    const url = asLink(entry?.url);
    if (!url) return undefined;
    walk.pinned &&= hasHeads(url);
    return resolveIn(find, await find(url), parts.slice(1), walk);
  }
  return undefined;
}

/** `parts` (already decoded) in the document `root` is a handle to. */
export function resolvePath(
  repo: Repo,
  root: DocHandle<unknown>,
  parts: string[],
  signal?: AbortSignal,
): Promise<Resolved | undefined> {
  const patience = signal ?? AbortSignal.timeout(30_000);
  const find: Find = (url) => findPatiently<unknown>(repo, url, patience);
  return resolveIn(find, root, parts, {
    visited: new Set(),
    pinned: hasHeads(root.url),
  });
}

/** A branches doc stands for its default branch, as patchwork-filesystem's `getDefaultBranch`. */
export function defaultBranch(doc: unknown): AutomergeUrl | undefined {
  if (!isRecord(doc)) return undefined;
  const meta = doc["@patchwork"];
  if (!isRecord(meta) || meta.type !== "branches") return undefined;
  const branches = doc.branches;
  const branch = isRecord(branches) ? asLink(branches.default) : undefined;
  if (!branch) throw new Error(`branches doc has no "default" branch`);
  return branch;
}
