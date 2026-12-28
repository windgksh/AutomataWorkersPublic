// Times are leases from one PostgreSQL clock. Lane placement is visual,
// never a claim about physical CPU numbers or VM residency.
export function lanes(rows, host, capacity) {
  const end = Array(capacity).fill(0);
  return rows
    .map((r, i) => ({ ...r, i }))
    .filter((r) => r.worker === host)
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((r) => {
      const lane = end.findIndex((ms) => ms <= r.start);
      if (lane === -1 || r.start >= r.end)
        throw Error("Invalid worker overlap");
      end[lane] = r.end;
      return { ...r, lane };
    });
}
export function at(wave, time) {
  const current = { active: [0, 0], reclaimed: 0, finished: 0, waiting: 0 };
  for (const r of wave.rows) {
    if (r.start <= time && time < r.end)
      current.active[r.worker === "worker-1" ? 0 : 1]++;
    if (r.created <= time && time < r.start) current.waiting++;
    if (r.reclaimed <= time) current.reclaimed++;
    if (r.ended <= time) current.finished++;
  }
  return current;
}
export function medianRun(waves, cohort) {
  const selected = waves
    .filter((w) => w.cohort === cohort)
    .sort((a, b) => a.summary.elapsedMs - b.summary.elapsedMs);
  return selected[Math.floor((selected.length - 1) / 2)];
}
export function selectRows(data, wave, term, filter) {
  const text = term.toLowerCase().trim();
  return data.inputs
    .map((p, i) => ({ ...p, i, ...wave.rows[i] }))
    .filter(
      (p) =>
        (!text ||
          p.repo.toLowerCase().includes(text) ||
          p.commit.startsWith(text)) &&
        (filter === "all" ||
          (filter === "failed" ? p.misses.length > 0 : p.misses.length === 0)),
    )
    .sort((a, b) => b.misses.length - a.misses.length || a.start - b.start);
}
export function github(repo, sha, file) {
  return (
    "https://github.com/" +
    repo +
    (file ? "/blob/" : "/commit/") +
    sha +
    (file ? "/" + file.split("/").map(encodeURIComponent).join("/") : "")
  );
}
