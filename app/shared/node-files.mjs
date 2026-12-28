import { gunzipSync } from "node:zlib";
import { requireThat, keys, text, isObject } from "./input.mjs";

export function projectPath(s, allowText = false) {
  requireThat(
    typeof s === "string" &&
      s.length <= 160 &&
      s
        .split("/")
        .every(
          (part) =>
            /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,78}$/.test(part) &&
            part.toLowerCase() !== "node_modules",
        ) &&
      (/\.(?:[mc]?js|json)$/.test(s) || (allowText && s.endsWith(".txt"))),
    "Invalid project path",
  );
  return s;
}
export const fixtureMax = 1024 * 1024;
export function canPack(path) {
  return /\.(?:txt|json)$/.test(path) && !/(?:^|\/)package\.json$/.test(path);
}
export function fileList(files, max, suite = false) {
  let expanded = 0;
  requireThat(
    Array.isArray(files) && files.length && files.length <= max,
    "Unexpected project file count",
  );
  const seen = new Set();
  return files
    .map((f) => {
      requireThat(isObject(f), "Invalid project file");
      keys(
        f,
        suite
          ? ["path", "content", "encoding", "executable"]
          : ["path", "content"],
      );
      const path = projectPath(f.path, suite);
      requireThat(!seen.has(path), "Duplicate project file");
      seen.add(path);
      if (f.encoding !== undefined) {
        requireThat(
          f.encoding === "gzip-base64" &&
            canPack(path) &&
            f.executable === undefined,
          "Unsupported fixture encoding",
        );
        const content = text(f.content, 384 * 1024, "compressed fixture");
        const bytes = Buffer.from(content, "base64");
        requireThat(
          bytes.toString("base64") === content,
          "Invalid fixture encoding",
        );
        let plain;
        try {
          plain = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(gunzipSync(bytes, { maxOutputLength: fixtureMax }));
        } catch {}
        text(plain, fixtureMax, "compressed fixture data");
        expanded += Buffer.byteLength(plain);
        requireThat(expanded <= 2 * fixtureMax, "Expanded fixtures too large");
        return { path, content, encoding: f.encoding };
      }
      const content = text(f.content, 128 * 1024, "file content");
      if (f.executable !== undefined) {
        requireThat(
          f.executable === true &&
            /\.[mc]?js$/.test(path) &&
            /^#!\/usr\/bin\/env node\r?\n/.test(content),
          "Expected an executable Node CLI",
        );
        return { path, content, executable: true };
      }
      return { path, content };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
