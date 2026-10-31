import { describe, expect, it } from "vitest";
import { classifySplit, cutsFor, SPLIT_KINDS, startOfSplit, type Cut } from "./cuts.ts";

const encoder = new TextEncoder();
const text = 'data: {"t":"👋"}\r\n\r\ndata: x\n\n';
const bytes = encoder.encode(text);

/** Byte offset right after the first `before` in the text. */
const after = (before: string) =>
  encoder.encode(text.slice(0, text.indexOf(before) + before.length)).length;

describe("classifySplit", () => {
  it.each([
    ["inside-line", after("da")],
    ["inside-character", after('"t":"') + 1],
    ["inside-crlf", after('"}\r')],
    ["after-line", after('"}\r\n')],
    ["after-event", after('"}\r\n\r\n')],
    ["after-line", after("x\n")],
  ])("finds a cut %s", (kind, offset) => {
    expect(classifySplit(bytes, offset)).toBe(kind);
  });

  it("treats a lone \\r as a line break", () => {
    expect(classifySplit(encoder.encode("a\rb"), 2)).toBe("after-line");
  });
});

describe("startOfSplit", () => {
  it.each([
    ["a character", after('"t":"') + 1, after('"t":"')],
    ["a \\r\\n", after('"}\r'), after('"}')],
    ["a line", after("da"), 0],
    ["the second line", after("data: x"), after('"}\r\n\r\n')],
  ])("finds where %s starts", (_, offset, start) => {
    expect(startOfSplit(bytes, offset)).toBe(start);
  });

  it("finds nothing for a split between lines", () => {
    expect(startOfSplit(bytes, after('"}\r\n'))).toBeUndefined();
  });
});

describe("cutsFor", () => {
  const options = { maxSplits: 2000, randomRuns: 3, seed: 1 };
  const splitsOf = (cuts: Cut[]) => cuts.filter((cut) => SPLIT_KINDS.includes(cut.kind));

  it("splits a short stream at every byte, after the recorded chunks", () => {
    const { cuts, splitPositions } = cutsFor(bytes, [10], options);

    expect(cuts[0]).toMatchObject({ id: "recorded", points: [10] });
    expect(splitsOf(cuts).map((cut) => cut.points[0])).toEqual(
      Array.from({ length: bytes.length - 1 }, (_, i) => i + 1),
    );
    expect(splitPositions).toBe(bytes.length - 1);
    expect(cuts.filter((cut) => cut.kind === "all-at-once")).toEqual([
      expect.objectContaining({ points: [] }),
    ]);
    expect(cuts.filter((cut) => cut.kind === "every-byte")).toHaveLength(1);
    expect(cuts.filter((cut) => cut.kind === "random")).toHaveLength(3);
  });

  it("expects the result of one event per chunk", () => {
    expect(cutsFor(bytes, [], options).byEvent.points).toEqual([after('"}\r\n\r\n')]);
  });

  it("takes every line for an event when the stream has no blank lines", () => {
    const ndjson = encoder.encode('{"a":1}\n{"b":2}\n{"c":3}\n');

    expect(cutsFor(ndjson, [], options).byEvent.points).toEqual([8, 16]);
  });

  it("samples a long stream but keeps every kind of split", () => {
    const long = encoder.encode(text.repeat(200));
    const splits = splitsOf(cutsFor(long, [], { ...options, maxSplits: 100 }).cuts);

    expect(splits.length).toBeLessThanOrEqual(100);
    expect(new Set(splits.map((cut) => cut.kind))).toEqual(new Set(SPLIT_KINDS));
  });

  it("leaves out the skipped kind of split", () => {
    const splits = splitsOf(cutsFor(bytes, [], { ...options, skip: "inside-character" }).cuts);

    expect(splits.length).toBeGreaterThan(0);
    expect(splits.some((cut) => cut.kind === "inside-character")).toBe(false);
  });

  it("repeats random cuts for the same seed", () => {
    const random = (seed: number) =>
      cutsFor(bytes, [], { ...options, seed }).cuts.filter((cut) => cut.kind === "random");

    expect(random(1)).toEqual(random(1));
    expect(random(1)).not.toEqual(random(2));
  });
});
