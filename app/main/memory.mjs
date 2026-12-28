// A memory is evidence about a reviewed test contract, not a copy of a VM.
// Identifiers and case numbers stay on the main host. Only current examples
// can enter the local planner, and only code + inputs enter a worker.
import { digest, requireThat } from "../shared/spec.mjs";

export function signature({ source, cases }) {
  const inputKeys = cases.map((c) => digest(c.input));
  const caseKeys = cases.map((c) => digest(c));
  return {
    inputKeys,
    caseKeys,
    sourceKey: digest(source),
    suiteKey: digest(caseKeys.toSorted()),
  };
}

function cleanResult(row) {
  // The main process computes pass. Never save stdout, free-form exceptions,
  // timeouts or other execution failures as facts for a future prompt.
  return (
    typeof row.pass === "boolean" &&
    (row.ok === true ||
      (row.ok === false &&
        typeof row.error === "string" &&
        /^(?:Key|Value|Index|Type|Name|Syntax|Attribute|ZeroDivision|Assertion)Error:/.test(
          row.error,
        )))
  );
}
const failed = (t) => t.rows.flatMap((r, i) => (r.pass ? [] : [i + 1]));

export function summarize(spec, tasks, answer) {
  if (
    !spec.memory ||
    spec.kind !== "verify" ||
    !(
      answer.status === "succeeded" ||
      ["no_match", "replay_mismatch"].includes(answer.reason)
    ) ||
    !tasks.every(
      (t) =>
        !t.error &&
        t.metrics?.reclaimed === true &&
        t.rows?.length === spec.cases.length &&
        t.rows.every(cleanResult),
    )
  )
    return null;
  const baseline = tasks.find((t) => t.phase === "baseline");
  const replay = tasks.find((t) => t.phase === "replay");
  const candidates = tasks.filter((t) => t.phase === "candidate");
  if (
    !baseline ||
    !failed(baseline).length ||
    candidates.length !== spec.candidates.length
  )
    return null;
  const winner = answer.winner ?? null;
  if (
    answer.status === "succeeded" &&
    (!winner ||
      replay?.offset !== winner ||
      replay.state !== "succeeded" ||
      failed(replay).length ||
      !candidates.some(
        (t) =>
          t.offset === winner && t.state === "succeeded" && !failed(t).length,
      ))
  )
    return null;
  const outcome = winner ? "verified" : answer.reason;
  const attempts = candidates.map((t) => ({
    patch: t.offset,
    failed: failed(t),
    ...(replay?.offset === t.offset && failed(replay).length
      ? { replayFailed: failed(replay) }
      : {}),
  }));
  const failedKeys = attempts
    .filter((a) => a.failed.length || a.replayFailed)
    .map((a) => digest(spec.candidates[a.patch - 1]));
  const verifiedKey = winner ? digest(spec.candidates[winner - 1]) : null;
  return {
    outcome,
    failed: failed(baseline),
    attempts,
    winner,
    failedKeys,
    verifiedKey,
  };
}

export async function remember(c, job, tasks, answer) {
  const evidence = summarize(job.spec, tasks, answer);
  if (!evidence) return;
  const { project, version, target } = job.spec.memory;
  const { sourceKey, suiteKey, inputKeys, caseKeys } = signature(job.spec);
  await c.query(
    `INSERT INTO aw_memory
     (job,project,version,target,source_key,suite_key,input_keys,case_keys,evidence,verified,remembered)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,(SELECT ended FROM aw_jobs WHERE id=$1))
     ON CONFLICT(job) DO NOTHING`,
    [
      job.id,
      project,
      version,
      target,
      sourceKey,
      suiteKey,
      inputKeys,
      caseKeys,
      JSON.stringify(evidence),
      !!evidence.winner,
    ],
  );
}

