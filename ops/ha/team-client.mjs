// The same gateway and client instances remain up for the entire experiment.
// Stdin/stdout is a private pipe, never a file containing a submitted project.
import { createInterface } from "node:readline";
import { workspaceLab } from "../../tests/workspace-transport.mjs";
import { randomUUID } from "node:crypto";
const instance = randomUUID();
const lab = await workspaceLab(Number(process.argv[2]));
try {
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    const { actor, path, body, key } = JSON.parse(line);
    if (actor === "stop") break;
    const { status, data } = await lab.read(actor, path, body, key);
    console.log(JSON.stringify({ instance, status, data }));
  }
} finally {
  await lab.close();
}
