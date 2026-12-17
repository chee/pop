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
  createDocument,
  type DatatypeChoice,
  type PackageState,
  state,
  subscribe,
  sync,
  watch,
} from "./catalogs.ts";
import { normalise, SERVERS, serverName, setSyncServer } from "./servers.ts";

const CSS = `
@layer package {
  :root, :host, [theme] {
    --pop-fill: var(--studio-chrome-fill, var(--studio-fill, white));
    --pop-line: var(--studio-chrome-line, var(--studio-line, black));
    --pop-border: var(--studio-chrome-fill-offset-20, var(--studio-fill-offset-20, #d4d4d4));
    --pop-hover: var(--studio-chrome-fill-offset-10, var(--studio-fill-offset-10, #f2f2f2));
    --pop-accent: var(--studio-primary-fill, var(--studio-primary, #35f7ca));
    --pop-danger: var(--studio-danger-fill, var(--studio-danger, #e5484d));
    --pop-family: var(--studio-family-sans, system-ui, sans-serif);
    --pop-family-code: var(--studio-family-code, ui-monospace, monospace);
    --pop-ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
}

.pop-catalogs {
  display: inline-flex;
  align-items: center;
  anchor-name: --pop-catalogs;
}
.pop-catalogs button,
.pop-menu button {
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.pop-catalogs .trigger {
  display: inline-grid;
  place-items: center;
  height: 1.75rem;
  padding: 0 var(--studio-space-2xs, 0.25rem);
  border-radius: var(--studio-radius-sm, 4px);
  color: var(--pop-line);
  transition: transform 160ms var(--pop-ease-out), background-color 120ms ease;
}
.pop-catalogs .trigger:active { transform: scale(0.94); }
.pop-catalogs .trigger[data-error] { color: var(--pop-danger); }
.pop-catalogs .weasel { display: block; width: 1.5rem; height: auto; }

/* menus: a quiet scale-and-fade from their trigger, out faster than in */
.pop-menu {
  position: fixed;
  box-sizing: border-box;
  max-height: min(28rem, 70vh);
  overflow-y: auto;
  padding: 0.375rem;
  border: 1px solid var(--pop-border);
  border-radius: var(--studio-radius-md, 8px);
  background: var(--pop-fill);
  color: var(--pop-line);
  box-shadow:
    0 0.75rem 2rem color-mix(in oklch, var(--pop-line), transparent 86%),
    0 0.125rem 0.375rem color-mix(in oklch, var(--pop-line), transparent 92%);
  font: 400 0.8125rem/1.35 var(--pop-family);
  opacity: 1;
  transform: none;
  transition:
    opacity 150ms var(--pop-ease-out),
    transform 150ms var(--pop-ease-out),
    overlay 150ms allow-discrete,
    display 150ms allow-discrete;
}
.pop-menu:not(:popover-open) {
  opacity: 0;
  transform: scale(0.97);
  transition-duration: 100ms;
}
@starting-style {
  .pop-menu:popover-open {
    opacity: 0;
    transform: scale(0.97);
  }
}
@media (prefers-reduced-motion: reduce) {
  .pop-menu,
  .pop-menu:not(:popover-open) { transform: none; }
}

.pop-main {
  position-anchor: --pop-catalogs;
  position-area: block-start span-inline-end;
  margin: 0 0 0.375rem 0;
  width: 15rem;
  transform-origin: bottom left;
}
.pop-sub {
  position-area: inline-end span-block-end;
  position-try-fallbacks: flip-inline;
  margin: 0 0 0 0.375rem;
  width: max-content;
  min-width: 14rem;
  max-width: 22rem;
  transform-origin: top left;
}

.pop-menu .row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  box-sizing: border-box;
  width: 100%;
  min-height: 2rem;
  padding: 0.375rem 0.625rem;
  border-radius: var(--studio-radius-sm, 5px);
  font-weight: 500;
  text-align: left;
  transition: transform 160ms var(--pop-ease-out), background-color 120ms ease;
}
@media (hover: hover) and (pointer: fine) {
  .pop-menu .row:hover:not(:disabled),
  .pop-catalogs .trigger:hover { background: var(--pop-hover); }
}
.pop-menu .row:active:not(:disabled) { transform: scale(0.98); }
.pop-menu .row:disabled { cursor: progress; opacity: 0.55; }
.pop-menu .row:focus-visible,
.pop-menu summary:focus-visible {
  outline: 2px solid var(--pop-accent);
  outline-offset: -2px;
}
.pop-menu .meta {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.75rem;
  font-weight: 400;
  opacity: 0.55;
}

.pop-menu .status {
  padding: 0.5rem 0.625rem;
  font-size: 0.75rem;
  opacity: 0.65;
  overflow-wrap: anywhere;
}
.pop-menu .status[data-error] { color: var(--pop-danger); opacity: 1; }

.pop-menu .group + .group { margin-top: 0.5rem; }
.pop-menu .catalog { font: 500 0.78rem/1.3 var(--pop-family-code); }
.pop-menu .package {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.3rem 0.625rem 0.3rem 1.5rem;
  font-size: 0.78rem;
}
.pop-menu .name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pop-menu .note { flex: none; font-size: 0.72rem; opacity: 0.55; }
.pop-menu .note[data-error] { color: var(--pop-danger); opacity: 1; }
.pop-menu .tag {
  margin-left: 0.375rem;
  padding: 0 0.3rem;
  border: 1px solid var(--pop-border);
  border-radius: var(--studio-radius-xs, 3px);
  font: 500 0.62rem/1.4 var(--pop-family-code);
  opacity: 0.8;
}

.pop-menu .group + .loose { margin-top: 0.5rem; }
.pop-menu .loose summary .meta { margin-left: auto; }
.pop-menu .loose summary {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 2rem;
  padding: 0.375rem 0.625rem;
  border-radius: var(--studio-radius-sm, 5px);
  list-style: none;
  cursor: pointer;
  font-weight: 500;
}
.pop-menu .loose summary::-webkit-details-marker { display: none; }
.pop-menu .loose summary::before {
  content: "›";
  display: inline-block;
  width: 0.5rem;
  opacity: 0.5;
  transition: transform 160ms var(--pop-ease-out);
}
.pop-menu .loose[open] summary::before { transform: rotate(90deg); }
@media (hover: hover) and (pointer: fine) {
  .pop-menu .loose summary:hover { background: var(--pop-hover); }
}

.pop-menu .foot {
  display: flex;
  justify-content: flex-end;
  margin-top: 0.375rem;
  padding-top: 0.375rem;
  border-top: 1px solid var(--pop-border);
}
.pop-menu .foot .row { width: auto; font-weight: 400; opacity: 0.7; }

/* sync server: a filter box over the known servers, or any url typed in */
.pop-server-popover { padding: 0; width: 18rem; max-width: 22rem; overflow: hidden; }
.pop-server-popover input {
  display: block;
  box-sizing: border-box;
  width: 100%;
  padding: 0.5rem 0.75rem;
  border: 0;
  border-bottom: 1px solid var(--pop-border);
  background: none;
  color: inherit;
  font: 400 0.8125rem/1.35 var(--pop-family);
  outline: none;
}
.pop-server-popover .options { padding: 0.375rem; }
.pop-server-popover .row[data-highlight] { background: var(--pop-hover); }
.pop-server-popover .row .name::before {
  content: "";
  display: inline-block;
  width: 1rem;
}
.pop-server-popover .row[data-current] .name::before { content: "✓"; }
.pop-server-popover .row .meta { font-family: var(--pop-family-code); }
`;

