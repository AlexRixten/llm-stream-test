// The zoo: typical bugs in code that reads a stream, each with what everyCut
// must say about it. Correct readers must pass, so a report is never noise.
import { describe, expect, it } from "vitest";
import { everyCut, everyCutXhr, type EveryCutOptions } from "./everyCut.ts";
import type { RecordedResponse } from "./format.ts";

const lf =
  'data: {"text":"A naïve"}\n\n' +
  ": keep-alive\n\n" +
  "data: line one\ndata: line two\n\n" +
  'data: {"text":" reader — it’s fine 👋"}\n\n' +
  "data: [DONE]\n\n";
const crlf = lf.replaceAll("\n", "\r\n");

function response(stream: string): RecordedResponse {
  return {
    status: 200,
    headers: {},
    ttfb: 0,
    chunks: [{ t: 0, text: stream }],
    end: { t: 1, reason: "complete" },
  };
}

type Bugs = {
  /** A new TextDecoder for every chunk, without { stream: true }. */
  decoderPerChunk?: boolean;
  /** Parses the unfinished line at the end of a chunk as if it were whole. */
  noLineBuffer?: boolean;
  /** Ends an event at the end of every chunk, not at its blank line. */
  noEventBuffer?: boolean;
  /** Takes a \r at the end of a chunk for a whole line break. */
  eagerCr?: boolean;
  /** Handles the first event in a chunk and drops the rest. */
  firstEventOnly?: boolean;
  /** Splits lines at \n only, so with \r\n no line is ever blank. */
  lfOnly?: boolean;
};

/** A server-sent events reader that returns each event's data; `bugs` breaks it in one typical way. */
async function readEvents(body: ReadableStream<Uint8Array>, bugs: Bugs = {}): Promise<string[]> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: string[] = [];
  let buffer = "";
  let data: string[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) return events;
    buffer += bugs.decoderPerChunk
      ? new TextDecoder().decode(value)
      : decoder.decode(value, { stream: true });
    // A \r at the very end can be the first half of \r\n: wait for the next chunk.
    const held = !bugs.eagerCr && !bugs.lfOnly && buffer.endsWith("\r") ? "\r" : "";
    const lines = buffer
      .slice(0, buffer.length - held.length)
      .split(bugs.lfOnly ? "\n" : /\r\n|\r|\n/);
    buffer = bugs.noLineBuffer ? "" : lines.pop() + held;
    for (const line of lines) {
      if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      if (line === "" && data.length > 0) {
        events.push(data.join("\n"));
        data = [];
        if (bugs.firstEventOnly) {
          buffer = "";
          break;
        }
      }
    }
    if (bugs.noEventBuffer && data.length > 0) {
      events.push(data.join("\n"));
      data = [];
    }
  }
}

type XhrBugs = {
  noLineBuffer?: boolean;
  /** Takes event.loaded, a count of bytes, for the characters of responseText seen so far. */
  sliceByLoaded?: boolean;
  /** Finishes on the [DONE] event only, never on load. */
  waitForDone?: boolean;
};

/** readEvents over XMLHttpRequest. */
function readEventsXhr(xhr: XMLHttpRequest, bugs: XhrBugs = {}): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const events: string[] = [];
    let seen = 0;
    let buffer = "";
    let data: string[] = [];
    xhr.open("GET", "/stream");
    xhr.onprogress = (event) => {
      const text = xhr.responseText.slice(seen);
      seen = bugs.sliceByLoaded ? event.loaded : xhr.responseText.length;
      const lines = (buffer + text).split("\n");
      buffer = bugs.noLineBuffer ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (line.startsWith("data: ")) data.push(line.slice(6));
        if (line === "" && data.length > 0) {
          const done = data.join("\n") === "[DONE]";
          if (!done) events.push(data.join("\n"));
          data = [];
          if (done) resolve(events);
        }
      }
    };
    xhr.onload = () => {
      if (!bugs.waitForDone) resolve(events);
    };
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.send();
  });
}

/** The report everyCut throws, or "" when the code passed. */
const reportOf = (run: Promise<unknown>) =>
  run.then(
    () => "",
    (error: Error) => error.message,
  );

/** ✓ or ✗ for each row of the report's table, by its label. */
function marks(report: string): Record<string, string> {
  return Object.fromEntries(
    [...report.matchAll(/^ {2}([✓✗]) (.+?)\s+\d+ of \d+ failed/gm)].map(([, mark, label]) => [
      label,
      mark,
    ]),
  );
}

const fast: EveryCutOptions = { hangAfter: 100 };

describe("the zoo: correct readers pass", () => {
  it.each([
    ["\\n", lf],
    ["\\r\\n", crlf],
  ])("reads events with %s line breaks the same under every cut", async (_, stream) => {
    await expect(everyCut(response(stream), (body) => readEvents(body))).resolves.toBeDefined();
  });

  it("reads events through XHR the same under every cut", async () => {
    const run = everyCutXhr(response(lf), (xhr) => readEventsXhr(xhr));

    await expect(run).resolves.toBeDefined();
  });
});

