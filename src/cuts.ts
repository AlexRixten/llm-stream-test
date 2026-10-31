/** Where a cut puts chunk boundaries. Split kinds cut the stream once. */
export type CutKind =
  | "inside-line"
  | "inside-character"
  | "inside-crlf"
  | "after-line"
  | "after-event"
  | "every-byte"
  | "random"
  | "all-at-once"
  | "by-event"
  | "recorded";

export const SPLIT_KINDS: readonly CutKind[] = [
  "inside-line",
  "inside-character",
  "inside-crlf",
  "after-line",
  "after-event",
];

export type Cut = {
  /** Stable name: pass it as `only` to rerun just this cut. */
  id: string;
  kind: CutKind;
  label: string;
  /** Offsets where one chunk ends and the next one starts, ascending. */
  points: number[];
};

export type CutOptions = {
  /** Most single splits to try. A shorter stream gets a split at every byte. */
  maxSplits: number;
  /** Runs with random chunk sizes. */
  randomRuns: number;
  seed: number;
  /** A kind of single split to leave out: one that cannot change what the code gets. */
  skip?: CutKind;
};

export type CutPlan = {
  /** Every event in a chunk of its own: the delivery that gives the expected result. */
  byEvent: Cut;
  /** The deliveries to check against it, the recorded chunks first. */
  cuts: Cut[];
  /** Places a single split could go; above maxSplits they are sampled. */
  splitPositions: number;
};

const CR = 0x0d;
const LF = 0x0a;

export const isContinuationByte = (byte: number) => (byte & 0xc0) === 0x80;

/** Length of the line break that ends right before `offset`, 0 if none does. */
function lineBreakBefore(bytes: Uint8Array, offset: number): number {
  const last = bytes[offset - 1];
  if (last === LF) return bytes[offset - 2] === CR ? 2 : 1;
  // A \r followed by \n is the first half of \r\n, not a line break of its own.
  if (last === CR && bytes[offset] !== LF) return 1;
  return 0;
}

export function classifySplit(bytes: Uint8Array, offset: number): CutKind {
  if (isContinuationByte(bytes[offset])) return "inside-character";
  if (bytes[offset - 1] === CR && bytes[offset] === LF) return "inside-crlf";
  const lineBreak = lineBreakBefore(bytes, offset);
  if (lineBreak === 0) return "inside-line";
  return lineBreakBefore(bytes, offset - lineBreak) > 0 ? "after-event" : "after-line";
}

export function splitCut(bytes: Uint8Array, offset: number): Cut {
  return {
    id: `split@${offset}`,
    kind: classifySplit(bytes, offset),
    label: `cut after byte ${offset}`,
    points: [offset],
  };
}

/**
 * Where the line, letter or \r\n that a split falls inside starts, if it falls
 * inside one. A split there tells whether the code trips on the split itself
 * or already on the line or letter around it.
 */
export function startOfSplit(bytes: Uint8Array, offset: number): number | undefined {
  let start = offset;
  switch (classifySplit(bytes, offset)) {
    case "inside-character":
      while (start > 0 && isContinuationByte(bytes[start])) start--;
      return start;
    case "inside-crlf":
      return offset - 1;
    case "inside-line":
      while (start > 0 && bytes[start - 1] !== LF && bytes[start - 1] !== CR) start--;
      return start;
    default:
      return undefined;
  }
}

/** Takes `count` items spread evenly over the list. */
function pickEvenly<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from(
    { length: count },
    (_, i) => items[Math.floor((i * items.length) / count)],
  );
}

function offsetsByKind(bytes: Uint8Array): Map<CutKind, number[]> {
  const byKind = new Map<CutKind, number[]>();
  for (let offset = 1; offset < bytes.length; offset++) {
    const kind = classifySplit(bytes, offset);
    const offsets = byKind.get(kind) ?? [];
    offsets.push(offset);
    byKind.set(kind, offsets);
  }
  return byKind;
}

/** mulberry32: a tiny seeded generator, so random cuts repeat run after run. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCut(length: number, run: number, seed: number): Cut {
  const random = seededRandom(seed + run);
  const maxPiece = 2 ** (1 + (run % 8)); // 2 to 256 bytes
  const nextPiece = () => 1 + Math.floor(random() * maxPiece);
  const points: number[] = [];
  for (let offset = nextPiece(); offset < length; offset += nextPiece()) {
    points.push(offset);
  }
  return {
    id: `random#${run}`,
    kind: "random",
    label: `random pieces of 1–${maxPiece} bytes, ${points.length + 1} chunks`,
    points,
  };
}

/** Every way everyCut delivers a stream of `bytes`, and the one that gives the expected result. */
export function cutsFor(
  bytes: Uint8Array,
  recordedPoints: number[],
  { maxSplits, randomRuns, seed, skip }: CutOptions,
): CutPlan {
  const byKind = offsetsByKind(bytes);
  // Events end at blank lines; a stream without them has an event per line.
  const eventEnds = byKind.get("after-event") ?? byKind.get("after-line") ?? [];
  if (skip) byKind.delete(skip);

  // Too many positions: keep every kind, each with an equal share.
  const splitPositions = [...byKind.values()].reduce((sum, offsets) => sum + offsets.length, 0);
  const quota = splitPositions <= maxSplits ? Infinity : Math.ceil(maxSplits / byKind.size);
  const splits = [...byKind.values()]
    .flatMap((offsets) => pickEvenly(offsets, quota))
    .sort((a, b) => a - b)
    .map((offset) => splitCut(bytes, offset));

  const byEvent: Cut = {
    id: "by-event",
    kind: "by-event",
    label: `one event per chunk, ${eventEnds.length + 1} chunks`,
    points: eventEnds,
  };
  const cuts: Cut[] = [
    {
      id: "recorded",
      kind: "recorded",
      label: `chunks as recorded, ${recordedPoints.length + 1} chunks`,
      points: recordedPoints,
    },
    {
      id: "all-at-once",
      kind: "all-at-once",
      label: "the whole stream in one chunk",
      points: [],
    },
    {
      id: "every-byte",
      kind: "every-byte",
      label: "every byte as its own chunk",
      points: Array.from({ length: Math.max(0, bytes.length - 1) }, (_, i) => i + 1),
    },
    ...splits,
    ...Array.from({ length: randomRuns }, (_, run) =>
      randomCut(bytes.length, run, seed),
    ),
  ];
  return { byEvent, cuts, splitPositions };
}