let instances = 0;

const short = (url: string) => url.replace(/^automerge:/, "").slice(0, 10);

function catalogNote(catalog: CatalogState): string {
  if (catalog.error) return catalog.error;
  if (catalog.scopes === undefined) return "…";
  return `${catalog.scopes} scopes`;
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

  const instance = ++instances;
  const popoverId = `pop-catalogs-${instance}`;
  const createId = `pop-create-${instance}`;
  const createAnchor = `--pop-create-${instance}`;
  const catalogsId = `pop-catalog-list-${instance}`;
  const catalogsAnchor = `--pop-catalog-list-${instance}`;
  const serverId = `pop-server-${instance}`;
  const serverAnchor = `--pop-server-${instance}`;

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

    const open = (url: string, type?: string) =>
      element.dispatchEvent(
        new CustomEvent("patchwork:open-document", {
          detail: type ? { url, type } : { url },
          bubbles: true,
          composed: true,
        })
      );

    // which datatype is being made, and how the last try went
    const [creating, setCreating] = createSignal<DatatypeChoice>();
    const [createStatus, setCreateStatus] = createSignal<{ error?: string; text: string }>();
    const create = async (choice: DatatypeChoice) => {
      if (creating()) return;
      setCreating(choice);
      setCreateStatus({ text: `creating a ${choice.name}…` });
      try {
        const created = await createDocument(choice.packageUrl, choice.id);
        setCreateStatus(undefined);
        for (const id of [createId, catalogsId, popoverId]) {
          (element.querySelector(`#${id}`) as HTMLElement | null)?.hidePopover?.();
        }
        open(created.url, created.type);
      } catch (error) {
        console.error(`pop: couldn't create a ${choice.id}`, error);
        setCreateStatus({ error: "", text: `couldn't create a ${choice.name}: ${error}` });
      } finally {
        setCreating(undefined);
      }
    };


    // the sync server picker: known servers that match what's typed, then
    // what's typed itself if it reads as a url none of them is
    type ServerOption = { url: string; name: string; custom?: boolean };
    const [query, setQuery] = createSignal("");
    const [highlight, setHighlight] = createSignal(0);
    const [serverError, setServerError] = createSignal<string>();
    const serverOptions = createMemo<ServerOption[]>(() => {
      const q = query().trim().toLowerCase();
      const known: ServerOption[] = SERVERS.filter(
        (server) => !q || server.name.includes(q) || server.url.toLowerCase().includes(q),
      ).map((server) => ({ ...server }));
      const typed = /[.:/]|^localhost/i.test(q) ? normalise(query()) : undefined;
      if (typed && !known.some((server) => server.url === typed)) {
        known.push({ url: typed, name: serverName(typed), custom: true });
      }
      return known;
    });
    const serverStatus = () => {
      const network = snapshot().repo3?.network;
      return network ? `${serverName(snapshot().server)} · ${network}` : serverName(snapshot().server);
    };
    let serverInput: HTMLInputElement | undefined;
    const pickServer = (text: string) => {
      try {
        setSyncServer(text);
        setServerError(undefined);
        (element.querySelector(`#${serverId}`) as HTMLElement | null)?.hidePopover?.();
      } catch (error) {
        setServerError(String(error instanceof Error ? error.message : error));
      }
    };
    const serverKey = (event: KeyboardEvent) => {
      const options = serverOptions();
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setHighlight((i) => Math.min(i + 1, options.length - 1));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setHighlight((i) => Math.max(i - 1, 0));
      } else if (event.key === "Enter") {
        event.preventDefault();
        const option = options[highlight()];
        if (option) pickServer(option.url);
        else if (query().trim()) pickServer(query());
      }
    };
    const serverToggle = (event: Event) => {
      if ((event as ToggleEvent).newState !== "open") return;
      setQuery("");
      setHighlight(0);
      setServerError(undefined);
      if (serverInput) serverInput.value = "";
      queueMicrotask(() => serverInput?.focus());
    };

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
          <svg class="weasel" viewBox="0 0 24 14" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 9.3 C3.5 9.6 2 9 1 7.6" stroke-width="1.8"/>
            <path d="M5.8 9.2 C8.5 5 13 5 16 8.2" stroke-width="4"/>
            <path d="M15.8 8 L18.4 5.4" stroke-width="3"/>
            <path d="M6.4 10.4 L6 12.8 M8.2 10.2 L8.4 12.8 M15.4 10 L15.2 12.8 M17 9.3 L17.4 12.8" stroke-width="1.4"/>
            <path d="M17.2 4.6 C18.6 3.2 21 3.6 22.8 5.4 C23.2 5.9 22.9 6.4 22.3 6.4 L19.6 6.9 C17.8 7.2 16.6 5.6 17.2 4.6 Z" fill="currentColor" stroke-width="0.6"/>
            <path d="M18.3 3.9 L18.4 2.6 L19.5 3.6" fill="currentColor" stroke-width="0.8"/>
            <circle cx="20.3" cy="4.9" r="0.45" fill="var(--pop-fill)" stroke="none"/>
          </svg>
        </button>

        <div class="pop-menu pop-main" id=${popoverId} popover>
          <button
            class="row create-new"
            popovertarget=${createId}
            style=${`anchor-name: ${createAnchor}`}
          >
            <span>create new</span><span class="meta" aria-hidden="true">→</span>
          </button>
          <button
            class="row open-catalogs"
            popovertarget=${catalogsId}
            style=${`anchor-name: ${catalogsAnchor}`}
          >
            <span>catalogs</span>
            <span class="meta">
              ${() => (failed() ? `${failed()} failed · ` : "")}${() => snapshot().packages.length} →
            </span>
          </button>

          <button
            class="row open-server"
            popovertarget=${serverId}
            style=${`anchor-name: ${serverAnchor}`}
            title=${() => snapshot().server}
          >
            <span>sync server</span>
            <span class="meta">${serverStatus} →</span>
          </button>

          <${Show} when=${() => snapshot().repo3?.status === "failed"}>
            <div class="status" data-error="">
              repo 3 didn't start: ${() => snapshot().repo3?.error}
            </div>
          <//>

          <div
            class="pop-menu pop-sub pop-create-popover"
            id=${createId}
            popover
            style=${`position-anchor: ${createAnchor}`}
          >
            <${For} each=${() => snapshot().datatypes}>
              ${(choice: DatatypeChoice) => html`
                <button
                  class="row datatype"
                  title=${`${choice.id} from ${choice.packageUrl}`}
                  disabled=${() => creating() !== undefined}
                  onClick=${() => void create(choice)}
                >
                  <span class="name">${choice.name}</span>
                  <span class="meta">${choice.packageName}</span>
                </button>
              `}
            <//>
            <${Show} when=${() => !snapshot().datatypes.length}>
              <div class="status">no repo 3 package with a datatype is installed</div>
            <//>
            <${Show} when=${() => createStatus()}>
              <div class="status" data-error=${() => createStatus()?.error}>
                ${() => createStatus()?.text}
              </div>
            <//>
          </div>

          <div
            class="pop-menu pop-sub pop-server-popover"
            id=${serverId}
            popover
            style=${`position-anchor: ${serverAnchor}`}
            on:toggle=${serverToggle}
          >
            <input
              ref=${(el: HTMLInputElement) => (serverInput = el)}
              placeholder="filter, or type a url…"
              spellcheck="false"
              autocomplete="off"
              aria-label="sync server"
              onInput=${(event: InputEvent) => {
                setQuery((event.currentTarget as HTMLInputElement).value);
                setHighlight(0);
                setServerError(undefined);
              }}
              onKeyDown=${serverKey}
            />
            <div class="options">
              <${For} each=${serverOptions}>
                ${(option: ServerOption, index: () => number) => html`
                  <button
                    class="row server"
                    title=${option.url}
                    data-current=${() => (option.url === snapshot().server ? "" : undefined)}
                    data-highlight=${() => (index() === highlight() ? "" : undefined)}
                    onPointerEnter=${() => setHighlight(index())}
                    onClick=${() => pickServer(option.url)}
                  >
                    <span class="name">${option.custom ? `connect to ${option.name}` : option.name}</span>
                    <span class="meta">${option.custom ? option.url : new URL(option.url).host}</span>
                  </button>
                `}
              <//>
              <${Show} when=${() => !serverOptions().length}>
                <div class="status">no server matches; type a url to use one</div>
              <//>
              <${Show} when=${serverError}>
                <div class="status" data-error="">${serverError}</div>
              <//>
            </div>
          </div>

          <div
            class="pop-menu pop-sub pop-catalog-list"
            id=${catalogsId}
            popover
            style=${`position-anchor: ${catalogsAnchor}`}
          >
            <${For} each=${() => groups()}>
              ${(group: { catalog: CatalogState; packages: PackageState[] }) => html`
                <div class="group">
                  <button
                    class="row catalog"
                    title=${group.catalog.url}
                    onClick=${() => open(group.catalog.url)}
                  >
                    <span class="name">${short(group.catalog.url)}</span>
                    <span class="note" data-error=${group.catalog.error ? "" : undefined}>
                      ${catalogNote(group.catalog)}
                    </span>
                  </button>
                  <${For} each=${group.packages}>${packageRow}<//>
                </div>
              `}
            <//>

            <${Show} when=${() => loose().length}>
              <details class="loose">
                <summary>
                  <span class="name">no catalog</span>
                  <span class="meta">${() => loose().length}</span>
                </summary>
                <${For} each=${() => loose()}>${packageRow}<//>
              </details>
            <//>

            <${Show} when=${() => !snapshot().packages.length}>
              <div class="status">nothing installed yet</div>
            <//>

            <div class="foot">
              <button class="row rescan" onClick=${() => void sync()}>rescan</button>
            </div>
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
