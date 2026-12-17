/**
 * Following a package to its new versions, the way the page's ModuleWatcher
 * does: settle a burst, one read at a time, retry what fails.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { follow } from "../src/patchwork/repo3/follow.ts";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A package whose version the test moves, and a watch the test fires. */
function fakePackage() {
  let version = "v1";
  let onChange: (() => void) | undefined;
  let reads = 0;
  let reading = 0;
  let mostAtOnce = 0;
  let unwatched = 0;
  let gate: Promise<void> | undefined;
  const pkg = {
    get reads() { return reads; },
    get mostAtOnce() { return mostAtOnce; },
    get unwatched() { return unwatched; },
    get watching() { return onChange !== undefined; },
    set version(v: string) { version = v; },
    /** Hold reads until the returned function is called. */
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      return () => { gate = undefined; release(); };
    },
    fire() { onChange?.(); },
    watch(fn: () => void) {
      onChange = fn;
      return Promise.resolve(() => {
        unwatched++;
        onChange = undefined;
      });
    },
    async read() {
      reads++;
      reading++;
      mostAtOnce = Math.max(mostAtOnce, reading);
      const at = version;
      await gate;
      reading--;
      return { version: at };
    },
  };
  return pkg;
}

test("reads on start, and again when a change settles; the same version isn't applied twice", async () => {
  const pkg = fakePackage();
  const applied: string[] = [];
  const follower = follow({
    name: "p",
    watch: pkg.watch,
    read: pkg.read,
    apply: (p) => void applied.push(p.version),
    log: () => {},
    settleMs: 5,
  });
  await follower.first;
  assert.deepEqual(applied, ["v1"]);

  pkg.fire();
  pkg.fire();
  await tick(30);
  assert.deepEqual(applied, ["v1"], "a change that moved nothing applies nothing");

  pkg.version = "v2";
  pkg.fire();
  pkg.fire();
  pkg.fire();
  await tick(30);
  assert.deepEqual(applied, ["v1", "v2"]);
  follower.stop();
  assert.equal(pkg.unwatched, 1);
});

test("changes during a read become one more read, never one alongside it", async () => {
  const pkg = fakePackage();
  const applied: string[] = [];
  const follower = follow({
    name: "p",
    watch: pkg.watch,
    read: pkg.read,
    apply: (p) => void applied.push(p.version),
    log: () => {},
    settleMs: 1,
  });
  await follower.first;
  await tick(5);
  const before = pkg.reads;

  const release = pkg.hold();
  pkg.version = "v2";
  follower.check();
  pkg.version = "v3";
  follower.check();
  follower.check();
  await tick(5);
  release();
  await tick(10);

  assert.equal(pkg.mostAtOnce, 1, "one read at a time");
  assert.equal(pkg.reads - before, 2, "the read in flight, then one more");
  assert.deepEqual(applied, ["v1", "v2", "v3"], "ending on the newest");
  follower.stop();
});

test("a failed read is tried again after a delay, and the error cleared", async () => {
  let fail = 2;
  const errors: unknown[] = [];
  const applied: string[] = [];
  const follower = follow({
    name: "p",
    watch: () => Promise.resolve(() => {}),
    read: () => (fail-- > 0 ? Promise.reject(new Error("not yet")) : Promise.resolve({ version: "v1" })),
    apply: (p) => void applied.push(p.version),
    onError: (error) => void errors.push(error),
    log: () => {},
    delays: [5, 5],
  });
  await follower.first;
  assert.deepEqual(applied, []);
  await tick(40);
  assert.deepEqual(applied, ["v1"]);
  assert.match(String(errors[0]), /not yet/);
  assert.equal(errors[errors.length - 1], undefined, "cleared once it worked");
  follower.stop();
});

test("a watch that can't attach yet keeps trying, then reads", async () => {
  let fail = 2;
  const pkg = fakePackage();
  const follower = follow({
    name: "p",
    watch: (fn) => (fail-- > 0 ? Promise.reject(new Error("unavailable")) : pkg.watch(fn)),
    read: pkg.read,
    apply: () => {},
    log: () => {},
    delays: [5],
  });
  await follower.first;
  await tick(40);
  assert.ok(pkg.watching, "attached in the end");
  follower.stop();
  assert.ok(!pkg.watching);
});

test("nothing is read or applied once stopped", async () => {
  const pkg = fakePackage();
  const applied: string[] = [];
  const follower = follow({
    name: "p",
    watch: pkg.watch,
    read: pkg.read,
    apply: (p) => void applied.push(p.version),
    log: () => {},
    settleMs: 1,
  });
  await follower.first;
  follower.stop();
  const reads = pkg.reads;
  pkg.version = "v2";
  follower.check();
  await tick(10);
  assert.equal(pkg.reads, reads);
  assert.deepEqual(applied, ["v1"]);
});
