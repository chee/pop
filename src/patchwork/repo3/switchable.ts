/**
 * The node's socket to the sync server, which can be pointed at another one
 * while the node runs. A WebSocketNetworkAdapter can't start again once
 * stopped, so switching stops it and starts a fresh one on the host the
 * backend gave the first: the same trick alphaville's SwitchableNetwork uses
 * to go back online.
 */

import type {
  NetworkAdapter,
  NetworkAdapterHost,
} from "@automerge/automerge-repo-subduction";
import {
  type WebSocketConnectionStatus,
  WebSocketNetworkAdapter,
} from "@automerge/automerge-repo-subduction-network-websocket";

export class SwitchableNetwork implements NetworkAdapter {
  #url: string;
  #inner: WebSocketNetworkAdapter;
  #unsubscribe: () => void = () => {};
  #host: NetworkAdapterHost | undefined;
  #status: WebSocketConnectionStatus = "idle";
  readonly #listeners = new Set<(status: WebSocketConnectionStatus) => void>();
  readonly #make: (url: string) => WebSocketNetworkAdapter;

  constructor(
    url: string,
    make: (url: string) => WebSocketNetworkAdapter = (url) => new WebSocketNetworkAdapter(url),
  ) {
    this.#url = url;
    this.#make = make;
    this.#inner = this.#adapter();
  }

  get url(): string {
    return this.#url;
  }

  get status(): WebSocketConnectionStatus {
    return this.#status;
  }

  /** Called with the status now, then on every change, across switches. */
  subscribe(listener: (status: WebSocketConnectionStatus) => void): () => void {
    this.#listeners.add(listener);
    listener(this.#status);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  start(host: NetworkAdapterHost): void {
    this.#host = host;
    this.#inner.start(host);
  }

  stop(): Promise<void> {
    this.#unsubscribe();
    return this.#inner.stop();
  }

  /** Drop the current server and dial `url` instead. */
  async switchTo(url: string): Promise<void> {
    if (url === this.#url) return;
    this.#url = url;
    const old = this.#inner;
    this.#unsubscribe();
    this.#inner = this.#adapter();
    await old.stop().catch((error) => {
      console.error("pop: repo 3 couldn't close the old sync server socket", error);
    });
    // another switch came in while the old one closed: that one dials
    if (url !== this.#url || !this.#host) return;
    this.#inner.start(this.#host);
  }

  #adapter(): WebSocketNetworkAdapter {
    const adapter = this.#make(this.#url);
    this.#unsubscribe = adapter.subscribe((status) => this.#set(status));
    return adapter;
  }

  #set(status: WebSocketConnectionStatus): void {
    if (status === this.#status) return;
    this.#status = status;
    for (const listener of this.#listeners) listener(status);
  }
}
