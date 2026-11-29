// A pass-through byte stream that reports how much has gone through, so a
// large copy-in can show progress without being buffered (S-02). The reader's
// backpressure is kept: nothing is pulled until the consumer asks for more.
export function countBytes(
  src: ReadableStream<Uint8Array>,
  everyBytes: number,
  onProgress: (sent: number) => void,
): ReadableStream<Uint8Array> {
  const reader = src.getReader();
  let sent = 0, next = Math.max(1, everyBytes);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { controller.close(); return; }
      if (value?.length) {
        sent += value.byteLength;
        if (sent >= next) {
          onProgress(sent);
          next = sent + Math.max(1, everyBytes);
        }
        controller.enqueue(value);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}
