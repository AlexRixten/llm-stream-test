import { describe, expect, it } from "vitest";
import {
  chunkBytes,
  encodeChunk,
  FORMAT_VERSION,
  serializeRecording,
  type Recording,
} from "./format.ts";

const bytes = new TextEncoder().encode('data: {"text":"A naïve reader 👋"}\n\n');

describe("encodeChunk", () => {
  it("keeps whole UTF-8 as text", () => {
    expect(encodeChunk(bytes, 12)).toEqual({
      t: 12,
      text: 'data: {"text":"A naïve reader 👋"}\n\n',
    });
  });

  it("falls back to base64 for a chunk cut mid-character", () => {
    const cut = bytes.indexOf(0xc3) + 1; // inside "ï"
    expect(encodeChunk(bytes.slice(0, cut), 0)).toHaveProperty("base64");
    expect(encodeChunk(bytes.slice(cut), 0)).toHaveProperty("base64");
  });

  it("round-trips the exact bytes wherever the stream is cut", () => {
    for (let cut = 1; cut < bytes.length; cut++) {
      const parts = [bytes.slice(0, cut), bytes.slice(cut)];
      for (const part of parts) {
        expect(chunkBytes(encodeChunk(part, 0)), `cut at byte ${cut}`).toEqual(part);
      }
    }
  });

  it("keeps a byte-order mark", () => {
    const withBom = Uint8Array.of(0xef, 0xbb, 0xbf, 0x61);
    expect(chunkBytes(encodeChunk(withBom, 0))).toEqual(withBom);
  });
});

describe("serializeRecording", () => {
  const recording: Recording = {
    version: FORMAT_VERSION,
    meta: {
      name: "sample",
      recordedAt: "2026-10-17T00:00:00.000Z",
      recorder: "node",
      runtime: "node v24.0.0 darwin",
    },
    exchanges: [
      {
        request: {
          method: "POST",
          url: "http://localhost:3000/api/chat",
          headers: { "content-type": "application/json" },
          body: { chunks: "a body field that happens to be called chunks" },
        },
        response: {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          ttfb: 5,
          chunks: [
            { t: 6, text: "data: one\n\n" },
            { t: 7, base64: "0A==" },
          ],
          end: { t: 8, reason: "complete" },
        },
      },
    ],
  };

  it("parses back to the same recording", () => {
    expect(JSON.parse(serializeRecording(recording))).toEqual(recording);
  });

  it("puts each chunk on its own line", () => {
    const lines = serializeRecording(recording).split("\n");
    expect(lines).toContain('          {"t":6,"text":"data: one\\n\\n"},');
    expect(lines).toContain('          {"t":7,"base64":"0A=="}');
  });
});
