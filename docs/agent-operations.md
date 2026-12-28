# Operating agents on Virtax

[Open the offline replay](./agent-operations.html) to inspect individual replacements, compare the two code runs and see where two readings of an instruction disagreed. The replay embeds redacted measurements and works without servers. The timestamps are observations. Step playback compresses the gaps.

## What the agent can ask for

A developer wants two order calculators available until explicitly stopped and four extra input validators for one minute. A connected MCP host can translate that request into the following input to `services_plan`.

```json
{
  "changes": [
    {"op":"create","profile":"orders","name":"orders","count":2,"vmMiB":256,"lifetime":"persistent"},
    {"op":"create","profile":"checks","name":"checks","count":4,"vmMiB":128,"lifetime":"temporary","ttlSeconds":60}
  ]
}
```

The controller assigns replicas to hosts, checks the job budget and the service allowance, and returns the old settings, requested changes, placement, review and a plan digest. A rejected plan has no handle. The service allowance is capped at four guests and 768 MiB per host, subject to the host ceiling and space already committed to batch jobs. These are demo policy limits. They do not establish a hardware maximum.

The worker runs a fixed, unprivileged Python service in each guest. The two profiles are pure functions. `orders` multiplies integer price in minor units by quantity. `checks` verifies that both integers are nonnegative. No payment, external API or public port is involved. They provide concrete requests for checking placement and recovery.

## Connect a local MCP host

Use an existing two-host deployment with the operator console running on loopback. Install the optional adapter separately from the controller. From the repository root run the following commands.

```sh
npm ci --prefix mcp --ignore-scripts
npm test --prefix mcp
npm run -s aw -- doctor --dual --node --idle
```

Configure the MCP host to start `node` with the absolute path of `mcp/server.mjs` as its argument and use standard input/output. Set `AW_PORT` only if the local console uses another port. The server accepts no remote URL or shell command. It uses the same local operator session as the CLI.

| Tool | Purpose |
| --- | --- |
| `services_status` | Desired definitions, expiry, worker observations, service probes, memory, Point and disk fingerprints, guest OS, Python version and up to 16 Python distributions |
| `services_logs` | Last 64 controller events, including inventory changes, expiry and applied operations |
| `services_call` | Evaluate two integers on a ready guest. Supply `name`, `priceMinor` and `quantity`, each integer in the range −100000 to 100000. |
| `services_plan` | Preview up to eight named changes without writing to the controller |
| `services_consult` | Compare alternatives to one blocked create or scale request, given `change` and `objective` |
| `job_agent_receipt` | Get counts, rejected candidates, retries and next action for a fallback job by `job` UUID |
| `services_apply` | Available only when the launcher appends `--allow-changes` and the client supports confirmation forms |

The default tool set cannot change a service definition. The two arithmetic functions increment guest request counters. To apply a change, send just the plan digest to `services_apply` from the same session within three minutes. The client must present the exact proposal for confirmation. The adapter consumes the handle even on rejection. A changed or expired proposal needs a new preview. A form response depends on a trusted MCP client. The local operator HTTP API is a separate, privileged interface.

Read `services_status` until `settled` is true. Acceptance of a desired state does not guarantee VM readiness. For example, `{"name":"orders","priceMinor":2930,"quantity":9}` returns 26370. Scaling requires `name`, `count` and `vmMiB`. A count-only increase keeps existing slots. A memory change replaces stateless guests. Use `stop` and `resume` for persistent definitions, or `delete` to remove a definition. Every change needs its own preview and confirmation. A group of changes can share one plan. A stopped temporary definition still expires and cannot be resumed.

## Check a cluster after a run

With the operator tunnel open, run `npm run -s aw -- services` to see the desired settings and reported inventory. For a concise check, use `npm run -s aw -- doctor --dual --node --managed`. The `--managed` option includes services alongside the job queue. The default job check covers batch resources only.

Add `--idle` once all services should be stopped or deleted. This also checks for remaining service VMs, writable disks and service Points on both workers. Stopped definitions may remain. A running persistent service is healthy but keeps this check from reporting idle. An unavailable worker or an unsettled inventory fails the check. These commands only read state.

## What survives

PostgreSQL holds the desired replica count, lifetime and assignments. Repeating an accepted HTTP envelope with its original digest and changes returns the original revision without creating new VMs. The controller locks the same state row for memory edits and service admissions. Reconciliation is asynchronous. A running worker also checks deadlines while disconnected. On first contact a temporary guest starts a local exit timer. A powered-off host cannot confirm disk cleanup until it is reachable.

Each worker captures a clean, unconfigured process in a Virtax Point for each active memory size. A replica receives its own copy of the boot disk. No customer request enters the snapshot. The worker replaces a stopped VM or one that fails three consecutive probes. Unused service Points are reclaimed. These resources use separate labels from task VMs and the fixed Rust pool.

