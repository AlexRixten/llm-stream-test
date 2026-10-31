import { inspect } from "node:util";
import { isContinuationByte, SPLIT_KINDS, type Cut, type CutKind } from "./cuts.ts";

export type Outcome = { value: unknown } | { error: string };
export type Failure = {
  cut: Cut;
  received: Outcome;
  /** For a cut inside a line, letter or \r\n: a cut where that one starts fails too. */
  failsAtStart?: boolean;
};

const KIND_ORDER: CutKind[] = [
  ...SPLIT_KINDS,
  "every-byte",
  "random",
  "all-at-once",
  "recorded",
];

const KIND_LABEL: Record<CutKind, string> = {
  "inside-line": "cut inside a line",
  "inside-character": "cut inside a character",
  "inside-crlf": "cut between \\r and \\n",
  "after-line": "cut right after a line",
  "after-event": "cut right after an event",
  "every-byte": "every byte apart",
  random: "random pieces",
  "all-at-once": "all in one chunk",
  "by-event": "one event per chunk",
  recorded: "as recorded",
};

const HINT: Partial<Record<CutKind, string>> = {
  "inside-line": "keep the unfinished line until the next chunk",
  "inside-character": "decode with one TextDecoder and { stream: true }",
  "inside-crlf": "a \\r at the end of a chunk can be the first half of \\r\\n",
  "after-line": "keep a started event until its closing blank line",
};

/** When every failing cut of a kind fails at the start of its line, letter or \r\n too. */
const FAILS_AT_START_HINT: Partial<Record<CutKind, string>> = {
  "inside-line": "a cut at the start of the line fails too: fix that first",
  "inside-character": "a cut right before the letter fails too: fix that first",
  "inside-crlf": "a cut right before the \\r fails too: fix that first",
};

function hintFor(kind: CutKind, failed: Failure[]): string | undefined {
  if (failed.length === 0) return undefined;
  if (failed.every((failure) => failure.failsAtStart)) return FAILS_AT_START_HINT[kind];
  return HINT[kind];
}

const CONTEXT_BYTES = 24;
const decoder = new TextDecoder();

const visible = (text: string) => text.replaceAll("\r", "\\r").replaceAll("\n", "\\n");

const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).toUpperCase().padStart(2, "0")).join(" ");

/** Where a single split falls, and the text around it with the cut marked. */
function describeSplit(bytes: Uint8Array, offset: number, kind: CutKind): string[] {
  let from = Math.max(0, offset - CONTEXT_BYTES);
  while (from > 0 && isContinuationByte(bytes[from])) from--;
  let to = Math.min(bytes.length, offset + CONTEXT_BYTES);
  while (to < bytes.length && isContinuationByte(bytes[to])) to++;
  let charStart = offset;
  while (charStart > from && isContinuationByte(bytes[charStart])) charStart--;
  let charEnd = offset;
  while (charEnd < to && isContinuationByte(bytes[charEnd])) charEnd++;

  const text = (start: number, end: number) =>
    visible(decoder.decode(bytes.subarray(start, end)));
  const line = bytes.subarray(0, offset).filter((byte) => byte === 0x0a).length + 1;
  const where =
    kind === "inside-character"
      ? `cut inside "${text(charStart, charEnd)}" ` +
        `(bytes ${hex(bytes.subarray(charStart, offset))} | ${hex(bytes.subarray(offset, charEnd))})`
      : KIND_LABEL[kind];
  const mark = charStart < offset ? `[${text(charStart, charEnd)}]` : "✂";
  const context =
    (from > 0 ? "…" : "") +
    text(from, charStart) +
    mark +
    text(charEnd, to) +
    (to < bytes.length ? "…" : "");

  return [`${where}, line ${line}`, context];
}

const render = (outcome: Outcome) =>
  "error" in outcome
    ? `threw ${outcome.error}`
    : inspect(outcome.value, {
        depth: 6,
        // One line: no column layout for long arrays.
        compact: true,
        breakLength: Infinity,
        maxArrayLength: Infinity,
        maxStringLength: Infinity,
      });

