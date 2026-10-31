import { readFileSync } from "node:fs";
import { FORMAT_VERSION, type Recording } from "./format.ts";

/** Reads a recording made by `record`. */
export function fixture(path: string | URL): Recording {
  const recording = JSON.parse(readFileSync(path, "utf8")) as Recording;
  if (recording.version !== FORMAT_VERSION) {
    throw new Error(
      `${path}: recording format v${recording.version}, ` +
        `this version reads v${FORMAT_VERSION}. Record it again.`,
    );
  }
  return recording;
}
