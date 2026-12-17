/**
 * The tray in a fake DOM. solid-js/html is a runtime template — a typo in it
 * is not a build error, it is an empty tray in the browser — so render it once
 * against a stubbed ModuleWatcher and check that what it says matches what it
 * injected.
 *
 * Run with browser export conditions, or solid-js/web resolves to the server
 * renderer: `deno test --conditions browser`. `deno task test` does this.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const CATALOG = "automerge:6iXwddwF9cwrjmM5yqp2xUENxUY";
const MODULE = "automerge:9xmenDMesy3VZPzExJqcnX5FdxZ";
// no export for its imports.json, and it should resolve anyway
const QUIET = "automerge:3fnHi7WBtSKfxhFA8vQd2wYVvpe";

const files: Record<string, unknown> = {
  [`/${encodeURIComponent(MODULE)}/package.json`]: {
    name: "example",
    exports: { "./imports.json": "./imports.json" },
    patchwork: { catalog: CATALOG },
  },
  [`/${encodeURIComponent(MODULE)}/imports.json`]: {
    debug: `/${encodeURIComponent(CATALOG)}/debug@4.4.3/src/browser.js`,
  },
  [`/${encodeURIComponent(QUIET)}/package.json`]: {
    name: "quiet",
    patchwork: { catalog: CATALOG },
  },
  [`/${encodeURIComponent(QUIET)}/imports.json`]: {
    ms: `/${encodeURIComponent(CATALOG)}/ms@2.1.3/index.js`,
  },
  [`/${encodeURIComponent(CATALOG)}/scopes.json`]: {
    [`/${encodeURIComponent(CATALOG)}/debug@4.4.3/`]: {
      ms: `/${encodeURIComponent(CATALOG)}/ms@2.1.3/index.js`,
    },
  },
};

test("the tray renders what it injected", async () => {
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
    url: "https://patchwork.test/",
  });
  const window = dom.window as unknown as Window & typeof globalThis;

  Object.assign(globalThis, {
    window,
    document: window.document,
    location: window.location,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    CustomEvent: window.CustomEvent,
    Event: window.Event,
  });

  (window as any).patchwork = {
    packages: {
      doneLoading: Promise.resolve(),
      handles: { user: { doc: () => ({ modules: [MODULE, QUIET] }) } },
      staticManifests: {},
    },
  };

  globalThis.fetch = ((input: string | URL) => {
    const { pathname } = new URL(String(input), "https://patchwork.test/");
    const body = files[pathname];
    return Promise.resolve(
      body === undefined
        ? new Response("", { status: 404 })
        : new Response(JSON.stringify(body), {
            headers: { "content-type": "application/json" },
          })
    );
  }) as typeof fetch;

  const { default: CatalogsTray } = await import("../src/patchwork/tray.ts");

  const element = window.document.createElement("div");
  window.document.body.append(element);
  const cleanup = CatalogsTray(element as unknown as HTMLElement);

  // one turn per fetch in the chain: package.json, scopes.json, imports.json
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));

  const text = element.textContent ?? "";
  assert.match(text, /example/, "the package is listed by name");
  assert.match(text, /quiet/, "and so is the one with no export");
  assert.match(text, /1 imports/);
  assert.match(text, /1 scopes/);
  const trigger = element.querySelector(".trigger");
  assert.ok(trigger?.querySelector("svg.weasel path"), "the trigger is a weasel");
  assert.equal(trigger?.textContent?.trim(), "", "and only a weasel");
  assert.match(trigger?.getAttribute("title") ?? "", /^1 catalog\(s\), \d+ package\(s\)$/);
  assert.ok(!element.querySelector("[data-error]"), "nothing failed");

  // "create new" opens a list of the repo 3 packages' datatypes: none here
  const createNew = element.querySelector(".create-new");
  assert.ok(createNew, "there's a create new row");
  const menu = element.querySelector(`#${createNew!.getAttribute("popovertarget")}`);
  assert.ok(menu?.hasAttribute("popover"), "which opens a popover of its own");
  assert.match(menu!.textContent ?? "", /no repo 3 package with a datatype/);

  const maps = [...window.document.head.querySelectorAll("script[type=importmap]")];
  assert.equal(maps.length, 3, "one for the catalog, one per package");
  for (const map of maps) {
    const parsed = JSON.parse(map.textContent!);
    assert.ok(!("imports" in parsed), "scopes only, never a global name");
  }

  cleanup();
  assert.equal(element.textContent, "");
});
