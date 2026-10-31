import { describe, expect, it } from "vitest";
import { rechunk } from "./rechunk.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function streamOf(pieces: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
}

async function chunksOf(body: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    chunks.push(value);
  }
}

describe("rechunk", () => {
  it("delivers the same bytes in chunks of the given size, across the original pieces", async () => {
    const chunks = await chunksOf(streamOf(["data: ", '{"t":1}\n', "\n"]).pipeThrough(rechunk(4)));

    expect(chunks.map((chunk) => decoder.decode(chunk))).toEqual([
      "data",
      ': {"',
      't":1',
      "}\n\n",
    ]);
  });

  it("cuts inside a character when the size says so", async () => {
    const chunks = await chunksOf(streamOf(["naïve café"]).pipeThrough(rechunk(3)));

    expect(chunks.map((chunk) => chunk.length)).toEqual([3, 3, 3, 3]);
    expect(chunks[0]).toEqual(Uint8Array.of(0x6e, 0x61, 0xc3));
  });

  it("passes a stream error on", async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("network error"));
      },
    });

    await expect(chunksOf(failing.pipeThrough(rechunk(4)))).rejects.toThrow("network error");
  });

  it.each([0, 1.5, Number.NaN])("rejects size %s", (size) => {
    expect(() => rechunk(size)).toThrow("rechunk: size must be a whole number of bytes");
  });
});
