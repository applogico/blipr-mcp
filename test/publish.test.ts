import { afterEach, describe, expect, it, vi } from "vitest";
import {
  publish,
  publishExpectingReply,
  checkReply,
  validateChoiceOptions,
  type BliprConfig,
} from "../src/publish.js";
import { authOf, bodyOf, calls, installFetch as mockFetch, jsonRes } from "./helpers.js";

const cfg: BliprConfig = { bliprUrl: "https://blipr.dev", defaultTopic: "default-topic" };

const ok = async () => new Response(null, { status: 200 });

describe("publish", () => {
  afterEach(() => vi.restoreAllMocks());

  it("POSTs a JSON body to /blip/{topic}", async () => {
    mockFetch(ok);
    const topic = await publish({ message: "hi", topic: "alerts" }, cfg);
    expect(topic).toBe("alerts");
    const [url, init] = calls()[0];
    expect(url).toBe("https://blipr.dev/blip/alerts");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    // topic is in the URL, not the body
    expect(bodyOf()).toEqual({ message: "hi" });
  });

  it("falls back to the default topic when none is given", async () => {
    mockFetch(ok);
    const topic = await publish({ message: "hi" }, cfg);
    expect(topic).toBe("default-topic");
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/default-topic");
  });

  it("throws a clear error when there is no topic and no default", async () => {
    mockFetch(ok);
    await expect(publish({ message: "hi" }, { bliprUrl: "https://blipr.dev" })).rejects.toThrow(
      /No topic/
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("maps title/priority/tags/click into the JSON body", async () => {
    mockFetch(ok);
    await publish(
      { message: "m", topic: "t", title: "T", priority: 5, tags: ["a", "b"], click: "https://x.com" },
      cfg
    );
    expect(bodyOf()).toEqual({
      message: "m",
      title: "T",
      priority: 5,
      tags: ["a", "b"],
      click: "https://x.com",
    });
  });

  it("preserves unicode (emoji) in the title — the whole point of JSON publish", async () => {
    mockFetch(ok);
    await publish({ message: "done", topic: "t", title: "Deploy ✅" }, cfg);
    expect(bodyOf().title).toBe("Deploy ✅");
  });

  it("sets X-Markdown: true when markdown is true", async () => {
    mockFetch(ok);
    await publish({ message: "**m**", topic: "t", markdown: true }, cfg);
    expect(calls()[0][1].headers["X-Markdown"]).toBe("true");
    expect(bodyOf()).toEqual({ message: "**m**" });
  });

  it("sends no X-Markdown header when markdown is omitted", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "t" }, cfg);
    expect(calls()[0][1].headers).not.toHaveProperty("X-Markdown");
  });

  it("omits optional fields when not provided", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "t" }, cfg);
    expect(bodyOf()).toEqual({ message: "m" });
  });

  it("url-encodes the topic in the path", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "a/b c" }, cfg);
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/a%2Fb%20c");
  });

  it("strips a trailing slash from the base URL", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "t" }, { bliprUrl: "https://blipr.dev/" });
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/t");
  });

  it("throws on a non-2xx response", async () => {
    mockFetch(async () => new Response("bad", { status: 500, statusText: "Internal Server Error" }));
    await expect(publish({ message: "m", topic: "t" }, cfg)).rejects.toThrow(/500/);
  });

  it("wraps network failures with a friendly message", async () => {
    mockFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(publish({ message: "m", topic: "t" }, cfg)).rejects.toThrow(/Could not reach Blipr/);
  });
});

describe("publishExpectingReply", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends the reply field and returns the parsed id + expected_reply", async () => {
    mockFetch(async () => jsonRes({ id: "abc123def456", expected_reply: "binary", topic: "ops" }));
    const result = await publishExpectingReply(
      { message: "delete prod?", topic: "ops", reply: "binary" },
      cfg
    );
    expect(bodyOf()).toMatchObject({ message: "delete prod?", reply: "binary" });
    expect(result).toEqual({ topic: "ops", id: "abc123def456", expectedReply: "binary" });
  });

  it("sends choice options in the JSON body", async () => {
    mockFetch(async () => jsonRes({ id: "abc123def456", expected_reply: "choice", topic: "ops" }));
    await publishExpectingReply(
      { message: "which?", topic: "ops", reply: "choice", options: ["A", "B"] },
      cfg
    );
    expect(bodyOf()).toEqual({ message: "which?", reply: "choice", options: ["A", "B"] });
  });

  it("throws when the publish response has no id", async () => {
    mockFetch(async () => jsonRes({ topic: "ops" }));
    await expect(
      publishExpectingReply({ message: "m", topic: "ops", reply: "ack" }, cfg)
    ).rejects.toThrow(/did not include a message id/);
  });
});

