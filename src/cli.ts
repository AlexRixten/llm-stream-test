#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { FORMAT_VERSION, serializeRecording, type Recording } from "./format.ts";
import { recordExchange } from "./record.ts";
import { parseRecordArgs, USAGE } from "./recordArgs.ts";

async function record(args: string[]) {
  const { request, out, timeoutMs, notes } = parseRecordArgs(args);

  const recordedAt = new Date().toISOString();
  const exchange = await recordExchange(request, { timeoutMs });

  const recording: Recording = {
    version: FORMAT_VERSION,
    meta: {
      name: basename(out, extname(out)),
      recordedAt,
      recorder: "node",
      runtime: `node ${process.version} ${process.platform}`,
      notes,
    },
    exchanges: [exchange],
  };
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, serializeRecording(recording));

  const { status, chunks, ttfb, end } = exchange.response;
  console.log(
    `Saved ${out}: HTTP ${status}, ${chunks.length} chunks, ` +
      `ttfb ${ttfb} ms, ended "${end.reason}" at ${end.t} ms`,
  );
}

const [command, ...rest] = process.argv.slice(2);
if (command !== "record") {
  console.error(USAGE);
  process.exit(1);
}
record(rest).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
