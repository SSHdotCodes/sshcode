import { expect, it } from "vite-plus/test";
import { previewUpload } from "./preview-stream-upload";

it("streams the phone's selected files as multipart data, including an empty cancellation", async () => {
  const files = [
    new File(["a"], "first.txt", { type: "text/plain" }),
    new File([new Uint8Array([0, 255])], "second.bin", { type: "application/octet-stream" }),
  ];
  const read = (selected: File[]) => {
    const { headers, body } = previewUpload(selected, "fixture-boundary");
    return new Response(body, { headers }).formData();
  };
  const parts = (await read(files)).getAll("file").map((part: unknown) => {
    if (!(part instanceof File)) throw new Error("Expected a file part");
    return part;
  });
  expect(parts.map((part) => part.name)).toEqual(["first.txt", "second.bin"]);
  expect(await parts[0]!.text()).toBe("a");
  expect(new Uint8Array(await parts[1]!.arrayBuffer())).toEqual(new Uint8Array([0, 255]));
  expect((await read([])).getAll("file")).toEqual([]);
});
