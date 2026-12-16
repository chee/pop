/**
 * The automerge-repo 3 side of the tray, against an in-memory repo 3 whose
 * documents get 32-byte ids, as keyhive mints them on the sync server.
 */

import { before, test } from "node:test";
import assert from "node:assert/strict";
import {
  type AutomergeUrl,
  initializeBase64Wasm,
  MemoryBackend,
  Repo,
  stringifyAutomergeUrl,
} from "automerge-repo-3/slim";
import { automergeWasmBase64 } from "automerge-3/automerge.wasm.base64";
import { isLongAutomergeUrl } from "../src/patchwork/repo3/ids.ts";
import { createAnswerer } from "../src/patchwork/repo3/handoff.ts";
import { readPackage } from "../src/patchwork/repo3/packages.ts";
import { resolvePath } from "../src/patchwork/repo3/resolve.ts";
import { type HandoffReply, serveHandoffs } from "../src/patchwork/repo3/serve.ts";

let repo: Repo;

before(async () => {
  await initializeBase64Wasm(automergeWasmBase64);
  repo = new Repo({
    backend: new MemoryBackend({
      mintDocumentId: () => crypto.getRandomValues(new Uint8Array(32)),
    }),
  });
});

const file = (content: string, mimeType: string) => ({ content, mimeType });

/** A pushwork-style package: a folder doc listing file docs. */
async function makePackage() {
  const files: Record<string, unknown> = {
    "package.json": file(
      JSON.stringify({
        name: "long-package",
        exports: { ".": "./index.js", "./imports.json": "./dist/imports.json" },
        patchwork: {
          plugins: {
            "patchwork:tool": {
              Thing: { name: "A thing", export: ".", style: "./thing.css" },
            },
          },
        },
      }),
      "application/json",
    ),
    "index.js": file("export default 1", "text/javascript"),
  };
  const docs = [];
  for (const [name, content] of Object.entries(files)) {
    docs.push({ name, type: "file", url: (await repo.create(content)).url });
  }
  const dist = await repo.create({
    docs: [{
      name: "imports.json",
      type: "file",
      url: (await repo.create(file(JSON.stringify({ ms: "/x/ms.js" }), "application/json"))).url,
    }],
  });
  docs.push({ name: "dist", type: "folder", url: dist.url });
  return repo.create({ docs });
}

test("long ids are told apart from automerge-repo 2 ones", async () => {
  const handle = await repo.create({});
  assert.ok(isLongAutomergeUrl(handle.url));
  assert.ok(isLongAutomergeUrl(`${handle.url}#abc/some/path.js`));
  assert.ok(!isLongAutomergeUrl("automerge:6iXwddwF9cwrjmM5yqp2xUENxUY"));
  assert.ok(!isLongAutomergeUrl("https://example.com/"));
  assert.ok(!isLongAutomergeUrl(undefined));
  // a 16-byte id zero-padded to 32 is still an old one
  const padded = new Uint8Array(32);
  padded.set(crypto.getRandomValues(new Uint8Array(16)));
  assert.ok(!isLongAutomergeUrl(stringifyAutomergeUrl({ documentId: padded as never })));
});

test("paths resolve through folders, pinned only when every link is", async () => {
  const pkg = await makePackage();
  const pinnedRoot = pkg.view(pkg.heads());
  const resolved = await resolvePath(repo, pinnedRoot, ["dist", "imports.json"]);
  assert.equal(resolved?.type, "application/json");
  assert.deepEqual(JSON.parse(String(resolved?.content)), { ms: "/x/ms.js" });
  // the folder's links are bare, so what's behind them can move
  assert.equal(resolved?.pinned, false);
  assert.equal(await resolvePath(repo, pinnedRoot, ["nope"]), undefined);
});

test("a package's json and plugins are read as the database keeps them", async () => {
  const pkg = await makePackage();
  const read = await readPackage(repo, pkg.url, "https://patchwork.test");
  assert.equal(read.key, pkg.url);
  assert.ok(read.importUrl.startsWith(`${pkg.url}#`));
  assert.equal(read.version, read.importUrl.split("#")[1]);
  assert.equal(read.base, `https://patchwork.test/${encodeURIComponent(read.importUrl)}/`);
  assert.equal(read.packageJson.name, "long-package");
  assert.deepEqual(read.imports, { ms: "/x/ms.js" });
  assert.deepEqual(read.plugins, [{
    type: "patchwork:tool",
    id: "thing",
    name: "A thing",
    export: ".",
    style: `${read.base}thing.css`,
  }]);
});

const request = (handoffURL: string, type: "request" | "resolve" = "request") => ({
  id: crypto.randomUUID(),
  type,
  request: { url: `https://patchwork.test/${encodeURIComponent(handoffURL)}`, handoffURL },
});

