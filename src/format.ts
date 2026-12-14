/** Version of the recording file format. Bump it when the shape changes. */
export const FORMAT_VERSION = 1;

/** One network chunk; `t` is milliseconds from sending the request. */
export type RecordedChunk =
  | { t: number; text: string }
  // A chunk that is not whole UTF-8, e.g. one that ends mid-character.
  | { t: number; base64: string };

export type StreamEnd =
  | { t: number; reason: "complete" }
  | { t: number; reason: "network-error" | "timeout"; error: string };

export type RecordedRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Parsed JSON when the body is JSON, the raw string otherwise. */
  body?: unknown;
};

export type RecordedResponse = {
  status: number;
  headers: Record<string, string>;
  /** Milliseconds from sending the request to receiving the response headers. */
  ttfb: number;
  /** Chunks exactly as the network delivered them. */
  chunks: RecordedChunk[];
  end: StreamEnd;
};

export type Exchange = { request: RecordedRequest; response: RecordedResponse };

export type Recording = {
  version: typeof FORMAT_VERSION;
  meta: {
    name: string;
    recordedAt: string;
    recorder: "node";
    runtime: string;
    notes?: string;
  };
  exchanges: Exchange[];
};

// Made on first use, not on import: llm-stream-test/replay loads this module in
// React Native, where Hermes may have no TextDecoder.
let strictUtf8: TextDecoder | undefined;
let utf8: TextEncoder | undefined;

/** Stores a chunk as readable text when it is whole UTF-8, otherwise as base64. */
export function encodeChunk(bytes: Uint8Array, t: number): RecordedChunk {
  // ignoreBOM keeps a leading byte-order mark in the text, so bytes round-trip exactly.
  strictUtf8 ??= new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return { t, text: strictUtf8.decode(bytes) };
  } catch {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { t, base64: btoa(binary) };
  }
}

export function chunkBytes(chunk: RecordedChunk): Uint8Array<ArrayBuffer> {
  if ("text" in chunk) return (utf8 ??= new TextEncoder()).encode(chunk.text);
  return Uint8Array.from(atob(chunk.base64), (char) => char.charCodeAt(0));
}

/** Pretty JSON with one chunk per line, so long streams stay readable and diffable. */
export function serializeRecording(recording: Recording): string {
  const chunkLists: RecordedChunk[][] = [];
  const withMarkers = {
    ...recording,
    exchanges: recording.exchanges.map((exchange) => ({
      ...exchange,
      response: {
        ...exchange.response,
        chunks: `\u0000chunks:${chunkLists.push(exchange.response.chunks) - 1}`,
      },
    })),
  };

  const json = JSON.stringify(withMarkers, null, 2).replace(
    /^( *)"chunks": "\\u0000chunks:(\d+)"/gm,
    (_match, indent: string, index: string) => {
      const chunks = chunkLists[Number(index)];
      if (chunks.length === 0) return `${indent}"chunks": []`;
      const lines = chunks.map((chunk) => `${indent}  ${JSON.stringify(chunk)}`);
      return `${indent}"chunks": [\n${lines.join(",\n")}\n${indent}]`;
    },
  );
  return `${json}\n`;
}
