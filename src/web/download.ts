/** Give the player a file. A page can't write one, but it can have a link to
 *  something in its memory (an "object URL"), and click on it.
 *  プレイヤーにファイルを渡す。ページはファイルを直接書き込めないが、メモリ上の
 *  データを指すリンク（オブジェクト URL）を作り、それをクリックすることは
 *  できる。 */
export function download(data: Uint8Array | Blob, name: string): void {
  const a = document.createElement("a");
  const file = data instanceof Blob ? data : new Blob([data as BlobPart], { type: "application/octet-stream" });
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
  // The browser reads it after this function has returned, and a video takes a
  // while. The link keeps the data alive until then.
  // ブラウザがデータを読むのはこの関数が終わった後で、動画では時間がかかる。それま
  // では、リンクがあることでデータが保持される。
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}
