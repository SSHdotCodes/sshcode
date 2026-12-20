/** React Native's Response cannot serialize URI-based FormData. Pull the chosen
 * files one at a time as the encrypted HTTP stream grants upload credit. */
export function previewUpload(
  files: readonly Pick<File, "name" | "type" | "stream">[],
  boundary: string,
) {
  const encode = new TextEncoder();
  let index = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (reader) {
          const part = await reader.read();
          if (!part.done) return controller.enqueue(part.value);
          reader.releaseLock();
          reader = undefined;
          controller.enqueue(encode.encode("\r\n"));
          return;
        }
        const file = files[index++];
        if (!file) {
          controller.enqueue(encode.encode(`--${boundary}--\r\n`));
          controller.close();
          return;
        }
        const name = file.name.replace(/[\r\n"\\/]/gu, "_");
        const type = file.type.replace(/[\r\n]/gu, "");
        reader = file.stream().getReader();
        controller.enqueue(
          encode.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`,
          ),
        );
      },
      cancel: () => reader?.cancel(),
    },
    { highWaterMark: 0 },
  );
  return { headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, body };
}