// Public fields are an allow-list. Internal digests are only used for matching.
export function publicEvidence({ outcome, failed, attempts, winner }) {
  return { outcome, failed, attempts, winner };
}
export function projectMatch(row, sig, parent) {
  const sameSource = row.source_key === sig.sourceKey;
  const exact = sameSource && row.suite_key === sig.suiteKey;
  const previous = row.case_keys;
  const overlapping = sig.caseKeys.filter((key) => previous.includes(key));
  if (
    !overlapping.length ||
    row.input_keys.some(
      (key, i) =>
        sig.inputKeys.includes(key) && !sig.caseKeys.includes(previous[i]),
    )
  )
    return null;
  // Translate old test numbers to the CURRENT suite. No obsolete examples.
  const translate = (list) => {
    const keys = new Set(list.map((n) => previous[n - 1]));
    return sig.caseKeys.flatMap((key, i) => (keys.has(key) ? [i + 1] : []));
  };
  const { outcome, failed, attempts, winner } = row.evidence;
  const failedHere = translate(failed);
  const tried = attempts
    .map((a) => ({
      patch: a.patch,
      failed: translate(a.failed),
      ...(a.replayFailed ? { replayFailed: translate(a.replayFailed) } : {}),
    }))
    .filter((a) => a.failed.length || a.replayFailed?.length);
  if (!exact && !failedHere.length && !tried.length) return null;
  return {
    id: row.job,
    at: row.remembered,
    parent: parent === row.job,
    exact,
    sameSource,
    overlap: overlapping.length,
    outcome,
    winner,
    failed: failedHere,
    attempts: tried,
    reusable: !!(exact && winner && !row.contradicted),
  };
}

export async function recall(c, query, pinned = null, priorCode = null) {
  const { project, version, target, parent } = query.memory;
  const sig = signature(query);
  // Both project boundaries and changed expectations are filtered BEFORE
  // ranking or limiting. Repeated runs of the same observation get one slot.
  // A pinned lookup revalidates the user's chosen links at submission time.
  // An exact match always has an overlapping failed baseline test. When the
  // ordered index supplies three different exact observations, only an
  // explicit parent can outrank them. Otherwise run the full scoped search.
  const { rows } = await c.query(
    `
    WITH head AS (
      SELECT job,evidence FROM aw_memory
      WHERE $9::uuid[] IS NULL AND enabled AND project=$1 AND version=$2 AND target=$3
        AND source_key=$6 AND suite_key=$7 AND remembered >= now()-interval '30 days'
      ORDER BY verified DESC,remembered DESC,job DESC LIMIT 12
    ), shortlist AS (
      SELECT CASE WHEN $9 IS NOT NULL THEN $9
        WHEN count(DISTINCT evidence)>=3 THEN array_append(array_agg(job),$8::uuid)
        ELSE NULL END AS ids FROM head
    ), candidates AS (
      SELECT m.* FROM aw_memory m WHERE m.job IN (SELECT unnest(ids) FROM shortlist)
      UNION ALL
      SELECT m.* FROM aw_memory m WHERE (SELECT ids IS NULL FROM shortlist)
        AND m.project=$1 AND m.version=$2 AND m.target=$3 AND m.enabled
        AND m.case_keys && $5::text[]
    ), eligible AS (
      SELECT m.*, coalesce(m.job=$8::uuid,false) AS direct,
        (m.source_key=$6 AND m.suite_key=$7) AS exact,
        (SELECT count(*) FROM unnest(m.case_keys) k WHERE k=ANY($5)) AS overlap
      FROM candidates m
      WHERE m.enabled AND m.remembered >= now()-interval '30 days'
        AND m.project=$1 AND m.version=$2 AND m.target=$3
        AND m.case_keys && $5::text[]
        AND ($9::uuid[] IS NULL OR m.job=ANY($9))
        AND EXISTS (
          SELECT FROM jsonb_array_elements_text(m.evidence->'failed') AS f(n)
            WHERE m.case_keys[f.n::int]=ANY($5)
          UNION ALL
          SELECT FROM jsonb_array_elements(m.evidence->'attempts') AS a(data)
            CROSS JOIN LATERAL jsonb_array_elements_text(
              (a.data->'failed') || coalesce(a.data->'replayFailed','[]'::jsonb)
            ) AS f(n) WHERE m.case_keys[f.n::int]=ANY($5))
        AND NOT EXISTS (
          SELECT FROM unnest(m.input_keys,m.case_keys) p(input_key,case_key)
          WHERE p.input_key=ANY($4::text[]) AND p.case_key<>ALL($5))
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY source_key,suite_key,evidence
        ORDER BY direct DESC,remembered DESC, job DESC) AS duplicate
      FROM eligible
    ), picked AS (
      SELECT * FROM ranked WHERE duplicate=1 OR $9 IS NOT NULL
      ORDER BY direct DESC,exact DESC,verified DESC,(source_key=$6) DESC,overlap DESC,remembered DESC,job DESC
      LIMIT 3
    )
    SELECT p.*, p.verified AND EXISTS (
      SELECT FROM aw_memory newer WHERE newer.project=$1 AND newer.version=$2
        AND newer.target=$3 AND newer.source_key=p.source_key AND newer.enabled
        AND newer.case_keys && $5 AND newer.remembered >= p.remembered
        AND (newer.evidence->'failedKeys') ? (p.evidence->>'verifiedKey')
    ) AS contradicted
    FROM picked p
    ORDER BY direct DESC,exact DESC,verified DESC,(source_key=$6) DESC,overlap DESC,remembered DESC,job DESC`,
    [
      project,
      version,
      target,
      sig.inputKeys,
      sig.caseKeys,
      sig.sourceKey,
      sig.suiteKey,
      parent ?? null,
      pinned,
    ],
  );
  const matches = rows
    .map((r) => projectMatch(r, sig, parent))
    .filter(Boolean)
    .slice(0, 3);
  // This request-local map stays on the controller. The JSON response never
  // needs a code digest. More recent observations supersede older failures.
  if (priorCode)
    for (const row of rows
      .filter((r) => r.exact)
      .sort((a, b) => b.remembered - a.remembered)) {
      for (const key of row.evidence.failedKeys)
        if (!priorCode.has(key)) priorCode.set(key, row.job);
      const key = row.evidence.verifiedKey;
      if (key && !priorCode.has(key)) priorCode.set(key, null);
    }
  if (pinned)
    requireThat(
      matches.length === pinned.length,
      "Memory changed. Recall again.",
      409,
    );
  return { matches, focus: focusCases(matches) };
}

