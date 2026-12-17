/**
 * The tab's side of the service worker's handoffs for long-id (automerge-repo
 * 3) documents: hearing the requests and replying. What a reply says is
 * handoff.ts's business, which needs automerge-repo 3; this doesn't, so it can
 * be listening, and accept a request within the service worker's 250ms, before
 * any of that has loaded.
 */

import { isLongAutomergeUrl } from "./ids.ts";

export const HANDOFF_CHANNEL = "@patchwork/handoff";

export type HandoffRequest = {
  /** the encoded `https://…/automerge%3Aabc/…` url the service worker holds */
  url: string;
  /** the decoded special url, e.g. `automerge:abc#heads/some/path` */
  handoffURL: string;
};

export type HandoffRequestMessage = {
  id: string;
  type: "request" | "resolve";
  request: HandoffRequest;
};

export type HandoffResponse = {
  body?: string | Uint8Array<ArrayBuffer>;
  status?: number;
  headers?: Record<string, string>;
};

export type HandoffReply =
  | { id: string; type: "response"; response: HandoffResponse }
  | { id: string; type: "abort"; reason: string };

export type Answerer = {
  /** Whether this is a request for a long-id document, which is ours. */
  answers(message: unknown): message is HandoffRequestMessage;
  answer(message: HandoffRequestMessage): Promise<HandoffReply>;
};

export function isLongRequest(message: unknown): message is HandoffRequestMessage {
  const m = message as Partial<HandoffRequestMessage> | undefined;
  return (
    (m?.type === "request" || m?.type === "resolve") &&
    typeof m.id === "string" &&
    isLongAutomergeUrl(m.request?.handoffURL)
  );
}

const transfer = (reply: HandoffReply): Transferable[] =>
  reply.type === "response" && reply.response.body instanceof Uint8Array
    ? [reply.response.body.buffer]
    : [];

type Listener = (event: MessageEvent) => void;
type MessageTarget = {
  addEventListener(type: "message", listener: Listener): void;
  removeEventListener(type: "message", listener: Listener): void;
};

/**
 * Answer the service worker's requests for long-id documents, both those it
 * posts to this tab and those it broadcasts. Returns a function that stops.
 *
 * A request posted to this tab is heard by the bootloader's tab resolver too,
 * which would answer it with automerge-repo 2 and fail. It replies from a Web
 * Lock callback, so after this listener has run: this takes the port's
 * `postMessage` for itself, and the tab resolver's replies go nowhere.
 */
export function serveHandoffs(
  answerer: Answerer,
  targets: {
    channel?: BroadcastChannel;
    serviceWorker?: MessageTarget;
    locks?: LockManager;
    /** Every message heard, every decision, every reply. */
    log?: (...args: unknown[]) => void;
  } = {},
): () => void {
  const channel = targets.channel ?? new BroadcastChannel(HANDOFF_CHANNEL);
  const serviceWorker = targets.serviceWorker ??
    (globalThis.navigator?.serviceWorker as MessageTarget | undefined);
  const locks = targets.locks ?? globalThis.navigator?.locks;
  const log = targets.log ?? ((...args: unknown[]) => console.log(...args));

  const describe = (reply: HandoffReply) =>
    reply.type === "abort"
      ? `abort: ${reply.reason}`
      : `${reply.response.status ?? 200}${
        reply.response.headers?.location ? ` → ${reply.response.headers.location}` : ""
      }`;

  /** Answer, logging how it went and how long it took. */
  const answer = async (via: string, message: HandoffRequestMessage) => {
    const started = performance.now();
    log(`pop: handoff ${message.id} (${via}) resolving ${message.request.handoffURL}`);
    const reply = await answerer.answer(message);
    const ms = Math.round(performance.now() - started);
    log(`pop: handoff ${message.id} (${via}) ${describe(reply)} in ${ms}ms`, reply);
    return reply;
  };

  const heard = (via: string, data: unknown) => {
    const m = data as Partial<HandoffRequestMessage> | undefined;
    if (m?.type !== "request" && m?.type !== "resolve") return;
    const ours = answerer.answers(data);
    log(
      `pop: handoff ${m.id} (${via}) heard ${m.type} for ${m.request?.handoffURL}: ` +
        (ours ? "long id, answering with repo 3" : "not a long id, leaving it to the page"),
    );
  };

  const onBroadcast: Listener = (event) => {
    heard("broadcast", event.data);
    if (event.data?.type !== "request" || !answerer.answers(event.data)) return;
    void answer("broadcast", event.data).then((reply) => {
      channel.postMessage(reply);
      log(`pop: handoff ${reply.id} (broadcast) reply posted`);
    });
  };

  const onResolve: Listener = (event) => {
    const message = event.data;
    heard("tab", message);
    if (message?.type !== "resolve" || !answerer.answers(message)) return;
    const port = event.ports[0];
    if (!port) {
      log(`pop: handoff ${message.id} (tab) came with no port to reply on, ignoring`);
      return;
    }
    const post = port.postMessage.bind(port);
    port.postMessage = () => {};
    log(`pop: handoff ${message.id} (tab) took the reply port from the page's resolver`);
    const reply = () =>
      answer("tab", message).then((reply) => {
        post(reply, transfer(reply));
        log(`pop: handoff ${message.id} (tab) reply posted`);
      });
    if (!locks) {
      post({ type: "accepted" });
      log(`pop: handoff ${message.id} (tab) accepted, no locks`);
      void reply();
      return;
    }
    // held until the reply is posted, so the service worker can tell a tab
    // that's still working from one that's gone
    const lock = `@patchwork/resolve/${message.id}/${crypto.randomUUID()}`;
    void locks.request(lock, () => {
      post({ type: "accepted", lock });
      log(`pop: handoff ${message.id} (tab) accepted, holding ${lock}`);
      return reply();
    });
  };

  channel.addEventListener("message", onBroadcast);
  serviceWorker?.addEventListener("message", onResolve);
  log(
    `pop: listening for long-id handoffs on ${HANDOFF_CHANNEL}` +
      (serviceWorker ? " and from the service worker" : " (no service worker here)"),
  );
  // What the page's automerge worker says when it boots: the service worker
  // re-broadcasts every handoff still waiting, so a long-id request made
  // before this was listening gets answered rather than timing out. The
  // page's worker hears its own requests again too, as after its own restart.
  channel.postMessage({ type: "online" });
  log(`pop: posted online on ${HANDOFF_CHANNEL}, so the service worker re-sends any handoffs in flight`);
  return () => {
    channel.removeEventListener("message", onBroadcast);
    serviceWorker?.removeEventListener("message", onResolve);
    if (!targets.channel) channel.close();
    log("pop: stopped listening for long-id handoffs");
  };
}
