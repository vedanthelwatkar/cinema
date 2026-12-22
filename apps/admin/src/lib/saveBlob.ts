/** Hand a downloaded blob to the browser as a file (private PDFs: company documents, certificates). */
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // Later, not now: Firefox and Safari abort a download whose URL is revoked straight away.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