export function focusCases(matches) {
  // A patch that fixed one case and broke another is more informative than
  // repeating the original example. Reserve room for both kinds of failure.
  const focus = new Set();
  for (const m of matches) {
    const retry = m.attempts.flatMap((a) => [
      ...(a.replayFailed ?? []),
      ...a.failed,
    ]);
    for (const n of [retry[0], m.failed[0], ...retry, ...m.failed]) {
      if (n) focus.add(n);
      if (focus.size >= 2) return [...focus];
    }
  }
  return [...focus];
}

export async function checkedLinks(c, spec) {
  const { parent, refs = [] } = spec.memory;
  const ids = [...new Set([...(parent ? [parent] : []), ...refs])];
  if (!ids.length) return null;
  requireThat(ids.length <= 3, "Invalid memory links");
  // Prevent a concurrent exclusion between eligibility check and linking.
  await c.query(
    "SELECT job FROM aw_memory WHERE job=ANY($1::uuid[]) ORDER BY job FOR SHARE",
    [ids],
  );
  return recall(c, spec, ids);
}

export async function patchForReview(c, query, id) {
  const { matches } = await recall(c, query, [id]);
  const match = matches.find((m) => m.id === id && m.reusable);
  requireThat(match, "No reusable patch", 409);
  const row = (
    await c.query(
      `SELECT j.spec->'candidates'->>($2::int) AS source,
    m.evidence->>'verifiedKey' AS original FROM aw_memory m JOIN aw_jobs j ON m.job=j.id
    WHERE j.id=$1 AND m.enabled AND m.verified`,
      [id, match.winner - 1],
    )
  ).rows[0];
  requireThat(
    row?.source && digest(row.source) === row.original,
    "No reusable patch",
    409,
  );
  return { id, source: row.source, reviewRequired: true };
}
