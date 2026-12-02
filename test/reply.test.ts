import { afterEach, describe, expect, it, vi } from "vitest";
import type { BliprConfig } from "../src/publish.js";
import { waitForReply } from "../src/subscribe.js";
import { authOf, calls, installFetch, jsonRes, sseRes } from "./helpers.js";

const cfg: BliprConfig = { bliprUrl: "https://blipr.dev" };
const tokenCfg: BliprConfig = { bliprUrl: "https://blipr.dev", token: "blipr_pk_x" };
const open = { event: "open", replies: true };

/** The topic stream carries `frames`; the reply endpoint returns `stored`. */
function route(frames: unknown[], stored: unknown): void {
  installFetch(async (url, init) =>
    url.includes("/sse") ? sseRes([open, ...frames], init.signal) : jsonRes(stored)
  );
}

describe("waitForReply", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns an answer that was stored before the stream opened", async () => {
    route([], { status: "answered", value: "yes", replied_at: 1700000000 });
    const outcome = await waitForReply("ops", "abc123def456", { timeoutSeconds: 5 }, tokenCfg);
    expect(outcome).toEqual({ status: "answered", value: "yes", repliedAt: 1700000000 });
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/ops/sse?replies=1");
    expect(calls()[1][0]).toBe("https://blipr.dev/blip/ops/abc123def456/reply?wait=0");
    expect(authOf(0)).toBe("Bearer blipr_pk_x");
    expect(authOf(1)).toBe("Bearer blipr_pk_x");
  });

  it("returns the answer that arrives on the stream, skipping other questions", async () => {
    const mine = { event: "reply", message_id: "id1", value: "Aurora", replied_at: 1700000005 };
    route([{ ...mine, message_id: "id2", value: "no" }, mine], { status: "pending" });
    const outcome = await waitForReply("ops", "id1", { timeoutSeconds: 5 }, cfg);
    expect(outcome).toEqual({ status: "answered", value: "Aurora", repliedAt: 1700000005 });
  });

  it("gives up with timeout when no answer arrives in time", async () => {
    route([], { status: "pending" });
    expect(await waitForReply("ops", "id1", { timeoutSeconds: 1 }, cfg)).toEqual({ status: "timeout" });
  });

  it("stops when the caller's signal aborts", async () => {
    route([], { status: "pending" });
    const caller = new AbortController();
    const wait = waitForReply("ops", "id1", { signal: caller.signal }, cfg);
    setTimeout(() => {
      caller.abort();
    }, 50);
    expect(await wait).toEqual({ status: "timeout" });
  });

  it("throws when the server refuses the wait", async () => {
    installFetch(async () => jsonRes({ error: "Message not found" }, 404));
    await expect(waitForReply("ops", "nope", { timeoutSeconds: 5 }, cfg)).rejects.toThrow(/404/);
  });

  it("waits on a protected topic's own stream and reply address", async () => {
    route([], { status: "answered", value: "yes", replied_at: 1700000000 });
    await waitForReply("@alice/builds", "abc123def456", { timeoutSeconds: 5 }, tokenCfg);
    expect(calls()[0][0]).toMatch(/alice\/builds\/sse\?replies=1$/);
    expect(calls()[1][0]).toMatch(/alice\/builds\/abc123def456\/reply\?wait=0$/);
  });
});
