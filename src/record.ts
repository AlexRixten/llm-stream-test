import {
  encodeChunk,
  type Exchange,
  type RecordedChunk,
  type StreamEnd,
} from "./format.ts";

export const REDACTED = "[REDACTED]";

/** Matches secret-looking names in headers, query parameters and body fields. */
const SECRET_NAME =
  /(^|[-_.])(api[-_]?key|apikey|key|token|secret|password|passwd|authorization|auth|cookie|credential|session)([-_.]|$)/i;

/** Matches a bearer token or a JWT, whatever name it goes under. */
const SECRET_VALUE = /^(?:bearer\s+[\w~+/.-]+=*|eyJ[\w-]+\.[\w-]+\.[\w-]*)$/i;

/** camelCase counts as separate words: accessToken, clientSecret. */
const isSecretName = (name: string) =>
  SECRET_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));

const isSecret = (name: string, value: string) =>
  isSecretName(name) || SECRET_VALUE.test(value);

export type RecordRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
};

export type RecordOptions = {
  /** Gives up on a stream that never ends. Defaults to 2 minutes. */
  timeoutMs?: number;
  fetch?: typeof fetch;
};

function redactHeaders(
  headers: Iterable<[string, string]>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    result[key] = isSecret(key, value) ? REDACTED : value;
  }
  return result;
}

/** Headers as a list, the one shape every Headers typing can hand over. */
function headerList(headers: Headers): [string, string][] {
  const list: [string, string][] = [];
  headers.forEach((value, name) => list.push([name, value]));
  return list;
}

function redactUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) {
    // No brackets here: a URL would percent-encode them.
    parsed.username = "REDACTED";
    parsed.password = "REDACTED";
  }
  for (const [name, value] of [...parsed.searchParams]) {
    if (isSecret(name, value)) {
      parsed.searchParams.set(name, REDACTED);
    }
  }
  return parsed.toString();
}

/** Redacts secret-looking fields and values of a parsed JSON body, at every depth. */
function redactJson(value: unknown): unknown {
  if (typeof value === "string") return SECRET_VALUE.test(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        isSecretName(key) && typeof item === "string" ? REDACTED : redactJson(item),
      ]),
    );
  }
  return value;
}

/** Decodes a form name or value; one that does not decode is kept as is. */
function decodeFormPart(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    return text;
  }
}

/** Redacts `name=value` pairs of a form body when the name or the value looks secret. */
function redactForm(text: string): string {
  return text
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq <= 0) return pair;
      const name = decodeFormPart(pair.slice(0, eq));
      const value = decodeFormPart(pair.slice(eq + 1));
      return isSecret(name, value) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
    })
    .join("&");
}

function redactBody(value: unknown): unknown {
  if (typeof value === "string") return redactForm(value);
  return redactJson(value);
}

function parseBody(body: string | undefined): unknown {
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readChunks(
  body: ReadableStream<Uint8Array> | null,
  elapsed: () => number,
  signal: AbortSignal,
): Promise<{ chunks: RecordedChunk[]; end: StreamEnd }> {
  const chunks: RecordedChunk[] = [];
  if (!body) return { chunks, end: { t: elapsed(), reason: "complete" } };

  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { chunks, end: { t: elapsed(), reason: "complete" } };
      chunks.push(encodeChunk(value, elapsed()));
    }
  } catch (error) {
    const reason = signal.aborted ? "timeout" : "network-error";
    return { chunks, end: { t: elapsed(), reason, error: errorMessage(error) } };
  }
}

/** Sends one request and records its response chunk by chunk, with timings. */
export async function recordExchange(
  request: RecordRequest,
  { timeoutMs = 120_000, fetch: fetchImpl = fetch }: RecordOptions = {},
): Promise<Exchange> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();
  const elapsed = () => Math.round((performance.now() - start) * 10) / 10;

  try {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    });
    const ttfb = elapsed();
    const { chunks, end } = await readChunks(
      response.body,
      elapsed,
      controller.signal,
    );

    return {
      request: {
        method: request.method,
        url: redactUrl(request.url),
        headers: redactHeaders(Object.entries(request.headers)),
        body: redactBody(parseBody(request.body)),
      },
      response: {
        status: response.status,
        headers: redactHeaders(headerList(response.headers)),
        ttfb,
        chunks,
        end,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
