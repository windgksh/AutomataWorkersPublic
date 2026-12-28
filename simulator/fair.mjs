// Deterministic slot accounting only. This script has no network or VM calls.
import { schedule } from "../app/main/scheduler.mjs";
import { pathToFileURL } from "node:url";
const jobs = ["A", "B", "C", "D", "E"].map((id) => ({
  id,
  parallel: "auto",
  waiting: 300,
  active: 0,
}));
export function scenario() {
  const rows = structuredClone(jobs);
  const frames = [];
  function step(n, finished) {
    const visible = rows.slice(0, n);
    for (const [i, f] of finished.entries()) visible[i].active -= f;
    const p = schedule(100, visible);
    const grants = p.jobs.map((j) => j.grants);
    for (const [i, g] of grants.entries()) {
      visible[i].active += g;
      visible[i].waiting -= g;
    }
    frames.push({
      finished,
      target: p.jobs.map((j) => j.target),
      grants,
      active: visible.map((j) => j.active),
    });
  }
  step(2, [0, 0]);
  step(5, [0, 0, 0, 0, 0]);
  for (let i = 0; i < 6; i++) step(5, [5, 5, 0, 0, 0]);
  return { kind: "slot-simulation", slots: 100, frames };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(scenario(), null, 2));
