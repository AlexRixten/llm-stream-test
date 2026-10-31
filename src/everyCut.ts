import { isDeepStrictEqual } from "node:util";
import { cutsFor, splitCut, startOfSplit, type Cut, type CutKind } from "./cuts.ts";
import {
  chunkBytes,
  type RecordedResponse,
  type Recording,
  type StreamEnd,
} from "./format.ts";
import { ReplayXhr } from "./replayXhr.ts";
import {
  formatGrouping,
  formatHang,
  formatReport,
  type Failure,
  type Outcome,
} from "./report.ts";

export type EveryCutOptions = {
  /** Most single splits to try; a shorter stream gets one at every byte. Default 2000. */
  maxSplits?: number;
  /** Runs with random chunk sizes. Default 20. */
  randomRuns?: number;
  /** Seed for the random runs. Default 1. */
  seed?: number;
  /** Runs just this cut, e.g. "split@57" from a report. */
  only?: string;
  /** Failures to show in detail, one per kind of cut. Default 3. */
  show?: number;
  /** Milliseconds without any progress after which the code counts as stuck. Default 1000. */
  hangAfter?: number;
};

/**
 * Bytes as fetch hands them out: `response.body` streams these. Code written
 * for it, e.g. piping it through TextDecoderStream, takes nothing wider.
 */
type Bytes = Uint8Array<ArrayBuffer>;

/** What a delivery did last and when, so a stuck run can say where it stopped. */
type Activity = { at: number; doing: string };

/** Hands the stream, cut into `pieces`, to the code under test and says what came out. */
type Deliver = (
  pieces: Bytes[],
  response: RecordedResponse,
  activity: Activity,
) => Promise<Outcome>;

function responseOf(name: string, source: Recording | RecordedResponse): RecordedResponse {
  if (!("exchanges" in source)) return source;
  if (source.exchanges.length !== 1) {
    throw new Error(
      `${name}: the recording has ${source.exchanges.length} exchanges, ` +
        `pass one: ${name}(recording.exchanges[i].response, …)`,
    );
  }
  return source.exchanges[0].response;
}

function concat(pieces: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    bytes.set(piece, offset);
    offset += piece.length;
  }
  return bytes;
}

function recordedPoints(pieces: Uint8Array[]): number[] {
  const points: number[] = [];
  let offset = 0;
  for (const piece of pieces.slice(0, -1)) {
    offset += piece.length;
    points.push(offset);
  }
  return points;
}

function piecesOf(bytes: Uint8Array, points: number[]): Bytes[] {
  const pieces: Bytes[] = [];
  let start = 0;
  for (const point of [...points, bytes.length]) {
    if (point > start) pieces.push(bytes.slice(start, point));
    start = point;
  }
  return pieces;
}

/** A body that delivers the pieces, then ends as the recording did. */
function streamFrom(
  pieces: Bytes[],
  end: StreamEnd,
  activity: Activity,
): ReadableStream<Bytes> {
  let next = 0;
  // pull, not start: erroring the stream drops chunks still queued.
  return new ReadableStream(
    {
      pull(controller) {
        activity.at = performance.now();
        if (next < pieces.length) {
          controller.enqueue(pieces[next++]);
          activity.doing = "the code was reading the stream";
          return;
        }
        activity.doing = "the stream had ended";
        if (end.reason === "complete") controller.close();
        else controller.error(new TypeError(end.error));
      },
    },
    // Pull only when the code reads, so a stream nobody reads shows as such.
    { highWaterMark: 0 },
  );
}

const errorText = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

async function outcomeOf(run: () => unknown): Promise<Outcome> {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: errorText(error) };
  }
}

function sameOutcome(a: Outcome, b: Outcome): boolean {
  if ("error" in a || "error" in b) {
    return "error" in a && "error" in b && a.error === b.error;
  }
  return isDeepStrictEqual(a.value, b.value);
}

/** Settles with what the delivery was doing once nothing has happened for `ms`, or with undefined once `done` settles. */
function stalled(activity: Activity, ms: number, done: Promise<unknown>) {
  return new Promise<string | undefined>((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const idle = performance.now() - activity.at;
      if (idle >= ms) resolve(activity.doing);
      else timer = setTimeout(check, ms - idle);
    };
    timer = setTimeout(check, ms);
    const stop = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    done.then(stop, stop);
  });
}

