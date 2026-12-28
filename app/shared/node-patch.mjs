import { reclaimedLedger } from "./node-ledger.mjs";
import { requireThat, digest } from "./input.mjs";
import { projectDecision, projectPath } from "./node-project.mjs";

// Two verified v1 guest builds predate workspaceDigest. Their project
// key binds the complete workspace and the original guest image. This
// compatibility path is exclusive to reads of completed v1 reviews.
const legacyImage =
  "docker.io/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";
const legacyHarnesses = [
  "1525fcbd0446a4608f07b453cbcff728d74d01ed52842232d6abfa7fb960cfe9",
  "5915b4a8487822253a7776baf01d5f2d7c4b3d9fcf52b28c627888909d4a0cc6",
];
function v1Archive(job) {
  const { routing, spec } = job;
  if (
    routing?.abi !== "node-test-v1" ||
    spec.project.packages ||
    spec.project.reviewTest ||
    spec.project.regression?.also
  )
    return;
  const expected = new Map();
  return ({ memoryMiB: memory, projectKey }, workspace) => {
    if (!expected.has(memory))
      expected.set(
        memory,
        legacyHarnesses.map((harness) =>
          digest({
            abi: "node-test-v1",
            image: legacyImage,
            harness,
            memory,
            workspace,
          }),
        ),
      );
    return expected.get(memory).includes(projectKey);
  };
}

export function canDownloadPatch(job) {
  const { spec, status, summary, tasks } = job;
  if (
    spec?.runtime !== "node" ||
    spec.mode === "suite" ||
    status !== "succeeded" ||
    summary?.status !== "succeeded" ||
    !reclaimedLedger(job)
  )
    return false;
  return (
    digest(projectDecision(spec, tasks, v1Archive(job))) === digest(summary)
  );
}

// A single exact changed span per editable file, with up to three lines of
// context. Preserve CRLFs, whitespace and the absence of a final newline.
const lines = (s) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const line = (p, s) =>
  p + s + (s.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
export function projectPatch(spec, winner) {
  const candidate = spec.candidates[winner - 1];
  requireThat(spec.runtime === "node" && candidate, "Unknown Node patch");
  return candidate.files
    .map((f) => {
      const path = projectPath(f.path);
      requireThat(
        spec.project.editable.includes(path),
        "Unexpected patch path",
      );
      const source = spec.project.files.find((o) => o.path === path);
      requireThat(source && source.content !== f.content, "Unchanged source");
      const a = lines(source.content),
        b = lines(f.content);
      let i = 0,
        j = 0;
      while (i < a.length && a[i] === b[i]) i++;
      while (
        i + j < Math.min(a.length, b.length) &&
        a.at(-1 - j) === b.at(-1 - j)
      )
        j++;
      const start = Math.max(0, i - 3),
        tail = Math.min(j, 3);
      const count = (n) => n - j - start + tail;
      return (
        "diff --git a/" +
        path +
        " b/" +
        path +
        "\n--- a/" +
        path +
        "\n+++ b/" +
        path +
        "\n@@ -" +
        (start + 1) +
        "," +
        count(a.length) +
        " +" +
        (start + 1) +
        "," +
        count(b.length) +
        " @@\n" +
        a
          .slice(start, i)
          .map((l) => line(" ", l))
          .join("") +
        a
          .slice(i, a.length - j)
          .map((l) => line("-", l))
          .join("") +
        b
          .slice(i, b.length - j)
          .map((l) => line("+", l))
          .join("") +
        a
          .slice(a.length - j, a.length - j + tail)
          .map((l) => line(" ", l))
          .join("")
      );
    })
    .join("");
}
