import { chunkBytes, type RecordedResponse, type Recording } from "./format.ts";

/** How chunks follow their recorded times. */
export type ReplayTiming =
  /** Everything as fast as the code reads: for tests. The default. */
  | "instant"
  /** Waits between chunks the way the server did, network errors included: for demos. */
  | "recorded";

export type ReplayOptions = {
  timing?: ReplayTiming;
  /**
   * Requests no recording matches go to the real fetch when true. The default
   * fails them loudly, so a test never hits the network by accident.
   */
  passThrough?: boolean;
};

type Source = Recording | RecordedResponse;

/** One request a recording answers: null method and URL match anything. */
type Entry = { method: string | null; url: string | null; response: RecordedResponse };

function entriesOf(source: Source | Source[]): Entry[] {
  const sources = Array.isArray(source) ? source : [source];
  return sources.flatMap((one): Entry[] => {
    if ("exchanges" in one) {
      return one.exchanges.map((exchange) => ({
        method: exchange.request.method.toUpperCase(),
        url: exchange.request.url,
        response: exchange.response,
      }));
    }
    // A bare response answers every request, the way everyCut takes one.
    return [{ method: null, url: null, response: one }];
  });
}

/** Matched by method and path: the origin and the query may differ, the endpoint may not. */
function matches(entry: Entry, method: string, url: string): boolean {
  if (entry.method !== null && entry.method !== method) return false;
  if (entry.url === null) return true;
  if (entry.url === url) return true;
  try {
    const recorded = new URL(entry.url);
    const asked = new URL(url, "http://localhost");
    return recorded.pathname === asked.pathname;
  } catch {
    return false;
  }
}

/** Requests to one endpoint take turns, so its recordings answer one after another. */
function endpointOf(method: string, url: string): string {
  try {
    return `${method} ${new URL(url, "http://localhost").pathname}`;
  } catch {
    return `${method} ${url}`;
  }
}

/** What fetch fails with on an abort: the signal's reason. */
const abortReason = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

/** Resolves after `ms`, or as soon as the signal aborts. */
function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal?.addEventListener("abort", wake, { once: true });
  });
}

function replayResponse(recorded: RecordedResponse, timing: ReplayTiming, signal?: AbortSignal | null): Response {
  const chunks = recorded.chunks.map(chunkBytes);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Like fetch: an abort fails the next read at once, even when the chunks
      // are already here, and changes nothing once the body has been read.
      signal?.addEventListener("abort", () => controller.error(abortReason(signal)), {
        once: true,
      });
      const start = performance.now();
      for (let i = 0; i < chunks.length; i++) {
        if (timing === "recorded") {
          const wait = recorded.chunks[i].t - (performance.now() - start);
          if (wait > 0) await sleep(wait, signal);
          if (signal?.aborted) return;
        }
        controller.enqueue(chunks[i]);
      }
      if (recorded.end.reason === "complete") controller.close();
      else controller.error(new TypeError(recorded.end.error));
    },
  });
  return new Response(body, { status: recorded.status, headers: recorded.headers });
}

/**
 * A fetch that answers from recordings instead of the network: the bytes, the
 * chunk boundaries, the status and the headers are the server's own. Give it
 * to the code that would call the real API — a test subject, or the app itself
 * for a demo — and nothing leaves the machine.
 *
 *     globalThis.fetch = replayFetch(fixture("fixtures/chat.json"));        // tests
 *     replayFetch(recording, { timing: "recorded", passThrough: true })     // demos
 *
 * A recording matches by method and path; the query and the origin are
 * ignored. A bare `recording.exchanges[i].response` answers every request.
 * Several recordings of one endpoint answer in turn, the first again after
 * the last: record a few answers, and the chat goes on.
 * With `timing: "recorded"` the replay also keeps the server's pace, and a
 * recorded network error ends the stream the same way — so a demo can show
 * how the UI survives a dropped connection.
 */
export function replayFetch(
  source: Source | Source[],
  { timing = "instant", passThrough = false }: ReplayOptions = {},
): typeof fetch {
  const entries = entriesOf(source);
  const turns = new Map<string, number>();
  // Taken now: once this replay is the global fetch, the global would call itself.
  const network = globalThis.fetch;
  return async (input, init) => {
    const method = (
      init?.method ??
      (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const url = String(input instanceof Request ? input.url : input);
    if (init?.signal?.aborted) throw abortReason(init.signal);

    const candidates = entries.filter((candidate) => matches(candidate, method, url));
    const endpoint = endpointOf(method, url);
    const turn = turns.get(endpoint) ?? 0;
    turns.set(endpoint, turn + 1);
    const entry = candidates[turn % candidates.length];
    if (!entry) {
      if (passThrough) return network(input, init);
      throw new TypeError(
        `replayFetch: no recording for ${method} ${url}. ` +
          "Record it with `record`, add another recording, or set passThrough: true.",
      );
    }
    return replayResponse(entry.response, timing, init?.signal);
  };
}
