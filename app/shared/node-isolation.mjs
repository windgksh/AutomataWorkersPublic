// Compare immutable read-only suites. A successful second run cannot
// replace a failed job or release a patch. Only the batch width changes.
import { digest, requireThat, validate } from "./spec.mjs";
import { uuid } from "./wire.mjs";
import { reclaimedLedger } from "./node-ledger.mjs";
import { isolatedSuiteRows } from "./node-project.mjs";

function measurements(job) {
  const { spec, tasks } = job;
  if (
    !job.ended ||
    spec.runtime !== "node" ||
    spec.mode !== "suite" ||
    !["succeeded", "failed"].includes(job.status) ||
    !reclaimedLedger(job)
  )
    return;
  const rows = isolatedSuiteRows(spec, tasks);
  if (!rows) return;
  let passed = 0,
    expected = 0;
  const identities = [];
  for (const [i, row] of rows.entries()) {
    const f = spec.cases[i],
      v = row.value;
    if (
      !row.ok ||
      !v ||
      v.tests !== f.expected ||
      !["failed", "passed"].includes(v.status) ||
      v.skipped ||
      v.cancelled ||
      v.todo ||
      (v.status === "passed") !== (v.failed === 0)
    )
      return;
    identities.push([v.file, v.identities]);
    passed += v.passed;
    expected += v.tests;
  }
  if ((job.status === "succeeded") !== (passed === expected)) return;
  return { passed, expected, identities: digest(identities) };
}
export function isolationSource(job) {
  if (
    job.status !== "failed" ||
    job.spec?.mode !== "suite" ||
    !(job.spec.filesPerVm > 1) ||
    !uuid(job.id)
  )
    return;
  const m = measurements(job);
  if (!m || m.passed >= m.expected) return;
  return {
    id: job.id,
    filesPerVm: job.spec.filesPerVm,
    ...m,
    input: digest({ ...job.spec, filesPerVm: 1 }),
  };
}
export function isolationRequest(job) {
  const source = isolationSource(job);
  requireThat(
    source,
    "Choose a reclaimed failing multi-file suite with complete test counts",
    409,
  );
  return { spec: validate({ ...job.spec, filesPerVm: 1 }), source };
}
export function submissionDigest(spec, source) {
  return source ? digest({ isolate: source.id, spec }) : digest(spec);
}
export function isolationComparison(job) {
  const from = job.routing?.isolation;
  if (!from || !uuid(from.id) || job.spec.mode !== "suite") return;
  const base = {
    source: from.id,
    filesPerVm: from.filesPerVm,
    previous: from.passed,
    expected: from.expected,
  };
  if (!job.ended) return { ...base, state: "running" };
  const current = measurements(job);
  if (
    !current ||
    from.input !== digest(job.spec) ||
    current.identities !== from.identities ||
    from.expected !== current.expected ||
    job.spec.filesPerVm !== 1
  )
    return { ...base, state: "incomparable" };
  const state =
    job.status === "succeeded" && current.passed === current.expected
      ? "passed_separately"
      : "still_failing";
  return { ...base, state, passed: current.passed };
}
