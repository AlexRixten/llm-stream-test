import { describe, expect, it, vi } from "vitest";
import type { RecordedResponse, Recording } from "./format.ts";
import { replayFetch } from "./replay.ts";

const STREAM = 'data: {"text":"Hel"}\n\ndata: {"text":"lo"}\n\n';

function response(overrides: Partial<RecordedResponse> = {}): RecordedResponse {
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ttfb: 10,
    chunks: [
      { t: 0, text: 'data: {"text":"Hel"}\n\n' },
      { t: 50, text: 'data: {"text":"lo"}\n\n' },
    ],
    end: { t: 60, reason: "complete" },
    ...overrides,
  };
}

describe("replayFetch", () => {
  it("serves the recorded status, headers and bytes", async () => {
    const res = await replayFetch(response())("https://api.example.com/chat", {
      method: "POST",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    await expect(res.text()).resolves.toBe(STREAM);
  });

  it("answers every request with a bare response", async () => {
    const fetch = replayFetch(response());

    await expect(fetch("/api/chat").then((r) => r.text())).resolves.toBe(STREAM);
    await expect(
      fetch("https://other.example.com/other", { method: "POST" }).then((r) => r.status),
    ).resolves.toBe(200);
  });

  it("matches a recording by method and path, ignoring origin and query", async () => {
    const recording: Recording = {
      version: 1,
      meta: { name: "x", recordedAt: "", recorder: "node", runtime: "" },
      exchanges: [
        {
          request: {
            method: "POST",
            url: "http://localhost:3000/api/chat?key=[REDACTED]",
            headers: {},
          },
          response: response(),
        },
      ],
    };
    const fetch = replayFetch(recording);

    await expect(fetch("/api/chat?lang=ru", { method: "post" }).then((r) => r.text()))
      .resolves.toBe(STREAM);
    await expect(fetch("/api/chat", { method: "GET" })).rejects.toThrow("no recording for GET");
    await expect(fetch("/api/other", { method: "POST" })).rejects.toThrow("no recording for POST");
  });

  it("picks the right exchange of a multi-exchange recording", async () => {
    const recording: Recording = {
      version: 1,
      meta: { name: "x", recordedAt: "", recorder: "node", runtime: "" },
      exchanges: [
        {
          request: { method: "POST", url: "http://x/api/chat", headers: {} },
          response: response({ chunks: [{ t: 0, text: "chat" }] }),
        },
        {
          request: { method: "GET", url: "http://x/api/history", headers: {} },
          response: response({ chunks: [{ t: 0, text: "history" }] }),
        },
      ],
    };

    await expect(replayFetch(recording)("/api/history").then((r) => r.text()))
      .resolves.toBe("history");
  });

  it("keeps the recorded chunk timing", async () => {
    const res = await replayFetch(response(), { timing: "recorded" })("/chat", { method: "POST" });
    const reader = res.body!.getReader();
    const at: number[] = [];
    while (true) {
      const { done } = await reader.read();
      if (done) break;
      at.push(performance.now());
    }

    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(30);
  });

  it("replays a recorded network error at the end of the stream", async () => {
    const broken = response({
      end: { t: 60, reason: "network-error", error: "socket hang up" },
    });
    const res = await replayFetch(broken)("/chat", { method: "POST" });

    await expect(res.text()).rejects.toThrow("socket hang up");
  });

  it("answers several recordings of one endpoint in turn", async () => {
    const answer = (text: string) => response({ chunks: [{ t: 0, text }] });
    const fetch = replayFetch([answer("first"), answer("second")]);
    const ask = () => fetch("/api/chat", { method: "POST" }).then((r) => r.text());

    expect([await ask(), await ask(), await ask()]).toEqual(["first", "second", "first"]);
  });

  it("stops when the request is aborted mid-stream, with the signal's reason", async () => {
    const res = await replayFetch(response(), { timing: "recorded" })("/chat", {
      method: "POST",
      signal: AbortSignal.timeout(10),
    });

    await expect(res.text()).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("fails the read when aborted before reading, like fetch", async () => {
    const controller = new AbortController();
    const res = await replayFetch(response())("/chat", {
      method: "POST",
      signal: controller.signal,
    });
    controller.abort();

    await expect(res.text()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects at once with a signal aborted before the request", async () => {
    const run = replayFetch(response())("/chat", { method: "POST", signal: AbortSignal.abort() });

    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });

  it("changes nothing when aborted after the answer was read", async () => {
    // A component that aborts in its effect cleanup, after the answer arrived.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const controller = new AbortController();
      const res = await replayFetch(response())("/chat", {
        method: "POST",
        signal: controller.signal,
      });
      await expect(res.text()).resolves.toBe(STREAM);
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("goes to the real fetch on a miss only with passThrough", async () => {
    const real = vi.fn(async () => response()) as unknown as typeof fetch;
    vi.stubGlobal("fetch", real);
    const recording: Recording = {
      version: 1,
      meta: { name: "x", recordedAt: "", recorder: "node", runtime: "" },
      exchanges: [
        {
          request: { method: "POST", url: "http://x/api/chat", headers: {} },
          response: response(),
        },
      ],
    };
    try {
      const fetch = replayFetch(recording, { passThrough: true });
      await fetch("https://api.example.com/other", { method: "POST" });
      expect(real).toHaveBeenCalledOnce();
      await fetch("/api/chat", { method: "POST" });
      expect(real).toHaveBeenCalledOnce();

      await expect(replayFetch(recording)("https://x/missing", { method: "POST" }))
        .rejects.toThrow("no recording for POST");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("passes through to the real fetch when it is the global fetch itself", async () => {
    const real = vi.fn(async () => new Response("real")) as unknown as typeof fetch;
    vi.stubGlobal("fetch", real);
    try {
      const recording: Recording = {
        version: 1,
        meta: { name: "x", recordedAt: "", recorder: "node", runtime: "" },
        exchanges: [
          {
            request: { method: "POST", url: "http://x/api/chat", headers: {} },
            response: response(),
          },
        ],
      };
      // As in an app: the replay replaces the global fetch.
      vi.stubGlobal("fetch", replayFetch(recording, { passThrough: true }));

      await expect(fetch("/api/profile").then((r) => r.text())).resolves.toBe("real");
      expect(real).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