describe("checkReply (single-shot resume)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns an already-attached answer immediately, one wait=0 GET, no looping", async () => {
    mockFetch(async () => jsonRes({ status: "answered", value: "no", replied_at: 1700000123 }));
    const outcome = await checkReply("ops", "id1", 0, cfg);
    expect(outcome).toEqual({ status: "answered", value: "no", repliedAt: 1700000123 });
    expect(calls().length).toBe(1);
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/ops/id1/reply?wait=0");
  });

  it("returns timeout (nothing yet) without looping", async () => {
    mockFetch(async () => jsonRes({ status: "pending" }));
    const outcome = await checkReply("ops", "id1", 0, cfg);
    expect(outcome).toEqual({ status: "timeout" });
    expect(calls().length).toBe(1);
  });

  it("throws (fail-closed) on a non-2xx check", async () => {
    mockFetch(async () => new Response("gone", { status: 404, statusText: "Not Found" }));
    await expect(checkReply("ops", "id1", 0, cfg)).rejects.toThrow(/reply poll returned 404/);
  });
});

const TOKEN = "blipr_pk_secret123";
const tokenCfg: BliprConfig = { ...cfg, token: TOKEN };

describe("bearer token", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends no Authorization header when no token is configured", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "t" }, cfg);
    expect(authOf()).toBeUndefined();
  });

  it("sends Authorization: Bearer on publish when a token is configured", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "t" }, tokenCfg);
    expect(authOf()).toBe(`Bearer ${TOKEN}`);
    expect(calls()[0][1].headers["Content-Type"]).toBe("application/json");
  });

  it("sends Authorization on a publish that expects a reply", async () => {
    mockFetch(async () => jsonRes({ id: "abc123def456", expected_reply: "binary" }));
    await publishExpectingReply({ message: "m", topic: "t", reply: "binary" }, tokenCfg);
    expect(authOf()).toBe(`Bearer ${TOKEN}`);
  });

  it("sends Authorization on a single-shot reply check, and none without a token", async () => {
    mockFetch(async () => jsonRes({ status: "pending" }));
    await checkReply("ops", "id1", 0, tokenCfg);
    expect(authOf()).toBe(`Bearer ${TOKEN}`);
    await checkReply("ops", "id1", 0, cfg);
    expect(authOf(1)).toBeUndefined();
  });

  it("never leaks the token into an HTTP error message", async () => {
    mockFetch(async () => new Response("denied", { status: 403, statusText: "Forbidden" }));
    const err = await publish({ message: "m", topic: "@alice/alerts" }, tokenCfg).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it("never leaks the token into a network error message", async () => {
    mockFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    const err = await publish({ message: "m", topic: "@alice/alerts" }, tokenCfg).catch(
      (e: unknown) => e
    );
    expect((err as Error).message).not.toContain(TOKEN);
  });
});

describe("namespaced @handle/topic URLs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the handle and topic as separate path segments on publish", async () => {
    mockFetch(ok);
    const topic = await publish({ message: "m", topic: "@alice/alerts" }, cfg);
    expect(topic).toBe("@alice/alerts");
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/%40alice/alerts");
  });

  it("keeps both segments on the reply URL", async () => {
    mockFetch(async () => jsonRes({ status: "answered", value: "yes" }));
    await checkReply("@alice/alerts", "abc123def456", 0, cfg);
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/%40alice/alerts/abc123def456/reply?wait=0");
  });

  it("encodes each segment without escaping the separator", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "@a b/c d" }, cfg);
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/%40a%20b/c%20d");
  });

  it("leaves a plain topic encoded as a single segment (unchanged behaviour)", async () => {
    mockFetch(ok);
    await publish({ message: "m", topic: "a/b" }, cfg);
    expect(calls()[0][0]).toBe("https://blipr.dev/blip/a%2Fb");
  });
});

describe("validateChoiceOptions", () => {
  it("trims and keeps 2 to 5 options in order", () => {
    expect(validateChoiceOptions([" A ", "B"])).toEqual(["A", "B"]);
    expect(validateChoiceOptions(["1", "2", "3", "4", "5"])).toHaveLength(5);
  });

  it("rejects fewer than 2 or more than 5 options", () => {
    expect(() => validateChoiceOptions(["A"])).toThrow(/2 to 5 choices \(got 1\)/);
    expect(() => validateChoiceOptions(["1", "2", "3", "4", "5", "6"])).toThrow(/got 6/);
  });

  it("rejects empty or blank options", () => {
    expect(() => validateChoiceOptions(["A", "  "])).toThrow(/empty/);
  });

  it("rejects duplicates, including ones that only differ by whitespace or case", () => {
    expect(() => validateChoiceOptions(["A", "B", " A"])).toThrow(/"A" appears more than once/);
    expect(() => validateChoiceOptions(["Yes", "No", "yes"])).toThrow(/"yes" appears more than once/);
  });
});
