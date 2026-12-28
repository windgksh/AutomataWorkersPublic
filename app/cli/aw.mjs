#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { uuid } from "../shared/wire.mjs";
import { memoryQuery, validate } from "../shared/spec.mjs";
import { requestJSON } from "../shared/request.mjs";
import { checkFleet } from "./doctor.mjs";
import { parseArgs } from "node:util";
const base = "http://127.0.0.1:" + Number(process.env.AW_PORT || 8787) + "/v1/";
async function request(path, data, retryRead = false) {
  const key = process.env.AW_REQUEST_KEY || randomUUID();
  try {
    return await requestJSON(base + path, data, {
      key,
      timeout: path === "plan" ? 125000 : 10000,
      retryRead,
    });
  } catch (error) {
    if (error.unconfirmed)
      console.error(
        process.env.AW_REQUEST_KEY
          ? "Acceptance unknown. Keep the same AW_REQUEST_KEY and run npm run -s aw -- receipt"
          : "Acceptance unknown. Check with npm run -s aw -- receipt " + key,
      );
    throw error;
  }
}
const print = (o) => console.log(JSON.stringify(o, null, 2));
const read = (file) =>
  JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
async function follow(id) {
  let prev = -1;
  async function readProgress(suffix = "") {
    try {
      return await request("jobs/" + id + suffix, undefined, true);
    } catch (e) {
      if (e.status !== 404)
        console.error("Resume with npm run -s aw -- watch " + id);
      throw e;
    }
  }
  for (;;) {
    const job = await readProgress();
    const finished = job.tasks.filter((t) => t.ended).length;
    if (prev !== finished)
      console.error(
        job.status,
        finished + "/" + job.tasks.length,
        "blocks",
        job.id,
      );
    prev = finished;
    if (job.ended) {
      print(await readProgress("/results"));
      if (job.status !== "succeeded") process.exitCode = 1;
      return;
    }
    await wait(350);
  }
}
const [cmd, arg, ...rest] = process.argv.slice(2);
try {
  if (cmd === "doctor") {
    const { values: options } = parseArgs({
      args: process.argv.slice(3),
      options: {
        dual: { type: "boolean" },
        idle: { type: "boolean" },
        node: { type: "boolean" },
        managed: { type: "boolean" },
        wait: { type: "string" },
      },
    });
    const result = await checkFleet(async () => {
      const state = await request("status", undefined, true);
      if (options.managed)
        state.managed = await request("services", undefined, true);
      return state;
    }, options);
    print(result);
    if (!result.ok) process.exitCode = 1;
  } else if (["status", "schedule", "registry", "services"].includes(cmd))
    print(await request(cmd));
  else if (cmd === "list") print(await request("jobs"));
  else if (cmd === "hold") {
    if (
      !/^worker-[12]$/.test(arg) ||
      rest.length !== 2 ||
      !/^\d{1,3}$/.test(rest[0]) ||
      !uuid(rest[1])
    )
      throw Error("Use hold worker-1|worker-2 SECONDS TOKEN_UUID");
    print(
      await request("workers/" + arg + "/hold", {
        seconds: Number(rest[0]),
        token: rest[1],
      }),
    );
  } else if (cmd === "receipt") {
    const key = arg || process.env.AW_REQUEST_KEY;
    if (rest.length || !key || !/^[A-Za-z0-9_.:-]{1,96}$/.test(key))
      throw Error("Use receipt KEY or set AW_REQUEST_KEY");
    print(await requestJSON(base + "receipt", undefined, { key }));
  } else if (cmd === "history") {
    if (rest.length > 1 || (rest.length && !uuid(rest[0])))
      throw Error("Use history [QUERY] [BEFORE_ID]");
    const params = new URLSearchParams({ q: arg ?? "" });
    if (rest.length) params.set("before", rest[0]);
    print(await request("history?" + params));
  } else if (["recall", "patch", "draft"].includes(cmd) && arg) {
    const { source, cases, memory } = read(arg);
    const scope = { ...memory };
    delete scope.refs;
    const query = memoryQuery({ source, cases, memory: scope });
    if (cmd === "recall") print(await request("memory/recall", query));
    else if (cmd === "patch") {
      if (!uuid(rest[0])) throw Error("Supply a verified job ID.");
      print(await request("memory/patch", { ...query, id: rest[0] }));
    } else {
      if (!rest[0] || rest.length > 2 || (rest[1] && rest[1] !== "--failures"))
        throw Error("Supply a prompt and optionally --failures.");
      print(
        await request("plan", {
          previous: source,
          cases,
          memory: query.memory,
          prompt: rest[0],
          preferFailures: rest[1] === "--failures",
        }),
      );
    }
  } else if (["exclude", "restore"].includes(cmd) && uuid(arg))
    print(
      await request("jobs/" + arg + "/memory", { enabled: cmd === "restore" }),
    );
  else if (cmd === "plan" && arg)
    print(
      await request("plan", {
        prompt: arg,
        sample: rest.length ? JSON.parse(rest[0]) : null,
      }),
    );
  else if (cmd === "route" && arg)
    print(await request("route", validate(read(arg))));
  else if (["run", "submit"].includes(cmd) && arg) {
    const job = await request("jobs", validate(read(arg)));
    if (cmd === "run") await follow(job.id);
    else print(job);
  } else if (
    ["get", "cancel", "retry", "watch", "results", "usage"].includes(cmd) &&
    uuid(arg)
  ) {
    if (cmd === "watch") await follow(arg);
    else
      print(
        await request(
          "jobs/" + arg + (cmd === "get" ? "" : "/" + cmd),
          ["cancel", "retry"].includes(cmd) ? {} : undefined,
        ),
      );
  } else {
    console.log(
      "npm run -s aw -- doctor [--dual] [--idle [--wait SECONDS]] [--node] [--managed] | status | schedule | registry | services | list | history [QUERY] [BEFORE_ID] | plan 'prompt' '[example]' | route FILE | run FILE | submit FILE | receipt [KEY] | get ID | watch ID | results ID | cancel ID | retry ID\n" +
        "Worker control    usage ID | hold worker-1|worker-2 SECONDS TOKEN_UUID\n" +
        "Verification memory    recall FILE | draft FILE 'prompt' [--failures] | patch FILE ID | exclude ID | restore ID",
    );
    if (cmd && !["--help", "help", "-h"].includes(cmd)) process.exitCode = 2;
  }
} catch (e) {
  console.error(
    e.cause?.code === "ECONNREFUSED"
      ? "Start npm run console in another terminal."
      : e.message,
  );
  process.exitCode = 1;
}
