// The direct proof and the distributed campaign use identical scratch files.
import { readFileSync } from "node:fs";
import { validate } from "../shared/spec.mjs";

export function scratchCheck() {
  const path = "scratch.test.mjs";
  return {
    path,
    content: readFileSync(
      new URL("../../examples/node/" + path, import.meta.url),
      "utf8",
    ),
    expected: 2,
  };
}

export function controlSpecs(base, content) {
  // Both runs refer to the same selected package and application metadata.
  // The two probes are our own files, not upstream test cases.
  const { repository, commit, packages, files } = base.project;
  const probes = ["first.test.mjs", "second.test.mjs"].map((path) => ({
    path,
    content,
  }));
  return [2, 1].map((filesPerVm) =>
    validate({
      name: "Automata · temporary file control",
      kind: "verify",
      runtime: "node",
      mode: "suite",
      provision: "snapshot",
      project: {
        repository,
        commit,
        testsAt: commit,
        ...(packages ? { packages } : {}),
        editable: [],
        files: [files.find((f) => f.path === "package.json"), ...probes],
      },
      cases: probes.map((f) => ({ input: f.path, expected: 2 })),
      candidates: [],
      filesPerVm,
    }),
  );
}
