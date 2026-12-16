/**
 * The pop system tray.
 *
 * A `patchwork:component` is mounted as `(element, repo) => cleanup`, with no
 * document of its own. This one runs the catalog injection for the session and
 * shows what it did: which catalogs are installed, which packages resolve
 * through them, and what failed.
 *
 * Solid through `solid-js/html` rather than JSX, because pop builds with
 * esbuild and solid's JSX needs its babel transform. The tagged template is the
 * same fine-grained reactivity with no compile step.
 */

import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import html from "solid-js/html";
import {
  type CatalogState,
  type PackageState,
  type Repo3State,
  state,
  subscribe,
  sync,
  watch,
} from "./catalogs.ts";

const CSS = `
@layer package {
  :root, :host, [theme] {
    --pop-fill: var(--studio-chrome-fill, var(--studio-fill, white));
    --pop-line: var(--studio-chrome-line, var(--studio-line, black));
    --pop-border: var(--studio-chrome-fill-offset-20, var(--studio-fill-offset-20, #d4d4d4));
    --pop-hover: var(--studio-chrome-fill-offset-10, var(--studio-fill-offset-10, #f2f2f2));
    --pop-accent: var(--studio-primary-fill, var(--studio-primary, #35f7ca));
    --pop-accent-line: var(--studio-primary-line, var(--studio-line, black));
    --pop-danger: var(--studio-danger-fill, var(--studio-danger, #e5484d));
    --pop-family: var(--studio-family-sans, system-ui, sans-serif);
    --pop-family-code: var(--studio-family-code, ui-monospace, monospace);
  }
}

.pop-catalogs {
  display: inline-flex;
  align-items: center;
  anchor-name: --pop-catalogs;
}
.pop-catalogs button {
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.pop-catalogs .trigger {
  display: inline-flex;
  align-items: center;
  gap: var(--studio-space-2xs, 0.25rem);
  height: 1.75rem;
  padding: 0 var(--studio-space-xs, 0.375rem);
  border: 1px solid var(--pop-border);
  border-radius: var(--studio-radius-sm, 4px);
  background: var(--pop-fill);
  color: var(--pop-line);
  font: 500 0.75rem/1 var(--pop-family);
}
.pop-catalogs .trigger:hover { background: var(--pop-hover); }
.pop-catalogs .trigger[data-error] { border-color: var(--pop-danger); }
.pop-catalogs .glyph { font-size: 0.85rem; }
.pop-catalogs .count {
  min-width: 1rem;
  padding: 0 0.2rem;
  border-radius: var(--studio-radius-round, 9999px);
  background: var(--pop-accent);
  color: var(--pop-accent-line);
  font: 600 0.68rem/1.15 var(--pop-family);
  text-align: center;
}

.pop-catalogs-popover {
  position: fixed;
  position-anchor: --pop-catalogs;
  position-area: block-start span-inline-end;
  margin: 0 0 var(--studio-space-2xs, 0.25rem) 0;
  width: 20rem;
  max-height: min(22rem, 60vh);
  overflow-y: auto;
  padding: var(--studio-space-2xs, 0.25rem);
  border: 1px solid var(--pop-border);
  border-radius: var(--studio-radius-sm, 4px);
  background: var(--pop-fill);
  color: var(--pop-line);
  box-shadow: 0 0.5rem 1rem color-mix(in oklch, var(--pop-line), transparent 88%);
  font-family: var(--pop-family);
}
.pop-catalogs-popover .header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: var(--studio-space-2xs, 0.25rem) var(--studio-space-xs, 0.375rem);
}
.pop-catalogs-popover .title {
  font: 600 0.72rem/1 var(--pop-family);
  letter-spacing: 0.02em;
  opacity: 0.7;
}
.pop-catalogs-popover .rescan {
  font: 500 0.68rem/1 var(--pop-family);
  opacity: 0.7;
  text-decoration: underline;
}
.pop-catalogs-popover .group { margin-bottom: var(--studio-space-2xs, 0.25rem); }
.pop-catalogs-popover .catalog {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--studio-space-sm, 0.5rem);
  width: 100%;
  padding: var(--studio-space-2xs, 0.25rem) var(--studio-space-xs, 0.375rem);
  border-radius: var(--studio-radius-xs, 2px);
  font: 500 0.78rem/1.2 var(--pop-family-code);
  text-align: left;
}
.pop-catalogs-popover .catalog:hover { background: var(--pop-hover); }
.pop-catalogs-popover .package {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--studio-space-sm, 0.5rem);
  padding: 0.1rem var(--studio-space-xs, 0.375rem) 0.1rem var(--studio-space-md, 1rem);
  font: 400 0.72rem/1.4 var(--pop-family);
}
.pop-catalogs-popover .name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pop-catalogs-popover .note {
  flex: none;
  opacity: 0.6;
  font-size: 0.68rem;
}
.pop-catalogs-popover .note[data-error] { color: var(--pop-danger); opacity: 1; }
.pop-catalogs-popover .empty {
  padding: var(--studio-space-xs, 0.375rem);
  opacity: 0.6;
  font-size: 0.72rem;
  text-align: center;
}
.pop-catalogs-popover .tag {
  margin-left: 0.3rem;
  padding: 0 0.25rem;
  border: 1px solid var(--pop-border);
  border-radius: var(--studio-radius-xs, 2px);
  font: 500 0.6rem/1.3 var(--pop-family-code);
  opacity: 0.8;
}
.pop-catalogs-popover .repo3 {
  padding: var(--studio-space-2xs, 0.25rem) var(--studio-space-xs, 0.375rem);
  border-bottom: 1px solid var(--pop-border);
  font-size: 0.68rem;
  opacity: 0.8;
}
.pop-catalogs-popover .repo3[data-error] { color: var(--pop-danger); opacity: 1; }
.pop-catalogs-popover .footer {
  padding: var(--studio-space-2xs, 0.25rem) var(--studio-space-xs, 0.375rem);
  border-top: 1px solid var(--pop-border);
  opacity: 0.6;
  font-size: 0.66rem;
}
`;