function firstDifference(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function clip(text: string, at: number, width = 90): string {
  let from = Math.max(0, at - 30);
  // Never show half a surrogate pair: the report goes to a terminal.
  while (from > 0 && text.charCodeAt(from) >= 0xdc00 && text.charCodeAt(from) <= 0xdfff) from--;
  let to = Math.min(text.length, from + width);
  while (to > from && text.charCodeAt(to - 1) >= 0xd800 && text.charCodeAt(to - 1) <= 0xdbff) to++;
  return (
    (from > 0 ? "…" : "") +
    text.slice(from, to) +
    (to < text.length ? "…" : "")
  );
}

const describeCut = (bytes: Uint8Array, cut: Cut): string[] =>
  SPLIT_KINDS.includes(cut.kind) ? describeSplit(bytes, cut.points[0], cut.kind) : [cut.label];

function describeFailure(bytes: Uint8Array, expected: Outcome, { cut, received }: Failure) {
  const [where, context] = describeCut(bytes, cut);
  const want = render(expected);
  const got = render(received);
  // Errors are short; for values, show both around the first difference.
  const at = "error" in expected || "error" in received ? 0 : firstDifference(want, got);

  return [
    `✗ ${cut.id}: ${where}`,
    ...(context === undefined ? [] : [`    ${context}`]),
    `  expected  ${clip(want, at)}`,
    `  received  ${clip(got, at)}`,
  ];
}

export function formatReport({
  name,
  bytes,
  cuts,
  splitPositions,
  expected,
  failures,
  show,
}: {
  /** The check that ran, as the user calls it: everyCut or everyCutXhr. */
  name: string;
  bytes: Uint8Array;
  cuts: Cut[];
  /** Places a single split could go, to tell when splits were sampled. */
  splitPositions: number;
  expected: Outcome;
  failures: Failure[];
  show: number;
}): string {
  const lines = [
    `${name}: ${failures.length} of ${cuts.length} cuts changed the result ` +
      `(stream of ${bytes.length} bytes).`,
    "",
  ];

  for (const kind of KIND_ORDER) {
    const total = cuts.filter((cut) => cut.kind === kind).length;
    if (total === 0) continue;
    const failed = failures.filter((failure) => failure.cut.kind === kind);
    const hint = hintFor(kind, failed);
    lines.push(
      `  ${failed.length > 0 ? "✗" : "✓"} ${KIND_LABEL[kind].padEnd(26)}` +
        `${String(failed.length).padStart(5)} of ${total} failed` +
        (hint ? `   usually: ${hint}` : ""),
    );
  }

  const splitCount = cuts.filter((cut) => SPLIT_KINDS.includes(cut.kind)).length;
  if (splitCount > 0 && splitCount < splitPositions) {
    lines.push(`  (single cuts sampled: ${splitCount} of ${splitPositions} positions)`);
  }

  // One example per failing kind reads better than several of the same;
  // the best one fails on its own, not because of the line or letter around it.
  const examples = KIND_ORDER.flatMap((kind) => {
    const failed = failures.filter((f) => f.cut.kind === kind);
    const failure = failed.find((f) => !f.failsAtStart) ?? failed[0];
    return failure ? [failure] : [];
  }).slice(0, show);
  for (const failure of examples) {
    lines.push("", ...describeFailure(bytes, expected, failure));
  }

  // show: 0 leaves no examples, but the rerun hint still names a real failure.
  const first = examples[0] ?? failures[0];
  lines.push(
    "",
    `Rerun one cut: ${name}(recording, consume, { only: "${first.cut.id}" })`,
  );
  return lines.join("\n");
}

/** When one event per chunk and all of them in one chunk disagree, neither can be the expected result. */
export function formatGrouping({
  name,
  byEvent,
  allAtOnce,
}: {
  name: string;
  byEvent: Outcome;
  allAtOnce: Outcome;
}): string {
  const one = render(byEvent);
  const all = render(allAtOnce);
  const at = "error" in byEvent || "error" in allAtOnce ? 0 : firstDifference(one, all);
  return [
    `${name}: the result depends on how events are grouped into chunks, ` +
      "so there is no expected result to check the cuts against.",
    `  one event per chunk  ${clip(one, at)}`,
    `  all in one chunk     ${clip(all, at)}`,
    "One of them is wrong. Usually:",
    "  - the first is right: a chunk can hold several events, handle every one of them",
    "  - the second is right: the code loses its place between chunks, " +
      "e.g. it takes event.loaded, a count of bytes, for characters",
  ].join("\n");
}

/** When the code under test stopped making progress on a cut. */
export function formatHang({
  name,
  bytes,
  cut,
  hangAfter,
  doing,
}: {
  name: string;
  bytes: Uint8Array;
  cut: Cut;
  hangAfter: number;
  /** What the delivery was at when everything stopped. */
  doing: string;
}): string {
  if (cut.kind === "by-event") {
    return (
      `${name}: the code did not finish even with one event per chunk.\n` +
      `  Nothing happened for ${hangAfter} ms, and ${doing}. ` +
      "If the code is legitimately slow instead, raise hangAfter."
    );
  }
  const [where, context] = describeCut(bytes, cut);
  return [
    `${name}: the code did not finish on ${cut.id} (${where}).`,
    ...(context === undefined ? [] : [`    ${context}`]),
    `  Nothing happened for ${hangAfter} ms, and ${doing}. ` +
      "Does the code wait for an event this cut broke? " +
      "If the code is legitimately slow instead, raise hangAfter.",
    `Rerun this cut: ${name}(recording, consume, { only: "${cut.id}" })`,
  ].join("\n");
}
