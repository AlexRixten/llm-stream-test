import { parseArgs } from "node:util";
import type { RecordRequest } from "./record.ts";

export const USAGE = `Usage: record --out <file.json> [--timeout <ms>] [--notes <text>] <curl arguments>

Paste a "Copy as cURL" command after the options, the leading "curl" may stay:
  record --out fixtures/chat.json curl 'http://localhost:3000/api/chat' \\
    -H 'content-type: application/json' --data-raw '{"messages":[]}'

Understood curl options: <url> or --url, -X/--request, -H/--header,
-d/--data/--data-raw/--data-binary, -b/--cookie; --compressed, -L/--location
and -N/--no-buffer change nothing and are accepted. -x/--proxy is ignored:
the response is recorded straight from the server.`;

// fetch sets these from the URL and the body, and rejects some of them,
// so a copied value could only break the request.
const FETCH_MANAGED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

export type RecordArgs = {
  request: RecordRequest;
  out: string;
  timeoutMs?: number;
  notes?: string;
};

function parseHeaders(lines: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new Error(`Bad header "${line}", expected "Name: value"`);
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!FETCH_MANAGED_HEADERS.has(name)) headers[name] = line.slice(colon + 1).trim();
  }
  return headers;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads `record` arguments. Request options follow curl, so a command copied
 * with "Copy as cURL" (browser DevTools, Proxyman, Charles, Postman, Insomnia)
 * works as is.
 */
export function parseRecordArgs(args: string[]): RecordArgs {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      timeout: { type: "string" },
      notes: { type: "string" },
      url: { type: "string" },
      request: { type: "string", short: "X" },
      method: { type: "string" },
      header: { type: "string", short: "H", multiple: true, default: [] },
      data: { type: "string", short: "d" },
      "data-raw": { type: "string" },
      "data-binary": { type: "string" },
      body: { type: "string" },
      cookie: { type: "string", short: "b" },
      // Proxyman adds its own proxy here. We record straight from the server,
      // so the file keeps the server's chunk boundaries, not the proxy's.
      proxy: { type: "string", short: "x" },
      // fetch already decompresses, follows redirects and reads chunks as they arrive.
      compressed: { type: "boolean" },
      location: { type: "boolean", short: "L" },
      "no-buffer": { type: "boolean", short: "N" },
    },
  });

  const rest = positionals[0] === "curl" ? positionals.slice(1) : positionals;
  const urls = values.url === undefined ? rest : [values.url, ...rest];
  if (urls.length > 1) {
    throw new Error(
      `Expected one URL, got ${urls.length}: ${urls.join(" ")}. Is a header value unquoted?`,
    );
  }
  const [url] = urls;
  if (!url || !values.out) throw new Error(USAGE);

  for (const option of ["data", "data-binary"] as const) {
    if (values[option]?.startsWith("@")) {
      throw new Error(
        `record: --${option} @file is not supported, curl would read the file. ` +
          `Paste the body or use --data-raw "$(cat file)".`,
      );
    }
  }

  const body =
    values.body ?? values.data ?? values["data-raw"] ?? values["data-binary"];
  const headers = parseHeaders(values.header);
  if (values.cookie !== undefined) headers.cookie = values.cookie;
  if (body !== undefined && !headers["content-type"] && isJson(body)) {
    headers["content-type"] = "application/json";
  }

  return {
    request: {
      url,
      method:
        values.request ?? values.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
    },
    out: values.out,
    timeoutMs: values.timeout ? Number(values.timeout) : undefined,
    notes: values.notes,
  };
}
