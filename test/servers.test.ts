/**
 * Picking the sync server: what counts as a url, where the choice is kept,
 * and the switchable socket that follows it without the node restarting.
 */

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { NetworkAdapterHost } from "@automerge/automerge-repo-subduction";
import type {
  WebSocketConnectionStatus,
  WebSocketNetworkAdapter,
} from "@automerge/automerge-repo-subduction-network-websocket";

// deno's own localStorage persists between runs: use one that doesn't
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  },
});

const {
  DEFAULT_SERVER,
  normalise,
  onSyncServer,
  SERVERS,
  serverName,
  setSyncServer,
  syncServer,
} = await import("../src/patchwork/servers.ts");
const { SwitchableNetwork } = await import("../src/patchwork/repo3/switchable.ts");

beforeEach(() => {
  setSyncServer(DEFAULT_SERVER);
  store.clear();
});

test("a typed server becomes a websocket url", () => {
  assert.equal(normalise("sync.example.com"), "wss://sync.example.com");
  assert.equal(normalise("  https://sync.example.com/  "), "wss://sync.example.com");
  assert.equal(normalise("http://localhost:8080"), "ws://localhost:8080");
  assert.equal(normalise("ws://localhost:8080/sub"), "ws://localhost:8080/sub");
  assert.equal(normalise(SERVERS[1].url), SERVERS[1].url, "a known one is left as it is");
  assert.equal(normalise(""), undefined);
  assert.equal(normalise("ftp://example.com"), undefined);
  assert.equal(normalise("not a url"), undefined);
});

test("prod until something else is picked, and the pick is kept", () => {
  assert.equal(syncServer(), SERVERS.find((s) => s.name === "prod")!.url);
  const staging = SERVERS.find((s) => s.name === "staging")!.url;
  setSyncServer("staging.example.com");
  assert.equal(syncServer(), "wss://staging.example.com");
  assert.equal(store.get("pop:sync-server"), "wss://staging.example.com");
  setSyncServer(staging);
  assert.equal(syncServer(), staging);
  setSyncServer(DEFAULT_SERVER);
  assert.equal(store.has("pop:sync-server"), false, "the default isn't stored");
});

test("a pick is announced once, and a bad one throws without changing anything", () => {
  const heard: string[] = [];
  const off = onSyncServer((url) => heard.push(url));
  setSyncServer("a.example.com");
  setSyncServer("a.example.com");
  assert.throws(() => setSyncServer("ftp://b.example.com"), /not a sync server url/);
  off();
  setSyncServer("c.example.com");
  assert.deepEqual(heard, ["wss://a.example.com"]);
  assert.equal(syncServer(), "wss://c.example.com");
});

test("servers are named, or shown by host", () => {
  assert.equal(serverName(SERVERS[0].url), SERVERS[0].name);
  assert.equal(serverName("wss://sync.example.com:9000"), "sync.example.com:9000");
});

class FakeAdapter {
  started = false;
  stopped = false;
  #status: WebSocketConnectionStatus = "idle";
  #listeners = new Set<(status: WebSocketConnectionStatus) => void>();
  constructor(readonly url: string) {}
  subscribe(listener: (status: WebSocketConnectionStatus) => void) {
    this.#listeners.add(listener);
    listener(this.#status);
    return () => this.#listeners.delete(listener);
  }
  set(status: WebSocketConnectionStatus) {
    this.#status = status;
    for (const listener of this.#listeners) listener(status);
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
    return Promise.resolve();
  }
}

test("switching stops the old socket and dials the new one on the same host", async () => {
  const made: FakeAdapter[] = [];
  const network = new SwitchableNetwork("wss://one.example.com", (url) => {
    const adapter = new FakeAdapter(url);
    made.push(adapter);
    return adapter as unknown as WebSocketNetworkAdapter;
  });
  const statuses: string[] = [];
  network.subscribe((status) => statuses.push(status));
  network.start({} as NetworkAdapterHost);
  made[0].set("connected");

  await network.switchTo("wss://two.example.com");
  assert.equal(network.url, "wss://two.example.com");
  assert.ok(made[0].stopped, "the old one is stopped");
  assert.equal(made[1].url, "wss://two.example.com");
  assert.ok(made[1].started, "the new one is dialled");

  made[0].set("closed");
  assert.equal(network.status, "idle", "the old socket's news is ignored");
  made[1].set("connected");
  assert.deepEqual(statuses, ["idle", "connected", "idle", "connected"]);
});

test("two quick switches dial only the last", async () => {
  const made: FakeAdapter[] = [];
  const network = new SwitchableNetwork("wss://one.example.com", (url) => {
    const adapter = new FakeAdapter(url);
    made.push(adapter);
    return adapter as unknown as WebSocketNetworkAdapter;
  });
  network.start({} as NetworkAdapterHost);
  await Promise.all([
    network.switchTo("wss://two.example.com"),
    network.switchTo("wss://three.example.com"),
  ]);
  assert.deepEqual(made.filter((a) => a.started).map((a) => a.url), [
    "wss://one.example.com",
    "wss://three.example.com",
  ]);
});
