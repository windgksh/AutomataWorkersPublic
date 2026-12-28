// Synchronous git plumbing is confined to a small pool of operator
// threads. Only named blobs are read. No project module is imported here.
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { once } from "node:events";
import { loadProject } from "./node-source.mjs";
import { distinct, projectName } from "./matrix-receipts.mjs";

if (!isMainThread) {
  parentPort.on("message", (manifest) => {
    try {
      parentPort.postMessage({
        spec: loadProject(manifest, {
          filesPerVm: manifest.filesPerVm ?? "auto",
        }),
      });
    } catch (error) {
      parentPort.postMessage({
        error: error.message.split("\n")[0].slice(0, 160),
      });
    }
  });
}

export async function fetchProjects(inputs) {
  distinct(inputs);
  let next = 0;
  const results = [],
    errors = [];
  async function fetchOne() {
    const worker = new Worker(new URL(import.meta.url), {
      env: { PATH: process.env.PATH },
      execArgv: [],
    });
    try {
      while (next < inputs.length) {
        const i = next++;
        const message = once(worker, "message");
        worker.postMessage(inputs[i]);
        const [{ spec, error }] = await message;
        if (error)
          errors.push(projectName(inputs[i].repository) + " · " + error);
        else results[i] = spec;
      }
    } finally {
      await worker.terminate();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(5, inputs.length) }, fetchOne),
  );
  if (errors.length) throw Error(errors.join("\n"));
  distinct(results);
  return results;
}
