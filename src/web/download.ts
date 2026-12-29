/** Give the player a file. A page can't write one, but it can have a link to
 *  something in its memory (an "object URL"), and click on it. */
export function download(bytes: Uint8Array, name: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
