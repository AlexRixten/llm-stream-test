import { describe, expect, it } from "vitest";
import type { RecordedResponse, StreamEnd } from "./format.ts";
import { ReplayXhr, type XhrEvent } from "./replayXhr.ts";

function response(end: StreamEnd = { t: 1, reason: "complete" }): RecordedResponse {
  return {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ttfb: 0,
    chunks: [],
    end,
  };
}

// "aï\n", cut inside "ï": its two bytes arrive in different pieces.
const bytes = new TextEncoder().encode("aï\n");
const pieces = [bytes.slice(0, 2), bytes.slice(2)];

/** Starts the replay and logs every event as "type readyState responseText". */
function replay(xhr: ReplayXhr, onEvent: (event: XhrEvent) => void = () => {}): string[] {
  const log: string[] = [];
  xhr.open("POST", "/api/chat");
  for (const type of ["readystatechange", "loadstart", "progress", "load", "error", "timeout", "abort", "loadend"]) {
    xhr.addEventListener(type, (event) => {
      log.push(`${event.type} ${xhr.readyState} ${JSON.stringify(xhr.responseText)}`);
      onEvent(event);
    });
  }
  xhr.send("{}");
  return log;
}

describe("ReplayXhr", () => {
  it("grows responseText piece by piece, in the order browsers and React Native fire events", async () => {
    const xhr = new ReplayXhr(pieces, response());
    const log = replay(xhr);
    await xhr.finished;

    expect(log).toEqual([
      'loadstart 1 ""',
      'readystatechange 2 ""',
      'readystatechange 3 "a"',
      'progress 3 "a"',
      'readystatechange 3 "aï\\n"',
      'progress 3 "aï\\n"',
      'readystatechange 4 "aï\\n"',
      'load 4 "aï\\n"',
      'loadend 4 "aï\\n"',
    ]);
    expect(xhr.status).toBe(200);
    expect(xhr.getResponseHeader("Content-Type")).toBe("text/event-stream");
  });

  it("ends with error when the recording ended with a network error", async () => {
    const xhr = new ReplayXhr(pieces, response({ t: 1, reason: "network-error", error: "socket hang up" }));
    const log = replay(xhr);
    await xhr.finished;

    expect(log.slice(-2)).toEqual(['error 4 "aï\\n"', 'loadend 4 "aï\\n"']);
  });

  it("keeps a handler's error and goes on, as a browser does", async () => {
    const xhr = new ReplayXhr(pieces, response());
    xhr.onprogress = () => {
      throw new SyntaxError("Unterminated string in JSON");
    };
    const log = replay(xhr);
    await xhr.finished;

    expect(xhr.handlerErrors.map(({ type }) => type)).toEqual(["progress", "progress"]);
    expect(log.at(-1)).toBe('loadend 4 "aï\\n"');
  });

  it("counts an error a handler throws in a later macrotask", async () => {
    const xhr = new ReplayXhr(pieces, response());
    xhr.onload = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error("late boom");
    };
    replay(xhr);
    await xhr.finished;
    await xhr.handlersSettled;

    expect(xhr.handlerErrors).toEqual([{ type: "load", error: expect.any(Error) }]);
  });

  it("reports progress as computable when the recording has content-length", async () => {
    const sized = { ...response(), headers: { "content-length": "4" } };
    const xhr = new ReplayXhr(pieces, sized);
    const totals: number[] = [];
    xhr.open("POST", "/api/chat");
    xhr.onprogress = (event) => totals.push(event.total);
    xhr.send();
    await xhr.finished;

    expect(totals).toEqual([4, 4]);
  });

  it("stops after abort()", async () => {
    const xhr = new ReplayXhr(pieces, response());
    const log = replay(xhr, (event) => {
      if (event.type === "progress") xhr.abort();
    });
    await xhr.finished;

    expect(log.slice(3)).toEqual([
      'progress 3 "a"',
      'readystatechange 4 "a"',
      'abort 4 "a"',
      'loadend 4 "a"',
    ]);
    expect(xhr.readyState).toBe(xhr.UNSENT);
  });

  it("asks for text when the code wants another responseType", () => {
    const xhr = new ReplayXhr(pieces, response());
    xhr.open("GET", "/");
    xhr.responseType = "arraybuffer";

    expect(() => xhr.send()).toThrow('responseType must be "" or "text"');
  });
});