let instances = 0;

const short = (url: string) => url.replace(/^automerge:/, "").slice(0, 10);

function catalogNote(catalog: CatalogState): string {
  if (catalog.error) return catalog.error;
  if (catalog.scopes === undefined) return "…";
  return `${catalog.scopes} scopes`;
}

export function repo3Note(node: Repo3State): string {
  if (node.status === "failed") return `repo 3 failed: ${node.error}`;
  if (node.status === "starting") return "repo 3 starting…";
  const who = node.identity === "you" ? "as you" : "as the tray";
  const lines = [`repo 3 ${who}, ${node.network ?? "offline"}`, ...node.warnings];
  return lines.join(" · ");
}

function packageNote(pkg: PackageState): string {
  if (pkg.error) return pkg.error;
  if (pkg.imports === undefined) return "…";
  if (!pkg.imports) return "no imports";
  return `${pkg.imports} imports`;
}

export default function CatalogsTray(element: HTMLElement): () => void {
  const style = document.createElement("style");
  style.textContent = CSS;
  element.append(style);

  const popoverId = `pop-catalogs-${++instances}`;

  const dispose = render(() => {
    const [snapshot, setSnapshot] = createSignal(state(), { equals: false });
    const off = subscribe(() => setSnapshot(state()));
    const stop = watch();
    onCleanup(() => {
      off();
      stop();
    });

    const groups = createMemo(() =>
      snapshot().catalogs.map((catalog) => ({
        catalog,
        packages: snapshot().packages.filter((pkg) => pkg.catalog === catalog.url),
      }))
    );
    const loose = createMemo(() =>
      snapshot().packages.filter((pkg) => !pkg.catalog)
    );
    const failed = createMemo(
      () =>
        snapshot().packages.filter((pkg) => pkg.error).length +
        snapshot().catalogs.filter((catalog) => catalog.error).length
    );

    const open = (url: string) =>
      element.dispatchEvent(
        new CustomEvent("patchwork:open-document", {
          detail: { url },
          bubbles: true,
          composed: true,
        })
      );

    const packageRow = (pkg: PackageState) => html`
      <div class="package">
        <span class="name" title=${pkg.url}>
          ${pkg.name ?? short(pkg.url)}
          ${pkg.repo3 ? html`<span class="tag">repo 3</span>` : ""}
        </span>
        <span class="note" data-error=${pkg.error ? "" : undefined}>
          ${packageNote(pkg)}
        </span>
      </div>
    `;

    return html`
      <div class="pop-catalogs">
        <button
          class="trigger"
          popovertarget=${popoverId}
          data-error=${() => (failed() ? "" : undefined)}
          title=${() =>
            `${groups().length} catalog(s), ${snapshot().packages.length} package(s)`}
        >
          <span class="glyph">▤</span>
          <span class="count">${() => groups().length}</span>
        </button>

        <div class="pop-catalogs-popover" id=${popoverId} popover>
          <div class="header">
            <span class="title">catalogs</span>
            <button class="rescan" onClick=${() => void sync()}>rescan</button>
          </div>

          <${Show} when=${() => snapshot().repo3}>
            <div
              class="repo3"
              data-error=${() =>
                snapshot().repo3?.status === "failed" ? "" : undefined}
            >
              ${() => repo3Note(snapshot().repo3!)}
            </div>
          <//>

          <${For} each=${() => groups()}>
            ${(group: { catalog: CatalogState; packages: PackageState[] }) => html`
              <div class="group">
                <button
                  class="catalog"
                  title=${group.catalog.url}
                  onClick=${() => open(group.catalog.url)}
                >
                  <span class="name">${short(group.catalog.url)}</span>
                  <span
                    class="note"
                    data-error=${group.catalog.error ? "" : undefined}
                  >
                    ${catalogNote(group.catalog)}
                  </span>
                </button>
                <${For} each=${group.packages}>${packageRow}<//>
              </div>
            `}
          <//>

          <${Show} when=${() => loose().length}>
            <div class="group">
              <div class="catalog"><span class="name">no catalog</span></div>
              <${For} each=${() => loose()}>${packageRow}<//>
            </div>
          <//>

          <${Show} when=${() => !snapshot().packages.length}>
            <div class="empty">nothing installed yet</div>
          <//>

          <div class="footer">
            an import map only reaches modules loaded after it, so a package
            already imported keeps the resolution it started with
          </div>
        </div>
      </div>
    `;
  }, element);

  return () => {
    dispose();
    style.remove();
  };
}
