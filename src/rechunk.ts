/**
 * Re-cuts a byte stream into chunks of exactly `size` bytes, the last one
 * shorter, the way a slow network might deliver it. Use it on a live
 * response: `response.body.pipeThrough(rechunk(7))`.
 */
export function rechunk(size: number): TransformStream<Uint8Array, Uint8Array> {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`rechunk: size must be a whole number of bytes, 1 or more, got ${size}`);
  }

  // Bytes after the last full chunk wait for the next piece of the stream.
  let pending = new Uint8Array(0);
  return new TransformStream({
    transform(piece, controller) {
      const bytes = new Uint8Array(pending.length + piece.length);
      bytes.set(pending);
      bytes.set(piece, pending.length);
      let offset = 0;
      for (; offset + size <= bytes.length; offset += size) {
        controller.enqueue(bytes.slice(offset, offset + size));
      }
      pending = bytes.slice(offset);
    },
    flush(controller) {
      if (pending.length > 0) controller.enqueue(pending);
    },
  });
}
