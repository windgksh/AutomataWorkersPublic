#!/usr/bin/env node
import {
  settings,
  workspaceGateway,
  workspaceClient,
} from "./workspace-gateway.mjs";
import { api } from "./node-runs.mjs";
import { uuid } from "../shared/wire.mjs";

const [mode, arg, review, decision, ...rest] = process.argv.slice(2);
const help =
  "workspace serve GATEWAY.json | connect CLIENT.json | who | jobs | usage JOB_ID | begin JOB_ID | feedback JOB_ID REVIEW_HASH DECISION";
try {
  if (mode === "serve" || mode === "connect") {
    if (!arg || review) throw Error(help);
    const config = settings(arg, mode);
    const server =
      mode === "serve" ? workspaceGateway(config) : workspaceClient(config);
    if (mode === "serve")
      process.on("SIGHUP", () => {
        try {
          server.replaceMembers(settings(arg, mode).grants);
          console.log("Reloaded workspace membership");
        } catch {
          // Stop serving if a revocation or rotation cannot be loaded.
          console.error("Invalid membership. Stopping workspace gateway.");
          server.closeAllConnections();
          server.close(() => process.exit(1));
        }
      });
    server.listen(config.listen, config.bind, () => {
      console.log(
        (mode === "serve" ? "Workspace gateway" : "Loopback workspace client") +
          " listening on port " +
          config.listen,
      );
    });
  } else if (mode === "who" && !arg)
    console.log(JSON.stringify(await api("workspace"), null, 2));
  else if (mode === "jobs" && !arg)
    console.log(JSON.stringify(await api("jobs"), null, 2));
  else if (mode === "usage" && uuid(arg) && !review)
    console.log(JSON.stringify(await api("jobs/" + arg + "/usage"), null, 2));
  else if (mode === "begin" && uuid(arg) && !review)
    console.log(
      JSON.stringify(await api("jobs/" + arg + "/begin-review", {}), null, 2),
    );
  else if (
    mode === "feedback" &&
    uuid(arg) &&
    review &&
    decision &&
    !rest.length
  )
    console.log(
      JSON.stringify(
        await api("jobs/" + arg + "/feedback", { review, decision }),
        null,
        2,
      ),
    );
  else {
    console.log(help);
    if (!["-h", "--help", undefined].includes(mode)) process.exitCode = 2;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
