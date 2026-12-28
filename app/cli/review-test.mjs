import { basename } from "node:path";
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  readFileSync,
} from "node:fs";
import { validate, requireThat } from "../shared/spec.mjs";
import { integer, text } from "../shared/input.mjs";
import { projectPath } from "../shared/node-project.mjs";

// Only an explicit local CLI option selects a file. Remote manifests and
// proposed patches cannot ask the operator to upload arbitrary files.
export const reviewOptions = {
  "review-test": { type: "string" },
  "review-count": { type: "string" },
  "review-failure": { type: "string" },
};
export function reviewerTest(o) {
  const filename = o["review-test"];
  const count = o["review-count"];
  const failure = o["review-failure"];
  if ([filename, count, failure].every((x) => x === undefined)) return null;
  requireThat(
    typeof filename === "string" && /\.test\.[mc]?js$/.test(filename),
    "Choose a .test.js, .test.cjs or .test.mjs reviewer file",
  );
  const path = projectPath(basename(filename));
  requireThat(
    typeof count === "string" && /^[1-9][0-9]{0,4}$/.test(count),
    "Provide --review-count for the reviewer file",
  );
  const expected = integer(Number(count), 1, 10000, "test count");
  if (failure !== undefined) text(failure, 200, "review failure");
  const fd = openSync(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    requireThat(
      info.isFile() && info.size <= 128 * 1024,
      "Expected a small regular reviewer test",
    );
    const content = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(readFileSync(fd));
    text(content, 128 * 1024, "reviewer test");
    return { path, expected, content, failure };
  } finally {
    closeSync(fd);
  }
}
export function withReviewerTest(spec, check, width) {
  if (!check) return spec;
  requireThat(
    spec.runtime === "node" && spec.mode !== "suite",
    "Extra tests require a patch review",
  );
  const { path, content, expected, failure } = check;
  const p = spec.project,
    regression = p.regression;
  return validate({
    ...spec,
    project: {
      ...p,
      reviewTest: path,
      files: [...p.files, { path, content }],
      regression:
        failure === undefined
          ? regression
          : {
              ...regression,
              also: [...(regression.also ?? []), { path, includes: failure }],
            },
    },
    cases: [...spec.cases, { input: path, expected }],
    filesPerVm:
      width ??
      (spec.filesPerVm === spec.cases.length
        ? spec.cases.length + 1
        : spec.filesPerVm),
  });
}
