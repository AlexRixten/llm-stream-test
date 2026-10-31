import type { RecordedResponse } from "./format.ts";

const UNSENT = 0;
const OPENED = 1;
const HEADERS_RECEIVED = 2;
const LOADING = 3;
const DONE = 4;

type EventType =
  | "readystatechange"
  | "loadstart"
  | "progress"
  | "load"
  | "error"
  | "timeout"
  | "abort"
  | "loadend";

export type XhrEvent = {
  type: EventType;
  target: ReplayXhr;
  currentTarget: ReplayXhr;
  loaded: number;
  total: number;
  lengthComputable: boolean;
};

type Listener = (this: ReplayXhr, event: XhrEvent) => unknown;

/**
 * Turns of the event loop, one per call. A real XHR fires each chunk's events
 * in a task of their own, after every pending promise has settled. A
 * MessageChannel hop is such a task, and far cheaper than setImmediate.
 */
function eventLoopTurns() {
  const { port1, port2 } = new MessageChannel();
  let wake = () => {};
  port1.onmessage = () => wake();
  return {
    next: () =>
      new Promise<void>((resolve) => {
        wake = resolve;
        port2.postMessage(null);
      }),
    // An open port keeps the process alive.
    close: () => port1.close(),
  };
}

/**
 * Just enough of XMLHttpRequest to replay a recorded response in the given
 * pieces. After each piece responseText grows, then readystatechange and
 * progress fire; at the end load, error or timeout, as the recording ended.
 * This is the order of browsers and React Native. Like them, it decodes text
 * across pieces: a character cut in two arrives whole with the next piece.
 */
export class ReplayXhr {
  readonly UNSENT = UNSENT;
  readonly OPENED = OPENED;
  readonly HEADERS_RECEIVED = HEADERS_RECEIVED;
  readonly LOADING = LOADING;
  readonly DONE = DONE;

  readyState = UNSENT;
  status = 0;
  responseText = "";
  responseType = "";
  timeout = 0;
  withCredentials = false;

  onreadystatechange: Listener | null = null;
  onloadstart: Listener | null = null;
  onprogress: Listener | null = null;
  onload: Listener | null = null;
  onerror: Listener | null = null;
  ontimeout: Listener | null = null;
  onabort: Listener | null = null;
  onloadend: Listener | null = null;

  /** What the code asked for: lets a test check the request too. */
  readonly request = {
    method: "",
    url: "",
    headers: {} as Record<string, string>,
    body: undefined as unknown,
  };
  /** Errors thrown by the code's handlers. A browser only logs them and goes on, so does the replay. */
  readonly handlerErrors: { type: EventType; error: unknown }[] = [];
  /** Settles once the replay has fired its last event. */
  readonly finished: Promise<void>;

  #pieces: Uint8Array[];
  #response: RecordedResponse;
  #onStep: (step: string) => void;
  #listeners = new Map<string, Listener[]>();
  #handlerJobs: Promise<unknown>[] = [];
  #total = 0;
  #loaded = 0;
  #sent = false;
  #aborted = false;
  #finish = () => {};

  /** `onStep` hears each step of the replay, e.g. "the response had ended". */
  constructor(
    pieces: Uint8Array[],
    response: RecordedResponse,
    onStep: (step: string) => void = () => {},
  ) {
    this.#pieces = pieces;
    this.#response = response;
    this.#onStep = onStep;
    const length = Number(response.headers["content-length"]);
    if (Number.isFinite(length) && length > 0) this.#total = length;
    this.finished = new Promise((resolve) => (this.#finish = resolve));
  }

  /** Settles when every handler promise the replay has started has settled. */
  get handlersSettled(): Promise<unknown> {
    return Promise.all(this.#handlerJobs);
  }

  get sent(): boolean {
    return this.#sent;
  }

  get response(): string {
    return this.responseText;
  }

  open(method: string, url: string | URL): void {
    this.request.method = method;
    this.request.url = String(url);
    this.#setState(OPENED);
  }

  setRequestHeader(name: string, value: string): void {
    this.request.headers[name.toLowerCase()] = value;
  }

  send(body?: unknown): void {
    if (this.readyState !== OPENED || this.#sent) {
      throw new Error("ReplayXhr: call open() and then send() once");
    }
    if (this.responseType !== "" && this.responseType !== "text") {
      throw new Error(`ReplayXhr: replays text, so responseType must be "" or "text", got "${this.responseType}"`);
    }
    this.request.body = body;
    this.#sent = true;
    this.#onStep("the response was arriving");
    this.#fire("loadstart");
    void this.#replay();
  }

  abort(): void {
    if (!this.#sent || this.#aborted || this.readyState === DONE) return;
    this.#aborted = true;
    this.#onStep("the code had aborted the request");
    this.#setState(DONE);
    this.#fire("abort");
    this.#fire("loadend");
    this.readyState = UNSENT;
    this.#finish();
  }

  getResponseHeader(name: string): string | null {
    if (this.readyState < HEADERS_RECEIVED) return null;
    const wanted = name.toLowerCase();
    const found = Object.entries(this.#response.headers).find(
      ([key]) => key.toLowerCase() === wanted,
    );
    return found?.[1] ?? null;
  }

  getAllResponseHeaders(): string {
    if (this.readyState < HEADERS_RECEIVED) return "";
    return Object.entries(this.#response.headers)
      .map(([key, value]) => `${key.toLowerCase()}: ${value}\r\n`)
      .join("");
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.#listeners.set(
      type,
      (this.#listeners.get(type) ?? []).filter((added) => added !== listener),
    );
  }

  async #replay(): Promise<void> {
    const decoder = new TextDecoder();
    const { status, end } = this.#response;
    const turns = eventLoopTurns();
    try {
      await turns.next();
      if (this.#aborted) return;
      this.status = status;
      this.#setState(HEADERS_RECEIVED);

      for (const piece of this.#pieces) {
        await turns.next();
        if (this.#aborted) return;
        this.#onStep("the response was arriving");
        this.responseText += decoder.decode(piece, { stream: true });
        this.#loaded += piece.length;
        this.#setState(LOADING);
        this.#fire("progress");
      }

      await turns.next();
      if (this.#aborted) return;
      this.#onStep("the response had ended");
      this.responseText += decoder.decode();
      this.#setState(DONE);
      this.#fire(end.reason === "complete" ? "load" : end.reason === "timeout" ? "timeout" : "error");
      this.#fire("loadend");
      this.#finish();
    } catch (error) {
      // A replay never throws through: the code under test must see a finished XHR.
      this.handlerErrors.push({ type: "error", error });
      this.#finish();
    } finally {
      turns.close();
    }
  }

  #setState(state: number): void {
    this.readyState = state;
    this.#fire("readystatechange");
  }

  #fire(type: EventType): void {
    const event: XhrEvent = {
      type,
      target: this,
      currentTarget: this,
      loaded: this.#loaded,
      total: this.#total,
      lengthComputable: this.#total > 0,
    };
    const handler = this[`on${type}` as const];
    const listeners = [...(handler ? [handler] : []), ...(this.#listeners.get(type) ?? [])];
    for (const listener of listeners) {
      try {
        const result = listener.call(this, event);
        if (result instanceof Promise) {
          // Tracked, so handlersSettled can wait for a rejection in a later macrotask.
          this.#handlerJobs.push(
            result.then(
              () => {},
              (error: unknown) => this.handlerErrors.push({ type, error }),
            ),
          );
        }
      } catch (error) {
        this.handlerErrors.push({ type, error });
      }
    }
  }
}
