// Final independent check after the throwaway daemon has exited.
import { readFileSync } from "node:fs";
import { connect } from "virtax";
import { Runtime } from "../../app/worker/virtax.mjs";

const id = process.argv[2];
if (!/^[a-f0-9]{12}$/.test(id)) throw Error("Missing rehearsal ID");
const probe = new Runtime("aw-ha-" + id);
probe.c = await connect({
  endpoint: "127.0.0.1",
  apiKey: readFileSync(
    process.env.CREDENTIALS_DIRECTORY + "/virtax",
    "utf8",
  ).trim(),
});
try {
  const before = (await probe.resources()).map((items) => items.length);
  if (before.some(Boolean)) await probe.clean();
  const after = (await probe.resources()).map((items) => items.length);
  if (after.some(Boolean)) throw Error("Rehearsal still owns resources");
  console.log(JSON.stringify({ before, after }));
} finally {
  await probe.c.close();
}