test("a request without heads redirects to the heads it has now", async () => {
  const pkg = await makePackage();
  const answerer = createAnswerer(async () => repo);
  const message = request(`${pkg.url}/dist/imports.json`);
  const reply = await answerer.answer(message);
  assert.equal(reply.type, "response");
  if (reply.type !== "response") return;
  assert.equal(reply.id, message.id);
  assert.equal(reply.response.status, 307);
  const pinned = stringifyAutomergeUrl({ documentId: pkg.documentId, heads: pkg.heads() });
  assert.equal(
    reply.response.headers?.location,
    `/${encodeURIComponent(pinned)}/dist/imports.json`,
  );
});

test("a request with heads gets the file", async () => {
  const pkg = await makePackage();
  const answerer = createAnswerer(async () => repo);
  const pinned = stringifyAutomergeUrl({ documentId: pkg.documentId, heads: pkg.heads() });
  const reply = await answerer.answer(request(`${pinned}/index.js`));
  assert.equal(reply.type, "response");
  if (reply.type !== "response") return;
  assert.equal(reply.response.status, 200);
  assert.equal(reply.response.body, "export default 1");
  assert.equal(reply.response.headers?.["content-type"], "text/javascript");
  // index.js is linked bare from the folder: don't let it be cached forever
  assert.equal(reply.response.headers?.["cache-control"], "no-store");

  const missing = await answerer.answer(request(`${pinned}/nope.js`));
  assert.equal(missing.type === "response" && missing.response.status, 404);
});

test("heads that never arrive abort, so nothing caches the miss", async () => {
  const pkg = await makePackage();
  const answerer = createAnswerer(async () => repo, { timeoutMs: 100 });
  const other = await repo.create({ other: true });
  const wrong = stringifyAutomergeUrl({ documentId: pkg.documentId, heads: other.heads() });
  const reply = await answerer.answer(request(`${wrong}/index.js`));
  assert.equal(reply.type, "abort");
});

test("only long-id requests are ours", () => {
  const answerer = createAnswerer(async () => repo);
  assert.ok(!answerer.answers(request("automerge:6iXwddwF9cwrjmM5yqp2xUENxUY/x.js")));
  assert.ok(!answerer.answers({ type: "online" }));
});

/** A MessagePort-alike that records what's posted on it. */
function fakePort() {
  const posted: unknown[] = [];
  return { posted, postMessage: (message: unknown) => void posted.push(message) };
}

test("a tab request is accepted, answered, and the page's own resolver silenced", async () => {
  const pkg = await makePackage();
  const listeners: Array<(event: MessageEvent) => void> = [];
  const serviceWorker = {
    addEventListener: (_: "message", fn: (event: MessageEvent) => void) => void listeners.push(fn),
    removeEventListener: () => {},
  };
  const channel = new BroadcastChannel("pop-test-handoff");
  const replied = Promise.withResolvers<HandoffReply>();
  const stop = serveHandoffs(
    {
      answers: createAnswerer(async () => repo).answers,
      answer: (m) =>
        createAnswerer(async () => repo).answer(m).then((r) => {
          replied.resolve(r);
          return r;
        }),
    },
    { channel, serviceWorker, log: () => {} },
  );
  try {
    const port = fakePort();
    const message = request(`${pkg.url}/index.js`, "resolve");
    for (const fn of listeners) {
      fn({ data: message, ports: [port] } as unknown as MessageEvent);
    }
    // the page's resolver replying after this listener ran goes nowhere
    port.postMessage({ type: "accepted", from: "page" });
    await replied.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const accepted = port.posted[0] as { type: string; lock?: string };
    assert.equal(accepted.type, "accepted");
    assert.ok(accepted.lock?.startsWith(`@patchwork/resolve/${message.id}/`));
    assert.equal((port.posted[1] as HandoffReply).id, message.id);
    assert.equal(port.posted.length, 2);
  } finally {
    stop();
    channel.close();
  }
});

test("a broadcast request is answered on the channel", async () => {
  const pkg = await makePackage();
  const name = `pop-test-${crypto.randomUUID()}`;
  const ours = new BroadcastChannel(name);
  const serviceWorkerSide = new BroadcastChannel(name);
  const logged: string[] = [];
  const stop = serveHandoffs(createAnswerer(async () => repo), {
    channel: ours,
    serviceWorker: undefined,
    locks: undefined as unknown as LockManager,
    log: (line) => void logged.push(String(line)),
  });
  try {
    const message = request(`${pkg.url}/index.js`);
    const reply = new Promise<HandoffReply>((resolve) => {
      serviceWorkerSide.onmessage = (event) => {
        if (event.data?.id === message.id) resolve(event.data);
      };
    });
    serviceWorkerSide.postMessage(message);
    const answered = await reply;
    assert.equal(answered.type === "response" && answered.response.status, 307);
    // say what it heard, that it's taking it, and what it answered
    await new Promise((resolve) => setTimeout(resolve, 0));
    const about = logged.filter((line) => line.includes(message.id));
    assert.ok(about.some((line) => /heard request .*answering with repo 3/.test(line)), about.join("\n"));
    assert.ok(about.some((line) => line.includes(`resolving ${message.request.handoffURL}`)));
    assert.ok(about.some((line) => / 307 → \/automerge%3A.* in \d+ms/.test(line)), about.join("\n"));
    assert.ok(about.some((line) => line.endsWith("reply posted")));
  } finally {
    stop();
    ours.close();
    serviceWorkerSide.close();
  }
});