describe("the zoo: each bug gets the row and the hint of its cause", () => {
  it.each([
    {
      bug: "a new TextDecoder for every chunk",
      bugs: { decoderPerChunk: true },
      stream: lf,
      fails: ["cut inside a character"],
      passes: ["cut inside a line", "cut right after a line"],
      hint: "decode with one TextDecoder and { stream: true }",
    },
    {
      bug: "no buffer for the unfinished line",
      bugs: { noLineBuffer: true },
      stream: lf,
      fails: ["cut inside a line", "cut inside a character"],
      passes: [],
      hint: "keep the unfinished line until the next chunk",
      // The letter is cut inside a line too: the line is the cause to fix first.
      notHint: "TextDecoder",
    },
    {
      bug: "an event ends with its chunk",
      bugs: { noEventBuffer: true },
      stream: lf,
      fails: ["cut right after a line"],
      passes: ["cut inside a character"],
      hint: "keep a started event until its closing blank line",
      notHint: "keep the unfinished line",
    },
    {
      bug: "a \\r at the end of a chunk ends the line",
      bugs: { eagerCr: true },
      stream: crlf,
      fails: ["cut between \\r and \\n"],
      passes: ["cut inside a line", "cut inside a character", "cut right after a line"],
      hint: "a \\r at the end of a chunk can be the first half of \\r\\n",
    },
  ])("$bug", async ({ bugs, stream, fails, passes, hint, notHint }) => {
    const report = await reportOf(everyCut(response(stream), (body) => readEvents(body, bugs)));
    const rows = marks(report);

    for (const label of fails) expect(rows[label], label).toBe("✗");
    for (const label of passes) expect(rows[label], label).toBe("✓");
    expect(report).toContain(`usually: ${hint}`);
    if (notHint) expect(report).not.toContain(notHint);
  });

  it("no buffer for the unfinished line, through XHR", async () => {
    const report = await reportOf(
      everyCutXhr(response(lf), (xhr) => readEventsXhr(xhr, { noLineBuffer: true })),
    );

    expect(marks(report)["cut inside a line"]).toBe("✗");
    expect(report).not.toContain("cut inside a character");
    expect(report).toContain("usually: keep the unfinished line until the next chunk");
  });

  it("no buffer for the unfinished line, with \\r\\n line breaks", async () => {
    const report = await reportOf(
      everyCut(response(crlf), (body) => readEvents(body, { noLineBuffer: true })),
    );

    expect(marks(report)["cut between \\r and \\n"]).toBe("✗");
    expect(report).toContain("usually: a cut right before the \\r fails too: fix that first");
    // The report goes to a terminal: a raw \r there would wipe the start of the line.
    expect(report).not.toContain("\r");
  });
});

describe("the zoo: a result that depends on how events are grouped", () => {
  it("handles only the first event in a chunk", async () => {
    const report = await reportOf(
      everyCut(response(lf), (body) => readEvents(body, { firstEventOnly: true })),
    );

    expect(report).toMatch(/^everyCut: the result depends on how events are grouped into chunks/);
    expect(report).toContain("a chunk can hold several events");
  });

  it("takes event.loaded, in bytes, for a count of characters", async () => {
    const report = await reportOf(
      everyCutXhr(response(lf), (xhr) => readEventsXhr(xhr, { sliceByLoaded: true })),
    );

    expect(report).toMatch(/^everyCutXhr: the result depends on how events are grouped/);
    expect(report).toContain("e.g. it takes event.loaded, a count of bytes, for characters");
  });
});

describe("the zoo: code that never finishes", () => {
  it("waits for an event a cut broke", async () => {
    const run = everyCutXhr(
      response(lf),
      (xhr) => readEventsXhr(xhr, { noLineBuffer: true, waitForDone: true }),
      fast,
    );

    await expect(run).rejects.toThrow(
      /did not finish on [\w@#-]+ \(.+\)[\s\S]*Nothing happened for 100 ms, and the response had ended/,
    );
  });

  it("never sends the request", async () => {
    const run = everyCutXhr(response(lf), () => new Promise(() => {}), fast);

    await expect(run).rejects.toThrow(
      /did not finish even with one event per chunk[\s\S]*the code has not called xhr.send\(\)/,
    );
  });

  it("never reads the stream", async () => {
    const run = everyCut(response(lf), () => new Promise(() => {}), fast);

    await expect(run).rejects.toThrow(/the code has not read the stream/);
  });
});

describe("the zoo: what everyCut cannot catch", () => {
  // Not a chunking bug: the answer is equally wrong under every cut.
  // An ordinary test against the expected answer catches it.
  it("splits lines at \\n only, so \\r\\n events never end", async () => {
    const read = (body: ReadableStream<Uint8Array>) => readEvents(body, { lfOnly: true });

    await expect(read(new Response(crlf).body!)).resolves.toEqual([]);
    await expect(everyCut(response(crlf), read)).resolves.toBeDefined();
  });
});
