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
import { findAt } from "../src/patchwork/repo3/find.ts";
import { patchOverlayRepo } from "../src/patchwork/repo3/overlay.ts";
import {
  createDoc,
  datatypeModule,
  datatypesIn,
  exportPath,
  loadDatatype,
  moduleUrl,
  pluginsOf,
} from "../src/patchwork/repo3/create.ts";
import { fromHex, watchServerPeers } from "../src/patchwork/repo3/node.ts";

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

test("starting says online, so the service worker re-sends what's in flight", async () => {
  const pkg = await makePackage();
  const name = `pop-test-${crypto.randomUUID()}`;
  const ours = new BroadcastChannel(name);
  const serviceWorkerSide = new BroadcastChannel(name);
  // a request the service worker broadcast before pop was listening
  const stranded = request(`${pkg.url}/index.js`);
  const reply = Promise.withResolvers<HandoffReply>();
  serviceWorkerSide.onmessage = (event) => {
    // what the service worker does with an online: re-broadcast what's pending
    if (event.data?.type === "online") serviceWorkerSide.postMessage(stranded);
    if (event.data?.id === stranded.id) reply.resolve(event.data);
  };
  const logged: string[] = [];
  const stop = serveHandoffs(createAnswerer(async () => repo), {
    channel: ours,
    serviceWorker: undefined,
    locks: undefined as unknown as LockManager,
    log: (line) => void logged.push(String(line)),
  });
  try {
    const answered = await reply.promise;
    assert.equal(answered.type === "response" && answered.response.status, 307);
    assert.ok(logged.some((line) => /posted online/.test(line)), logged.join("\n"));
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

test("bare imports are rewritten as an import map would resolve them", async () => {
  const { rewriteImports } = await import("../src/patchwork/repo3/rewrite.ts");
  const source = [
    `import { Repo } from "@automerge/automerge-repo";`,
    `export * from '@automerge/automerge';`,
    `import fp from "lodash/fp";`,
    `import local from "./local.js";`,
    `import abs from "https://esm.example/x.js";`,
    `import nope from "nope";`,
    `const lazy = await import("ms");`,
    `const computed = await import("m" + "s");`,
    `const meta = import.meta.url;`,
  ].join("\n");
  const { code, rewritten, unmapped } = rewriteImports(source, {
    "@automerge/automerge-repo": "https://tray.test/shared-automerge-repo.js",
    "@automerge/automerge": "https://tray.test/it's-automerge.js",
    "lodash/": "https://cat.test/lodash@4/",
    ms: "https://cat.test/ms.js",
  });
  assert.equal(
    code,
    [
      `import { Repo } from "https://tray.test/shared-automerge-repo.js";`,
      `export * from "https://tray.test/it's-automerge.js";`,
      `import fp from "https://cat.test/lodash@4/fp";`,
      `import local from "./local.js";`,
      `import abs from "https://esm.example/x.js";`,
      `import nope from "nope";`,
      `const lazy = await import("https://cat.test/ms.js");`,
      `const computed = await import("m" + "s");`,
      `const meta = import.meta.url;`,
    ].join("\n"),
  );
  assert.equal(rewritten.length, 4);
  assert.deepEqual(unmapped, ["nope"]);
});

test("a catalog scope covers its paths whether the doc is pinned or not", async () => {
  const { scopeFor } = await import("../src/patchwork/repo3/rewrite.ts");
  const scopes = {
    "/automerge%3Acat/": { a: "/wide.js" },
    "/automerge%3Acat/debug@4/": { ms: "/ms.js" },
    "/automerge%3Acat/debug@4/src/": { ms: "/ms-src.js" },
  };
  assert.deepEqual(scopeFor(scopes, "debug@4/src/browser.js"), { ms: "/ms-src.js" });
  assert.deepEqual(scopeFor(scopes, "debug@4/index.js"), { ms: "/ms.js" });
  assert.deepEqual(scopeFor(scopes, "other/index.js"), { a: "/wide.js" });
});

test("the tray hands over a tool's JavaScript with its bare imports resolved", async () => {
  const app = [
    `import { Repo } from "@automerge/automerge-repo";`,
    `import ms from "ms";`,
    `import debug from "debug";`,
    `export { Repo, ms, debug };`,
  ].join("\n");
  const docs = [];
  for (const [name, content] of Object.entries({
    "package.json": file(
      JSON.stringify({ name: "rewritten", exports: { "./imports.json": "./imports.json" } }),
      "application/json",
    ),
    "imports.json": file(JSON.stringify({ ms: "/catalog/ms@2/index.js" }), "application/json"),
    "scopes.json": file(
      JSON.stringify({ "/automerge%3Aself/vendor/": { debug: "./debug.js" } }),
      "application/json",
    ),
    "app.js": file(app, "text/javascript"),
    "plain.js": file(`import "./app.js";`, "text/javascript"),
  })) {
    // linked at their heads, so an untouched file is pinned all the way down
    const handle = await repo.create(content);
    docs.push({ name, type: "file", url: `${handle.url}#${handle.heads().join("|")}` });
  }
  const vendor = await repo.create({
    docs: [{ name: "lib.js", type: "file", url: (await repo.create(file(app, "text/javascript"))).url }],
  });
  docs.push({ name: "vendor", type: "folder", url: vendor.url });
  const pkg = await repo.create({ docs });
  const pinned = `${pkg.url}#${pkg.heads().join("|")}`;

  const logged: string[] = [];
  const answerer = createAnswerer(async () => repo, {
    log: (line) => void logged.push(String(line)),
    rewrite: {
      repo3: () => ({ "@automerge/automerge-repo": "https://tray.test/shared-automerge-repo.js" }),
      base: "https://patchwork.test/",
    },
  });
  const body = async (path: string) => {
    const reply = await answerer.answer(request(`${pinned}/${path}`));
    assert.equal(reply.type, "response");
    if (reply.type !== "response") throw new Error("no response");
    return reply.response;
  };

  const rewritten = await body("app.js");
  assert.equal(rewritten.status, 200);
  assert.equal(rewritten.headers?.["cache-control"], "no-store");
  assert.match(String(rewritten.body), /from "https:\/\/tray\.test\/shared-automerge-repo\.js"/);
  assert.match(String(rewritten.body), /from "https:\/\/patchwork\.test\/catalog\/ms@2\/index\.js"/);
  // only the vendor/ scope maps debug
  assert.match(String(rewritten.body), /from "debug"/);
  assert.ok(logged.some((line) => line.includes("rewrote 2 imports in /app.js")));
  assert.ok(logged.some((line) => line.includes("nothing maps debug")));

  const scoped = await body("vendor/lib.js");
  assert.match(String(scoped.body), /from "https:\/\/patchwork\.test\/debug\.js"/);

  // with rewriting off, as it was; and what isn't rewritten is answered just
  // the same with it on: nothing bare, or not JavaScript
  const unrewritten = createAnswerer(async () => repo);
  const as = async (path: string) => {
    const reply = await unrewritten.answer(request(`${pinned}/${path}`));
    if (reply.type !== "response") throw new Error("no response");
    return reply.response;
  };
  assert.equal((await as("app.js")).body, app);
  for (const path of ["plain.js", "imports.json"]) {
    assert.deepEqual(await body(path), await as(path), path);
  }
  // which, pinned, may be kept for good; app.js, rewritten, may not
  assert.match(String((await as("plain.js")).headers?.["cache-control"]), /immutable/);
  assert.match(String((await as("app.js")).headers?.["cache-control"]), /immutable/);
});

/** Stands in for patchwork-providers' OverlayRepo: finds from "repo 2". */
function fakeOverlayRepo() {
  return class OverlayRepo {
    name = "an overlay";
    find(id: unknown, _options?: { signal?: AbortSignal }): Promise<unknown> {
      return Promise.resolve({ from: "repo 2", id, by: this.name });
    }
  };
}

test("a patched OverlayRepo finds long urls in repo 3 and the rest as before", async () => {
  const OverlayRepo = fakeOverlayRepo();
  const original = OverlayRepo.prototype.find;
  const asked: { url: string; signal: AbortSignal }[] = [];
  const logged: string[] = [];
  const restore = patchOverlayRepo(
    OverlayRepo,
    (url, signal) => {
      asked.push({ url, signal });
      return Promise.resolve({ from: "repo 3", url });
    },
    (line) => void logged.push(String(line)),
  );
  try {
    const overlay = new OverlayRepo();
    const long = (await repo.create({})).url;
    assert.deepEqual(await overlay.find(long), { from: "repo 3", url: long });
    assert.equal(asked.length, 1);
    assert.ok(!asked[0].signal.aborted, "with a signal that gives up later");

    const short = "automerge:6iXwddwF9cwrjmM5yqp2xUENxUY";
    assert.deepEqual(await overlay.find(short), { from: "repo 2", id: short, by: "an overlay" });
    assert.equal(asked.length, 1, "a short url never reaches repo 3");

    // the caller's signal is passed on
    const caller = new AbortController();
    await overlay.find(long, { signal: caller.signal });
    caller.abort();
    assert.ok(asked[1].signal.aborted);

    assert.ok(logged.some((line) => line.includes(`overlay find ${long}`)), logged.join("\n"));

    // patching twice doesn't wrap twice, and its restore leaves the first be
    const again = patchOverlayRepo(OverlayRepo, () => Promise.reject(new Error("second")), () => {});
    assert.deepEqual(await overlay.find(long), { from: "repo 3", url: long });
    again();
    assert.deepEqual(await overlay.find(long), { from: "repo 3", url: long });
  } finally {
    restore();
  }
  assert.equal(OverlayRepo.prototype.find, original, "restore puts the original back");
});

test("a failed repo 3 find reaches the view as a rejection", async () => {
  const OverlayRepo = fakeOverlayRepo();
  const restore = patchOverlayRepo(OverlayRepo, () => Promise.reject(new Error("nope")), () => {});
  try {
    const long = (await repo.create({})).url;
    await assert.rejects(new OverlayRepo().find(long), /nope/);
  } finally {
    restore();
  }
});

test("findAt finds a document, or its view at pinned heads", async () => {
  const handle = await repo.create<{ n: number }>({ n: 1 });
  const first = handle.heads();
  await handle.change((d) => void (d.n = 2));
  const signal = AbortSignal.timeout(5_000);

  const found = await findAt<{ n: number }>(repo, handle.url, signal);
  assert.equal(found.doc()?.n, 2);

  const pinned = stringifyAutomergeUrl({ documentId: handle.documentId, heads: first });
  const view = await findAt<{ n: number }>(repo, pinned, signal);
  assert.equal(view.doc()?.n, 1);
  assert.deepEqual(view.heads(), first);
});

test("findAt gives up on heads it never gets", async () => {
  const handle = await repo.create<{ n: number }>({ n: 1 });
  const other = await repo.create<{ n: number }>({ n: 1 });
  const pinned = stringifyAutomergeUrl({ documentId: handle.documentId, heads: other.heads() });
  await assert.rejects(findAt(repo, pinned, AbortSignal.timeout(100)), /heads/);
});

test("a datatype's export resolves as the package database resolves it", () => {
  const pkg = {
    exports: {
      ".": "./index.js",
      "./datatype": { patchwork: "./dt.patchwork.js", import: "./dt.js" },
      "./plain": { import: "./plain.js", require: "./plain.cjs" },
    },
  };
  assert.equal(exportPath(pkg), "./index.js");
  assert.equal(exportPath(pkg, "./datatype"), "./dt.patchwork.js");
  assert.equal(exportPath(pkg, "./plain"), "./plain.js");
  assert.equal(exportPath({ main: "./main.js" }), "./main.js");
  assert.throws(() => exportPath(pkg, "./missing"), /no export/);
  assert.equal(
    moduleUrl(
      {
        key: "k", importUrl: "i", version: "v", base: "https://site.test/abc/",
        packageJson: pkg, plugins: [],
      },
      { type: "patchwork:datatype", id: "thing", export: "./datatype" },
    ),
    "https://site.test/abc/dt.patchwork.js",
  );
});

test("a datatype module is its default, if it has one, and must init", () => {
  const init = () => {};
  assert.equal(datatypeModule({ default: { init } }, "x").init, init);
  assert.equal(datatypeModule({ init }, "x").init, init);
  assert.throws(() => datatypeModule({ default: {} }, "thing"), /thing datatype's module has no init/);
});

test("a new document gets its datatype's init, its type, its package and a name", async () => {
  const created = await createDoc(repo, {
    type: "thing",
    packageUrl: "automerge:pkg",
    module: {
      init(doc: { title?: string; items?: unknown[] }) {
        doc.title = "a fresh thing";
        doc.items = [];
      },
      getTitle: (doc: { title: string }) => doc.title,
    },
  });
  assert.ok(isLongAutomergeUrl(created.url));
  assert.equal(created.name, "a fresh thing");
  assert.equal(created.type, "thing");
  const doc = (await repo.find<Record<string, unknown>>(created.url)).doc();
  assert.deepEqual(doc?.items, []);
  assert.deepEqual(doc?.["@patchwork"], { type: "thing", suggestedImportUrl: "automerge:pkg" });

  const untitled = await createDoc(repo, { type: "blank", module: { init() {} } });
  assert.equal(untitled.name, "new blank");
});

test("the server's peer id is heard from each dial, before and after it connects", () => {
  const heard: string[] = [];
  const listeners: Array<(status: { peerId?: string }) => void> = [];
  let started: unknown;
  const adapter = {
    start(host: unknown) {
      started = host;
    },
    stop: () => Promise.resolve(),
  };
  watchServerPeers(adapter as never, (peerId) => void heard.push(peerId));
  adapter.start({
    accept: () => Promise.resolve("p"),
    dial: () => ({
      status: { peerId: "0xaa" },
      subscribe: (fn: (status: { peerId?: string }) => void) => void listeners.push(fn),
    }),
  });
  const host = started as { dial: (d: unknown, o: unknown) => unknown };
  host.dial({}, {});
  listeners[0]({});
  listeners[0]({ peerId: "bb" });
  assert.deepEqual(heard, ["0xaa", "bb"]);
  assert.deepEqual([...fromHex("0x0aff")], [10, 255]);
  assert.throws(() => fromHex("xyz"), /not hex/);
});

/** A package as readPackage gives one, served from `base`. */
const pkgAt = (packageJson: Record<string, unknown>, plugins: Array<Record<string, unknown>> = []) => ({
  key: "automerge:pkg",
  importUrl: "automerge:pkg#h",
  version: "h",
  base: "https://site.test/automerge%3Apkg%23h/",
  packageJson,
  plugins: plugins as never,
});

test("an index.js package's datatypes come from the plugins its entry exports", async () => {
  // knitfold's shape: no patchwork.plugins, main is an entry exporting `plugins`
  const init = (doc: { rows?: number }) => void (doc.rows = 3);
  const imported: string[] = [];
  const entry = {
    plugins: [
      { type: "patchwork:datatype", id: "knitfold", name: "Knitfold Scarf", icon: "Shirt",
        load: () => Promise.resolve({ init }) },
      { type: "patchwork:datatype", id: "yarn", name: "Yarn", unlisted: true },
      { type: "patchwork:tool", id: "knitfold", name: "Knitfold" },
    ],
  };
  const importModule = (url: string) => {
    imported.push(url);
    return Promise.resolve(entry);
  };
  const pkg = pkgAt({ name: "knitfold", main: "./dist/index.js" });

  assert.deepEqual(await datatypesIn(pkg, importModule), [
    { id: "knitfold", name: "Knitfold Scarf", icon: "Shirt" },
  ]);
  assert.deepEqual(imported, ["https://site.test/automerge%3Apkg%23h/dist/index.js"]);

  const module = await loadDatatype(pkg, "knitfold", importModule);
  assert.equal(module.init, init);
  await assert.rejects(loadDatatype(pkg, "nope", importModule), /knitfold has no datatype nope/);
});

test("a manifest package's datatypes come from its package.json, without importing", async () => {
  const pkg = pkgAt(
    { name: "manifested", exports: { "./datatype": "./dt.js" } },
    [
      { type: "patchwork:datatype", id: "thing", name: "Thing", export: "./datatype" },
      { type: "patchwork:datatype", id: "part", name: "Part", export: "./datatype", unlisted: true },
      { type: "patchwork:tool", id: "thing" },
    ],
  );
  const imported: string[] = [];
  const importModule = (url: string) => {
    imported.push(url);
    return Promise.resolve({ default: { init() {} } });
  };
  assert.deepEqual(await datatypesIn(pkg, importModule), [{ id: "thing", name: "Thing" }]);
  assert.deepEqual(imported, [], "listing needs no import");
  await loadDatatype(pkg, "thing", importModule);
  assert.deepEqual(imported, ["https://site.test/automerge%3Apkg%23h/dt.js"]);
});

test("an entry's plugins are its plugins export, or its default's", () => {
  const p = { type: "patchwork:datatype", id: "x" };
  assert.deepEqual(pluginsOf({ plugins: [p] }), [p]);
  assert.deepEqual(pluginsOf({ default: { plugins: [p] } }), [p]);
  assert.deepEqual(pluginsOf({ default: [p, { nonsense: true }] }), [p]);
  assert.deepEqual(pluginsOf({}), []);
});
