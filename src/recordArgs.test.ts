import { describe, expect, it } from "vitest";
import { parseRecordArgs } from "./recordArgs.ts";

const URL = "http://localhost:3000/api/chat";
const BODY = '{"messages":[{"role":"user","content":"Hello"}]}';

// Commands as the shell hands them over: already split into words, quotes removed.
describe("parseRecordArgs", () => {
  it("takes a Chrome 'Copy as cURL' command as is", () => {
    const args = [
      "--out", "fixtures/chat.json",
      "curl", URL,
      "-H", "accept: */*",
      "-H", "content-type: application/json",
      "-b", "session=abc",
      "-H", "origin: http://localhost:3000",
      "--data-raw", BODY,
    ];

    expect(parseRecordArgs(args)).toEqual({
      out: "fixtures/chat.json",
      request: {
        url: URL,
        method: "POST",
        headers: {
          accept: "*/*",
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: "session=abc",
        },
        body: BODY,
      },
    });
  });

  it.each([
    ["Firefox", ["curl", URL, "-X", "POST", "-H", "Content-Type: application/json", "--data-raw", BODY]],
    ["Safari", ["curl", URL, "-X", "POST", "-H", "Content-Type: application/json", "--data-binary", BODY]],
    ["Charles", ["curl", "-H", "Content-Type: application/json", "--data-binary", BODY, "--compressed", URL]],
    ["Proxyman", ["curl", URL, "-X", "POST", "-H", "Host: localhost:3000", "-H", "Connection: keep-alive", "-H", "Content-Type: application/json", "--data-raw", BODY, "--proxy", "http://localhost:9090"]],
    ["Postman", ["curl", "--location", URL, "--header", "Content-Type: application/json", "--data", BODY]],
    ["Insomnia", ["curl", "--request", "POST", "--url", URL, "--header", "content-type: application/json", "--data", BODY]],
    ["hand-written", [URL, "-N", "-d", BODY]],
    ["own-flag", [URL, "--method", "POST", "--body", BODY]],
  ])("reads a %s command", (_, args) => {
    const { request } = parseRecordArgs(["-o", "out.json", ...args]);

    expect(request).toMatchObject({ url: URL, method: "POST", body: BODY });
    expect(request.headers["content-type"]).toBe("application/json");
  });

  it("sends GET when there is no body", () => {
    const { request } = parseRecordArgs(["-o", "out.json", "curl", URL]);

    expect(request).toEqual({ url: URL, method: "GET", headers: {} });
  });

  it("drops headers that fetch sets itself", () => {
    const { request } = parseRecordArgs([
      "-o", "out.json", URL,
      "-H", "Host: localhost:3000",
      "-H", "Content-Length: 42",
      "-H", "Connection: keep-alive",
      "-H", "Keep-Alive: timeout=5",
      "-H", "Accept: */*",
    ]);

    expect(request.headers).toEqual({ accept: "*/*" });
  });

  it("reports a second URL, the usual sign of an unquoted header", () => {
    // -H content-type: application/json, without quotes
    const args = ["-o", "out.json", URL, "-H", "content-type:", "application/json"];

    expect(() => parseRecordArgs(args)).toThrow("Expected one URL, got 2");
  });

  it("shows usage without --out", () => {
    expect(() => parseRecordArgs([URL])).toThrow("Usage:");
  });

  it.each([
    ["-d", "@body.json"],
    ["--data-binary", "@body.json"],
  ])("refuses %s @file: curl would read the file, record would send it literally", (flag, value) => {
    expect(() => parseRecordArgs(["-o", "out.json", URL, flag, value])).toThrow("@file is not supported");
  });

  it("keeps a --data-raw body that starts with @, as curl does", () => {
    const { request } = parseRecordArgs(["-o", "out.json", URL, "--data-raw", "@hello"]);

    expect(request.body).toBe("@hello");
  });
});
