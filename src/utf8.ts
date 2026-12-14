// Text decoding with no host APIs: React Native's Hermes has no TextDecoder
// to rely on, and these run there without polyfills.

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const SEXTETS = new Map([...BASE64].map((char, i) => [char, i]));

/** Bytes of a base64 string; the padding may be there or not. */
export function base64Bytes(base64: string): Uint8Array {
  const clean = base64.replace(/[=\s]/g, "");
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let count = 0;
  let at = 0;
  for (const char of clean) {
    const sextet = SEXTETS.get(char);
    if (sextet === undefined) throw new SyntaxError(`Invalid base64 character "${char}"`);
    bits = (bits << 6) | sextet;
    count += 6;
    if (count >= 8) {
      count -= 8;
      bytes[at++] = (bits >> count) & 0xff;
    }
  }
  return bytes;
}

/**
 * A streaming UTF-8 decoder that matches `new TextDecoder()` with
 * `{ stream: true }`: a character cut between chunks is held until the rest
 * arrives, and a broken sequence turns into U+FFFD the way the standard says.
 */
export function utf8Decoder() {
  let codePoint = 0;
  let needed = 0;
  let seen = 0;
  let lower = 0x80;
  let upper = 0xbf;

  return {
    /** Text of the next bytes; `stream: false` ends the stream and flushes. */
    decode(bytes: Uint8Array, { stream = true } = {}): string {
      let out = "";
      const emit = (cp: number) => {
        out += String.fromCodePoint(cp);
      };
      for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i];
        if (needed === 0) {
          if (byte <= 0x7f) emit(byte);
          else if (byte >= 0xc2 && byte <= 0xdf) {
            needed = 1;
            codePoint = byte & 0x1f;
          } else if (byte >= 0xe0 && byte <= 0xef) {
            if (byte === 0xe0) lower = 0xa0;
            if (byte === 0xed) upper = 0x9f;
            needed = 2;
            codePoint = byte & 0xf;
          } else if (byte >= 0xf0 && byte <= 0xf4) {
            if (byte === 0xf0) lower = 0x90;
            if (byte === 0xf4) upper = 0x8f;
            needed = 3;
            codePoint = byte & 0x7;
          } else emit(0xfffd);
          continue;
        }
        if (byte < lower || byte > upper) {
          // The sequence is broken: one U+FFFD for it, and this byte starts afresh.
          codePoint = needed = seen = 0;
          lower = 0x80;
          upper = 0xbf;
          emit(0xfffd);
          i--;
          continue;
        }
        lower = 0x80;
        upper = 0xbf;
        codePoint = (codePoint << 6) | (byte & 0x3f);
        if (++seen === needed) {
          emit(codePoint);
          codePoint = needed = seen = 0;
        }
      }
      if (!stream && needed !== 0) {
        codePoint = needed = seen = 0;
        lower = 0x80;
        upper = 0xbf;
        emit(0xfffd);
      }
      return out;
    },
  };
}
