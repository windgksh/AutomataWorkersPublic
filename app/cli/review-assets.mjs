// The client exposes a short fixed list of local files, never a directory.
// Do not proxy any of the operator console's navigation or management routes.
import { readFileSync } from "node:fs";
import { webAssets } from "../main/assets.mjs";

let cache;
export function reviewAssets() {
  if (cache) return cache;
  const shared = webAssets();
  const files = new Map();
  for (const url of [
    "/logo.svg",
    "/icons.mjs",
    "/strings.mjs",
    "/manrope.woff2",
    "/jetbrains-mono.woff2",
    "/manrope.txt",
    "/jetbrains-mono.txt",
    "/lucide.txt",
  ]) {
    const item = shared.get(url);
    if (!item) throw Error("Missing workspace asset " + url);
    files.set(url, item);
  }
  for (const [path, type] of [
    ["/review.html", "text/html"],
    ["/review.css", "text/css"],
    ["/review.mjs", "text/javascript"],
    ["/review-ui.mjs", "text/javascript"],
    ["/review-model.mjs", "text/javascript"],
    ["/review-panel.mjs", "text/javascript"],
  ]) {
    files.set(path === "/review.html" ? "/" : path, [
      type,
      readFileSync(new URL("../web" + path, import.meta.url)),
    ]);
  }
  cache = files;
  return files;
}
