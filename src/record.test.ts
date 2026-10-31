import { describe, expect, it } from "vitest";
import { chunkBytes } from "./format.ts";
import { recordExchange, REDACTED, type RecordRequest } from "./record.ts";

const encoder = new TextEncoder();

const request: RecordRequest = {
  url: "http://localhost:3000/api/chat?key=secret&lang=ru",
  method: "POST",
  headers: { authorization: "Bearer secret", "content-type": "application/json" },
  body: '{"messages":[]}',
};

/** A fake fetch that streams the given chunks and, like real fetch, errors on abort. */
function fetchStreaming(chunks: Uint8Array[], { endStream = true } = {}) {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (endStream) controller.close();
        init?.signal?.addEventListener("abort", () =>
          controller.error(new DOMException("aborted", "AbortError")),
        );
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "x-api-key": "secret" },
    });
  }) as typeof fetch;
}

describe("recordExchange", () => {
  it("records every chunk with its bytes and the stream end", async () => {
    const chunks = [encoder.encode("data: na"), encoder.encode("ïve\n\n")];
    const exchange = await recordExchange(request, { fetch: fetchStreaming(chunks) });

    expect(exchange.response.status).toBe(200);
    expect(exchange.response.chunks.map(chunkBytes)).toEqual(chunks);
    expect(exchange.response.end.reason).toBe("complete");
    expect(exchange.response.ttfb).toBeGreaterThanOrEqual(0);
    expect(exchange.request.body).toEqual({ messages: [] });
  });

  it("redacts secrets in headers and the URL", async () => {
    const exchange = await recordExchange(request, { fetch: fetchStreaming([]) });

    expect(exchange.request.headers.authorization).toBe(REDACTED);
    expect(exchange.response.headers["x-api-key"]).toBe(REDACTED);
    const url = new URL(exchange.request.url);
    expect(url.searchParams.get("key")).toBe(REDACTED);
    expect(url.searchParams.get("lang")).toBe("ru");
  });

  it("redacts secret-looking fields of a JSON body, at every depth", async () => {
    const exchange = await recordExchange(
      {
        ...request,
        body: JSON.stringify({
          model: "x",
          api_key: "sk-secret",
          messages: [{ role: "user", content: "hi", keyboard_layout: "qwerty" }],
          auth: { nested_token: "tok", keep: "me" },
        }),
      },
      { fetch: fetchStreaming([]) },
    );

    expect(exchange.request.body).toEqual({
      model: "x",
      api_key: REDACTED,
      messages: [{ role: "user", content: "hi", keyboard_layout: "qwerty" }],
      auth: { nested_token: REDACTED, keep: "me" },
    });
  });

  it("redacts secret fields of a form body", async () => {
    const exchange = await recordExchange(
      {
        ...request,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials&client_secret=ABC&lang=ru",
      },
      { fetch: fetchStreaming([]) },
    );

    expect(exchange.request.body).toBe(
      `grant_type=client_credentials&client_secret=${REDACTED}&lang=ru`,
    );
  });

  it("redacts user:password in the URL and wider secret names", async () => {
    const exchange = await recordExchange(
      {
        ...request,
        url: "https://user:SuperSecret@api.example.com/v1?x-goog-key=k&id_token=t&sig=s",
        headers: { "x-auth-token": "secret" },
      },
      { fetch: fetchStreaming([]) },
    );

    const url = new URL(exchange.request.url);
    expect(url.username).toBe("REDACTED");
    expect(url.password).toBe("REDACTED");
    expect(url.searchParams.get("x-goog-key")).toBe(REDACTED);
    expect(url.searchParams.get("id_token")).toBe(REDACTED);
    expect(url.searchParams.get("sig")).toBe("s");
    expect(exchange.request.headers["x-auth-token"]).toBe(REDACTED);
  });

  it("redacts camelCase secret names in the body and the URL", async () => {
    const exchange = await recordExchange(
      {
        ...request,
        url: "http://localhost:3000/api/chat?accessToken=t&maxTokens=5",
        body: JSON.stringify({
          accessToken: "a",
          refreshToken: "r",
          clientSecret: "c",
          sessionId: "s",
          maxTokens: 100,
          tokenizer: "cl100k",
        }),
      },
      { fetch: fetchStreaming([]) },
    );

    const url = new URL(exchange.request.url);
    expect(url.searchParams.get("accessToken")).toBe(REDACTED);
    expect(url.searchParams.get("maxTokens")).toBe("5");
    expect(exchange.request.body).toEqual({
      accessToken: REDACTED,
      refreshToken: REDACTED,
      clientSecret: REDACTED,
      sessionId: REDACTED,
      maxTokens: 100,
      tokenizer: "cl100k",
    });
  });

  it("redacts bearer tokens and JWTs whatever their name", async () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln";
    const exchange = await recordExchange(
      {
        ...request,
        url: `http://localhost:3000/api/chat?jwt=${jwt}`,
        headers: { "x-user": jwt, "x-forwarded-for": "10.0.0.1" },
        body: JSON.stringify({
          user: { bearer: "Bearer abc.def" },
          ids: [jwt],
          messages: [{ role: "user", content: "Bearer bonds, explained" }],
        }),
      },
      { fetch: fetchStreaming([]) },
    );

    const url = new URL(exchange.request.url);
    expect(url.searchParams.get("jwt")).toBe(REDACTED);
    expect(exchange.request.headers["x-user"]).toBe(REDACTED);
    expect(exchange.request.headers["x-forwarded-for"]).toBe("10.0.0.1");
    expect(exchange.request.body).toEqual({
      user: { bearer: REDACTED },
      ids: [REDACTED],
      messages: [{ role: "user", content: "Bearer bonds, explained" }],
    });
  });

  it("redacts a bearer token in a form value", async () => {
    const exchange = await recordExchange(
      {
        ...request,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant=Bearer+abc&lang=ru",
      },
      { fetch: fetchStreaming([]) },
    );

    expect(exchange.request.body).toBe(`grant=${REDACTED}&lang=ru`);
  });

  it("redacts cookies both ways, whatever cookie holds the token", async () => {
    const withCookie = (async () =>
      new Response("", {
        headers: { "set-cookie": "authorization=Bearer%20abc; Path=/" },
      })) as typeof fetch;
    const exchange = await recordExchange(
      { ...request, headers: { cookie: "authorization=Bearer%20abc; theme=dark" } },
      { fetch: withCookie },
    );

    expect(exchange.request.headers.cookie).toBe(REDACTED);
    expect(exchange.response.headers["set-cookie"]).toBe(REDACTED);
  });

  it("marks a stream that never ends as a timeout and keeps what arrived", async () => {
    const exchange = await recordExchange(request, {
      fetch: fetchStreaming([encoder.encode("data: partial\n\n")], { endStream: false }),
      timeoutMs: 50,
    });

    expect(exchange.response.chunks).toHaveLength(1);
    expect(exchange.response.end.reason).toBe("timeout");
  });

  it("marks a broken connection as a network error", async () => {
    const failing = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("data: partial\n\n"));
            controller.error(new Error("socket hang up"));
          },
        }),
      )) as typeof fetch;
    const exchange = await recordExchange(request, { fetch: failing });

    expect(exchange.response.end).toMatchObject({
      reason: "network-error",
      error: "socket hang up",
    });
  });
});
