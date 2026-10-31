import { describe, expect, it } from "vitest";
import { everyCut, everyCutXhr } from "./everyCut.ts";
import {
  FORMAT_VERSION,
  type RecordedResponse,
  type Recording,
  type StreamEnd,
} from "./format.ts";

const stream = 'data: {"text":"A naïve"}\n\ndata: {"text":" reader"}\n\n';

function response(
  chunks: string[],
  end: StreamEnd = { t: 1, reason: "complete" },
): RecordedResponse {
  const recorded = chunks.map((text) => ({ t: 0, text }));
  return { status: 200, headers: {}, ttfb: 0, chunks: recorded, end };
}

const readText = (body: ReadableStream<Uint8Array>) => new Response(body).text();

/** Decodes each chunk alone and parses only the lines inside it: the classic bug. */
async function readNaively(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text;
    for (const line of new TextDecoder().decode(value).split("\n")) {
      if (line.startsWith("data: ")) text += JSON.parse(line.slice(6)).text;
    }
  }
}

describe("everyCut", () => {
  it("passes code that gives the same result for any chunks", async () => {
    await expect(everyCut(response([stream]), readText)).resolves.toEqual({
      checked: expect.any(Number),
    });
  });

  it("reports which cuts change the result and how", async () => {
    const report = await everyCut(response([stream]), readNaively).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(report).toMatch(/^everyCut: \d+ of \d+ cuts changed the result/);
    expect(report).toContain("✗ cut inside a line");
    expect(report).toContain('cut inside "ï" (bytes C3 | AF), line 1');
    expect(report).toContain("expected  'A naïve reader'");
    expect(report).toContain("received  threw SyntaxError");
  });

  it("shows a list result on one line, from its first difference", async () => {
    async function eventsDecodedPerChunk(body: ReadableStream<Uint8Array>) {
      const reader = body.getReader();
      let text = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) return text.split("\n\n");
        text += new TextDecoder().decode(value);
      }
    }
    const report = await everyCut(response([stream]), eventsDecodedPerChunk, {
      only: "split@20",
    }).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(report).toContain(`expected  [ 'data: {"text":"A naïve"}', 'data:`);
    expect(report).toContain(`received  [ 'data: {"text":"A na��ve"}', 'data:`);
  });

  it("reruns only the named cut", async () => {
    const run = everyCut(response([stream]), readNaively, { only: "split@20" });

    await expect(run).rejects.toThrow("1 of 1 cuts changed the result");
  });

  it("keeps the rerun hint a real cut even with show: 0", async () => {
    const report = await everyCut(response([stream]), readNaively, { show: 0 }).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(report).toMatch(/^everyCut: \d+ of \d+ cuts changed the result/);
    expect(report).toContain("Rerun one cut");
    expect(report).not.toContain("undefined");
  });

  it("stops when the code fails on the whole stream", async () => {
    const run = everyCut(response([stream]), () => {
      throw new Error("boom");
    });

    await expect(run).rejects.toThrow("fails even with one event per chunk");
  });

  it("expects a recorded network error under every cut", async () => {
    const broken = response([stream], { t: 2, reason: "network-error", error: "socket hang up" });
    const seen = new Set<string>();
    const consume = (body: ReadableStream<Uint8Array>) =>
      readText(body).catch((error: Error) => {
        seen.add(error.message);
        throw error;
      });

    await expect(everyCut(broken, consume)).resolves.toBeDefined();
    expect([...seen]).toEqual(["socket hang up"]);
  });

  it("asks for one exchange when a recording has several", async () => {
    const exchange = {
      request: { method: "GET", url: "http://localhost/", headers: {} },
      response: response([stream]),
    };
    const recording: Recording = {
      version: FORMAT_VERSION,
      meta: { name: "two", recordedAt: "", recorder: "node", runtime: "" },
      exchanges: [exchange, exchange],
    };

    await expect(everyCut(recording, readText)).rejects.toThrow("pass one");
  });
});

/** Reads `data:` lines from XHR progress, keeping or not the line still unfinished. */
function readXhr(xhr: XMLHttpRequest, keepUnfinishedLine: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = 0;
    let unfinished = "";
    let text = "";
    xhr.open("GET", "/stream");
    xhr.onprogress = () => {
      const lines = (unfinished + xhr.responseText.slice(seen)).split("\n");
      seen = xhr.responseText.length;
      unfinished = keepUnfinishedLine ? (lines.pop() ?? "") : "";
      for (const line of lines) {
        if (line.startsWith("data: ")) text += JSON.parse(line.slice(6)).text;
      }
    };
    xhr.onload = () => resolve(text);
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.send();
  });
}

describe("everyCutXhr", () => {
  it("passes code that keeps the unfinished line, even when a letter is cut in two", async () => {
    const run = everyCutXhr(response([stream]), (xhr) => readXhr(xhr, true));

    await expect(run).resolves.toEqual({ checked: expect.any(Number) });
  });

  it("reports cut lines, leaving out cuts inside a letter: XHR joins those itself", async () => {
    const report = await everyCutXhr(response([stream]), (xhr) => readXhr(xhr, false)).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(report).toMatch(/^everyCutXhr: \d+ of \d+ cuts changed the result/);
    expect(report).toContain("✗ cut inside a line");
    expect(report).not.toContain("cut inside a character");
    expect(report).not.toContain("sampled");
    expect(report).toContain("received  ' reader'");
    expect(report).toContain("Rerun one cut: everyCutXhr(recording, consume, {");
  });

  it("reports an error thrown in a handler", async () => {
    // Cut right after `data: {"text":`, so the code parses half a line.
    const run = everyCutXhr(response([stream]), (xhr) => readXhr(xhr, false), {
      only: "split@14",
    });

    await expect(run).rejects.toThrow("received  threw in an xhr progress handler: SyntaxError");
  });

  it("expects a recorded network error under every cut", async () => {
    const broken = response([stream], { t: 2, reason: "network-error", error: "socket hang up" });

    await expect(everyCutXhr(broken, (xhr) => readXhr(xhr, true))).resolves.toBeDefined();
  });
});
