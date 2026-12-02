import { BliprClient, BliprError, type NotifyMessage } from "@blipr/js";
import type { BliprConfig, ReplyOutcome } from "./publish.js";

export interface WaitOpts {
  /** Where to start: "all", "c<cursor>", a Unix time in seconds or a duration like "10m". */
  since?: string;
  /** Stop waiting after this many seconds; no limit when unset. */
  timeoutSeconds?: number;
  /** Aborts the wait, e.g. when the MCP client cancels the call. */
  signal?: AbortSignal;
}

export type WaitOutcome = { status: "message"; message: NotifyMessage } | { status: "timeout" };

/** A refusal the server will repeat on every reconnect (bad topic, no access). */
function isRefusal(err: unknown): err is BliprError {
  const status = err instanceof BliprError ? err.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
}

/** An abort signal that fires on the caller's signal or after `timeoutSeconds`. */
function deadline(opts: { timeoutSeconds?: number; signal?: AbortSignal }): { stop: AbortController; clear: () => void } {
  const stop = new AbortController();
  const cancel = () => {
    stop.abort();
  };
  opts.signal?.addEventListener("abort", cancel, { once: true });
  const timer = opts.timeoutSeconds ? setTimeout(cancel, opts.timeoutSeconds * 1000) : undefined;
  return {
    stop,
    clear: () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", cancel);
    },
  };
}

/** Wait on the topic's event stream and return the next message. */
export async function waitForMessage(topic: string, opts: WaitOpts, cfg: BliprConfig): Promise<WaitOutcome> {
  const client = new BliprClient({ server: cfg.bliprUrl, token: cfg.token });
  const { stop, clear } = deadline(opts);
  let refused: BliprError | undefined;
  try {
    const stream = client.messages(topic, {
      since: opts.since,
      signal: stop.signal,
      onError: (err) => {
        if (!isRefusal(err)) return;
        refused = err;
        stop.abort();
      },
    });
    for await (const message of stream) return { status: "message", message };
  } finally {
    clear();
  }
  if (refused) throw refused;
  return { status: "timeout" };
}

export interface ReplyWaitOpts {
  /** Stop waiting after this many seconds; no limit when unset. */
  timeoutSeconds?: number;
  /** Aborts the wait, e.g. when the MCP client cancels the call. */
  signal?: AbortSignal;
}

/** Wait on the topic's event stream for the answer to a question. */
export async function waitForReply(
  topic: string,
  messageId: string,
  opts: ReplyWaitOpts,
  cfg: BliprConfig
): Promise<ReplyOutcome> {
  const client = new BliprClient({ server: cfg.bliprUrl, token: cfg.token });
  const { stop, clear } = deadline(opts);
  try {
    const reply = await client.waitForReply(topic, messageId, { signal: stop.signal });
    return reply ? { status: "answered", value: reply.value, repliedAt: reply.replied_at } : { status: "timeout" };
  } finally {
    clear();
  }
}