In the [restart rehearsal](../results/services-adoption.json), we restarted the controller process on host 1 and then the worker process on host 2. The two guest IDs, disk IDs, Points and start times stayed constant. Probe counters increased and both responded after each restart. The test confirmed recovery of management, without measuring continuous availability during the interruption. A persistent service preserves desired settings. It supplies no durable guest data volume. Placements remain pinned if a host disappears.

### Measured service lifecycle

Each run requested two persistent replicas and four temporary replicas on the same two development hosts. After a forced stop, just the interrupted replica changed identity. We disconnected the MCP client, observed expiry, scaled up, changed memory, stopped, resumed and deleted. Every run finished with zero managed machines and writable disks. The Point runs also checked the remaining template inventory.

| Trial | Six ready | One replacement observed | Expiry observed after apply |
| --- | ---: | ---: | ---: |
| [Individual boots](../results/services-cold.json) | 12.153 s | 5.726 s | 62.058 s |
| [Point + parallel creation](../results/services-points.json) | 7.532 s | 1.360 s | 62.052 s |
| [Point + guest calls](../results/services-managed.json) | 6.539 s | 1.849 s | 61.966 s |
| [Repeat with guest calls](../results/services-managed-repeat.json) | 6.367 s | 2.579 s | 62.059 s |

The timer starts at the apply response or the confirmed stop. It ends at the first observed healthy inventory. The expiry check reconnects after the 60-second deadline. Polling, the deliberate reconnect delay and host load affect these times. The baseline is one run and the new path changes both cloning and concurrency.

### When two requirements conflict

A request for eight 256 MiB replicas does not fit. The controller computes two feasible plans, six at 256 MiB or eight at 192 MiB. The interpreter and the reviewer read the goal independently with different prompts on one Qwen2.5-Coder 1.5B model. Only their constrained output labels are used. Matching interpretations can recommend a feasible layout. A disagreement or an abstention leaves the selection to the operator. The controller rechecks placement, and the recommendation carries no write capability.

The [four English probes](../results/service-advice.json) include two correct recommendations, an abstention and a disagreement on a clear request for 256 MiB. This is an observed limitation of the small model. Even matching answers can be wrong. A normal request that fits skips inference.

## Re-run a failed Node review

Use a configured console with the local model. The first command intentionally ends with a failed review and a nonzero exit code. Copy the printed job UUID. The second command previews the pinned scope. The third authorizes at most two new isolated reviews.

```sh
npm run node:verify -- --manifest examples/node/abbrev/rejected.json \
  --review-test examples/node/abbrev/contract.test.mjs --review-count 2 \
  --review-failure 'multiple arguments keep later entries' --fallback --run
npm run node:revise -- --job JOB_ID --instructions examples/node/abbrev/revision.json
npm run node:revise -- --job JOB_ID --instructions examples/node/abbrev/revision.json --run
```

The example [instructions](../examples/node/abbrev/revision.json) bind the source, tests and timeout to the scope of an exhausted review. The first prompt includes numeric grades. Only an exact, single reviewer-test failure can trigger the second, prewritten hint. The model sees its own previous snippet. The program does not copy a guest log into a prompt. A different project needs an operator-reviewed scope, unique editable snippet and requirement.

The [model run](../results/agent-revision.json) and [repeat](../results/agent-revision-repeat.json) generated new edits on the central server. The first scored 6/7 and received HTTP 409 for export. After a hint, the next passed 7/7 twice on separate VMs. The CLI compared the downloaded patch and note with a local Git index round trip. Model output can vary. No patch is merged, deployed or pushed.

### Fault injection and the replay gate

The [first series](../results/agent-recovery.json) and [second series](../results/agent-recovery-repeat.json) used two recorded edits. The ordered scheduler starts the original and first candidate together. A complete failure with matching checks can admit the next candidate. An infrastructure interruption restarts only the affected batch on fresh resources. A partial test outcome cannot decide which edit is correct.

Each series has a control, three separate forced stops during the draft, correction and replay, a first-candidate win and two rejected edits. The first four runs include a 4.5-second pause in the reviewer file so the stop can be timed after one file. Both hosts remained online. The 12 jobs completed 44 logical batches in 50 attempts. All 50 VMs and 50 writable disks were reclaimed. The six recoveries restarted the interrupted batch from its first file on the other host. The release gate checks the attempt ledger and a fresh replay before offering the patch and review note.

### Verify locally

Run `node --test tests/agent-evidence.test.mjs tests/service-policy.test.mjs` for the recorded evidence and policy tests. They require no servers. The optional `node mcp/consult.mjs` exercises the local model on a fresh idle pair without provisioning. The optional `node mcp/live.mjs --stop-test-replica OUTPUT.json` is a development-only integration fixture. It requires uv, the pinned operator host keys and an empty service inventory on two authorized test hosts. It creates and removes its own replicas, confirms only the fixture's changes and stops one of them. Its test confirmation handler must never be used as an interactive MCP client.

This prototype supports two fixed profiles. It does not expose a shell, arbitrary images, package installation, raw log deletion, intrusion response, a public load balancer or automatic database promotion. The audit trail describes lifecycle changes and guest probes. It is not an intrusion detector.