test("the user's key comes out of the page's keyhive", async () => {
  const { userKey } = await import("../src/patchwork/repo3/node.ts");
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const key = await userKey({ active: { keyPair } });
  assert.ok("secret" in key);
  if (!("secret" in key)) return;
  assert.equal(key.secret.length, 32);
  assert.equal(key.public.length, 32);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  assert.deepEqual(key.public, raw);
  assert.ok("missing" in (await userKey(undefined)));
});

test("a repo 3 url isn't mistaken for a link it isn't", () => {
  assert.ok(!isLongAutomergeUrl("automerge:" as AutomergeUrl));
});

test("repo 3 tools get the tray's stack for every name the page gives repo 2", async () => {
  const { SHARED, repo3Imports, withRepo3, scopesWithRepo3 } = await import(
    "../src/patchwork/repo3/shared.ts"
  );
  const base = "https://patchwork.test/automerge%3Atool%23heads/tray.js";
  const imports = repo3Imports(base);
  assert.equal(
    imports["@automerge/automerge-repo"],
    "https://patchwork.test/automerge%3Atool%23heads/shared-automerge-repo.js",
  );
  assert.equal(imports["@automerge/automerge-repo/slim"], imports["@automerge/automerge-repo"]);
  assert.equal(imports["@automerge/automerge"], imports["@automerge/automerge/slim"]);
  assert.equal(Object.keys(imports).length, Object.values(SHARED).flat().length);

  // ours win over the package's, and the rest of its own stay
  const merged = withRepo3({ "@automerge/automerge-repo": "/elsewhere.js", ms: "/ms.js" }, imports);
  assert.equal(merged["@automerge/automerge-repo"], imports["@automerge/automerge-repo"]);
  assert.equal(merged.ms, "/ms.js");

  // a long-id catalog: each of its scopes, and the catalog as a whole
  const scopes = scopesWithRepo3(
    { "/cat/solid@1/": { "solid-js": "/cat/solid@1/x.js" } },
    "/cat/",
    imports,
  );
  assert.deepEqual(Object.keys(scopes).sort(), ["/cat/", "/cat/solid@1/"]);
  const scoped = scopes["/cat/solid@1/"] as Record<string, string>;
  assert.equal(scoped["solid-js"], "/cat/solid@1/x.js");
  assert.equal(scoped["@automerge/automerge-repo"], imports["@automerge/automerge-repo"]);
});

test("every shared module the tool ships has a source", async () => {
  const { SHARED } = await import("../src/patchwork/repo3/shared.ts");
  for (const file of Object.keys(SHARED)) {
    const source = new URL(
      `../src/patchwork/repo3/shared/${file.replace(/^shared-/, "").replace(/\.js$/, ".ts")}`,
      import.meta.url,
    );
    await Deno.stat(source);
  }
});

test("find asks again while the server says unavailable, and only then", async () => {
  const { find } = await import("../src/patchwork/repo3/find.ts");
  type FakeRepo = Parameters<typeof find>[0];
  const url = "automerge:x" as Parameters<typeof find>[1];
  const unavailable = () => new Error("Document x is unavailable");

  let calls = 0;
  const lateRepo = {
    find: async () => {
      if (++calls < 3) throw unavailable();
      return { url } as unknown;
    },
  } as unknown as FakeRepo;
  const found = await find(lateRepo, url, AbortSignal.timeout(5000));
  assert.equal((found as unknown as { url: string }).url, url);
  assert.equal(calls, 3);

  let deletedCalls = 0;
  const deletedRepo = {
    find: async () => {
      deletedCalls++;
      throw new Error("Document x was deleted");
    },
  } as unknown as FakeRepo;
  await assert.rejects(find(deletedRepo, url, AbortSignal.timeout(5000)), /was deleted/);
  assert.equal(deletedCalls, 1);

  const neverRepo = { find: async () => { throw unavailable(); } } as unknown as FakeRepo;
  const started = Date.now();
  await assert.rejects(find(neverRepo, url, AbortSignal.timeout(600)), /is unavailable/);
  assert.ok(Date.now() - started < 1500);
});