async function checkCuts(
  name: string,
  source: Recording | RecordedResponse,
  deliver: Deliver,
  {
    maxSplits = 2000,
    randomRuns = 20,
    seed = 1,
    only,
    show = 3,
    hangAfter = 1000,
  }: EveryCutOptions,
  /** A kind of cut that cannot change what this delivery hands to the code. */
  skip?: CutKind,
): Promise<{ checked: number }> {
  const response = responseOf(name, source);
  const recorded = response.chunks.map(chunkBytes);
  const bytes = concat(recorded);
  const plan = cutsFor(bytes, recordedPoints(recorded), { maxSplits, randomRuns, seed, skip });

  const run = async (cut: Cut): Promise<Outcome> => {
    const activity: Activity = { at: performance.now(), doing: "" };
    const outcome = deliver(piecesOf(bytes, cut.points), response, activity);
    const doing = await stalled(activity, hangAfter, outcome);
    if (doing !== undefined) {
      throw new Error(formatHang({ name, bytes, cut, hangAfter, doing }));
    }
    return outcome;
  };

  // Both feel like a working network, and code is usually written for one of them.
  // If they disagree, either could be the wrong one.
  const expected = await run(plan.byEvent);
  const allAtOnce = await run(plan.cuts.find((cut) => cut.kind === "all-at-once")!);
  if (!sameOutcome(expected, allAtOnce)) {
    throw new Error(formatGrouping({ name, byEvent: expected, allAtOnce }));
  }
  if ("error" in expected && response.end.reason === "complete") {
    throw new Error(
      `${name}: the code fails even with one event per chunk, ` +
        `so there is nothing to compare the cuts with.\n  ${expected.error}`,
    );
  }

  let cuts = plan.cuts;
  if (only !== undefined) {
    cuts = cuts.filter((cut) => cut.id === only);
    if (cuts.length === 0) throw new Error(`${name}: this stream has no cut "${only}"`);
  }

  const failures: Failure[] = [];
  for (const cut of cuts) {
    const received = await run(cut);
    if (!sameOutcome(expected, received)) failures.push({ cut, received });
  }
  if (failures.length === 0) return { checked: cuts.length };

  // A cut inside a letter is a cut inside a line too. Cut again where the
  // letter, \r\n or line starts to tell which of them the code trips on.
  const failsAt = new Map<number, Promise<boolean>>();
  for (const failure of failures) {
    if (failure.cut.points.length !== 1) continue;
    const start = startOfSplit(bytes, failure.cut.points[0]);
    // A split at the very start is no split: the stream in one chunk, which passed.
    if (start === undefined || start === 0) continue;
    if (!failsAt.has(start)) {
      failsAt.set(start, run(splitCut(bytes, start)).then((o) => !sameOutcome(expected, o)));
    }
    failure.failsAtStart = await failsAt.get(start);
  }

  throw new Error(
    formatReport({
      name,
      bytes,
      cuts,
      splitPositions: plan.splitPositions,
      expected,
      failures,
      show,
    }),
  );
}

/**
 * Feeds a recorded stream to `consume` cut in many ways and checks that the
 * result never changes. The stream delivered one event per chunk gives the
 * expected result. Throws a report of the cuts that changed it.
 */
export function everyCut<T>(
  source: Recording | RecordedResponse,
  consume: (body: ReadableStream<Bytes>) => T | Promise<T>,
  options: EveryCutOptions = {},
): Promise<{ checked: number }> {
  return checkCuts(
    "everyCut",
    source,
    (pieces, { end }, activity) => {
      activity.doing = "the code has not read the stream";
      return outcomeOf(() => consume(streamFrom(pieces, end, activity)));
    },
    options,
  );
}

/**
 * everyCut for code that reads the stream through XMLHttpRequest. `consume`
 * gets an XHR that replays the recording cut one way; the code sets its
 * handlers and calls open() and send() as usual. An error thrown in a handler
 * is the outcome too: a browser or React Native would only log it, and the
 * answer would quietly stay unfinished.
 */
export function everyCutXhr<T>(
  source: Recording | RecordedResponse,
  consume: (xhr: XMLHttpRequest) => T | Promise<T>,
  options: EveryCutOptions = {},
): Promise<{ checked: number }> {
  return checkCuts(
    "everyCutXhr",
    source,
    async (pieces, response, activity) => {
      activity.doing = "the code has not called xhr.send()";
      const xhr = new ReplayXhr(pieces, response, (step) => {
        activity.at = performance.now();
        activity.doing = step;
      });
      const outcome = outcomeOf(() => consume(xhr as unknown as XMLHttpRequest));
      await Promise.race([outcome, xhr.finished]);
      // Once sent, the replay ends by itself: wait for it and for the code's
      // handler promises, so an error thrown in a later macrotask still counts.
      if (xhr.sent) {
        await xhr.finished;
        await xhr.handlersSettled;
      }
      const [thrown] = xhr.handlerErrors;
      if (thrown) return { error: `in an xhr ${thrown.type} handler: ${errorText(thrown.error)}` };
      return outcome;
    },
    options,
    // XHR decodes text across chunks, so a cut inside a character reaches
    // the code as a cut right before that character.
    "inside-character",
  );
}
