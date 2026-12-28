// Integration tests are opt-in. The launcher owns one temporary database
// per run. No test connects to the operator's PostgreSQL or Redis socket.
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(
  new URL("./check-concurrency.sh", import.meta.url),
);
for (const [name, options] of [
  ["pending leases, replay and late receipts", ["--leases"]],
  ["concurrent PostgreSQL writers and admission", []],
  ["controller restart and Redis delivery on local sockets", ["--services"]],
]) {
  test(name, () => {
    execFileSync("sh", [launcher, ...options], {
      env: { ...process.env, AW_NODE: process.execPath },
      stdio: ["ignore", "inherit", "inherit"],
      timeout: 180000,
    });
  });
}
