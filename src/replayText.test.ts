import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeChunk, type RecordedResponse, type Recording } from "./format.ts";
import { replayText } from "./replay.ts";
import { base64Bytes, utf8Decoder } from "./utf8.ts";

const TEXT = 'data: {"text":"Привет, мир 👋"}\n\n';

function response(overrides: Partial<RecordedResponse> = {}): RecordedResponse {
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ttfb: 10,
    chunks: [
      { t: 0, text: "Hel" },
      { t: 100, text: "lo" },
      { t: 300, text: "!" },
    ],
    end: { t: 310, reason: "complete" },
    ...overrides,
  };
}

/** The response as the recorder stores it when the network cuts at these byte offsets. */
function cutAt(text: string, offsets: number[]): RecordedResponse {
  const bytes = new TextEncoder().encode(text);
  const edges = [0, ...offsets, bytes.length];
  return response({
    chunks: edges.slice(1).map((end, i) => encodeChunk(bytes.slice(edges[i], end), i * 10)),
  });
}

async function collect(texts: AsyncIterable<string>): Promise<string[]> {
  const pieces: string[] = [];
  for await (const text of texts) pieces.push(text);
  return pieces;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("replayText", () => {
  it("gives the recorded text, chunk by chunk", async () => {
    await expect(collect(replayText(response()))).resolves.toEqual(["Hel", "lo", "!"]);
  });

  it("plays the first exchange of a recording", async () => {
    const recording: Recording = {
      version: 1,
      meta: { name: "x", recordedAt: "", recorder: "node", runtime: "" },
      exchanges: [
        { request: { method: "POST", url: "http://x/chat", headers: {} }, response: response() },
      ],
    };

    await expect(collect(replayText(recording))).resolves.toEqual(["Hel", "lo", "!"]);
  });

  it("joins a character cut between chunks, at every cut", async () => {
    const length = new TextEncoder().encode(TEXT).length;
    for (let cut = 1; cut < length; cut++) {
      const pieces = await collect(replayText(cutAt(TEXT, [cut])));
      expect(pieces.join(""), `cut at byte ${cut}`).toBe(TEXT);
      expect(pieces.join("")).not.toContain("�");
    }
  });

  it("joins a four-byte character cut into single bytes", async () => {
    const recorded = cutAt("a👋b", [1, 2, 3, 4, 5]);
    expect(recorded.chunks.some((chunk) => "base64" in chunk)).toBe(true);

    await expect(collect(replayText(recorded)).then((p) => p.join(""))).resolves.toBe("a👋b");
  });

  it("waits between chunks with timing: recorded", async () => {
    vi.useFakeTimers();
    const got: string[] = [];
    const done = (async () => {
      for await (const text of replayText(response(), { timing: "recorded" })) got.push(text);
    })();

    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual(["Hel"]);
    await vi.advanceTimersByTimeAsync(99);
    expect(got).toEqual(["Hel"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual(["Hel", "lo"]);
    await vi.advanceTimersByTimeAsync(199);
    expect(got).toEqual(["Hel", "lo"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual(["Hel", "lo", "!"]);
    await done;
  });

  it("divides the pauses by speed", async () => {
    vi.useFakeTimers();
    const got: string[] = [];
    const done = (async () => {
      for await (const text of replayText(response(), { timing: "recorded", speed: 2 })) {
        got.push(text);
      }
    })();

    await vi.advanceTimersByTimeAsync(49);
    expect(got).toEqual(["Hel"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual(["Hel", "lo"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(got).toEqual(["Hel", "lo", "!"]);
    await done;
  });

  it("does not wait by default", async () => {
    vi.useFakeTimers();
    await expect(collect(replayText(response()))).resolves.toEqual(["Hel", "lo", "!"]);
  });

  it("rejects a speed that is not above 0", () => {
    expect(() => replayText(response(), { speed: 0 })).toThrow(RangeError);
  });

  it("throws a recorded network error after the text that made it", async () => {
    const broken = response({ end: { t: 310, reason: "network-error", error: "socket hang up" } });
    const got: string[] = [];

    await expect(
      (async () => {
        for await (const text of replayText(broken)) got.push(text);
      })(),
    ).rejects.toThrow("socket hang up");
    expect(got).toEqual(["Hel", "lo", "!"]);
  });

  it("throws a recorded timeout with its text", async () => {
    const stalled = response({ end: { t: 310, reason: "timeout", error: "timed out after 30000 ms" } });

    await expect(collect(replayText(stalled))).rejects.toThrow("timed out after 30000 ms");
  });

  it("ends a character the stream never finished with U+FFFD, like TextDecoder", async () => {
    const bytes = new TextEncoder().encode("ok👋");
    const recorded = response({ chunks: [encodeChunk(bytes.slice(0, 4), 0)] });

    await expect(collect(replayText(recorded)).then((p) => p.join(""))).resolves.toBe("ok�");
  });
});

describe("utf8Decoder", () => {
  it("decodes like TextDecoder with stream: true, broken bytes included", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    // Mostly real text, with random bytes thrown in to break sequences.
    const sample = new TextEncoder().encode("aé€👋\u{10FFFF}� ok");
    for (let run = 0; run < 2000; run++) {
      const bytes = Uint8Array.from({ length: Math.floor(random() * 24) }, () =>
        random() < 0.7 ? sample[Math.floor(random() * sample.length)] : Math.floor(random() * 256),
      );
      const cuts = [0, ...[1, 2, 3].map(() => Math.floor(random() * bytes.length))].sort(
        (a, b) => a - b,
      );
      const reference = new TextDecoder();
      const mine = utf8Decoder();
      let expected = "";
      let actual = "";
      for (let i = 0; i < cuts.length; i++) {
        const piece = bytes.slice(cuts[i], cuts[i + 1] ?? bytes.length);
        expected += reference.decode(piece, { stream: true });
        actual += mine.decode(piece);
      }
      expected += reference.decode();
      actual += mine.decode(new Uint8Array(0), { stream: false });
      expect(actual, `bytes ${[...bytes]} cut at ${cuts}`).toBe(expected);
    }
  });
});

describe("base64Bytes", () => {
  it("decodes like atob, with and without padding", () => {
    for (const text of ["", "a", "ab", "abc", "abcd", "Привет 👋"]) {
      const bytes = new TextEncoder().encode(text);
      const base64 = btoa(String.fromCharCode(...bytes));
      expect([...base64Bytes(base64)]).toEqual([...bytes]);
      expect([...base64Bytes(base64.replace(/=+$/, ""))]).toEqual([...bytes]);
    }
  });
});
