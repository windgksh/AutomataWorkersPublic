# Automata Workers

**An execution platform for AI agents on Virtax.** We start each test batch in a fresh VM, recover a lost batch on another host and let a teammate inspect the result. Our first use case is a coding agent whose patch passed every upstream test and still dropped an argument.

https://github.com/user-attachments/assets/41b4da48-20bb-4224-9ce3-917d03c1063e

**2 min 56 s** · Unmute for English narration · [Download MP4](https://raw.githubusercontent.com/windgksh/AutomataWorkersPublic/main/media/demo.mp4) · [English captions](media/demo.vtt)

For chapters and a transcript, [download the ZIP](https://github.com/windgksh/AutomataWorkersPublic/archive/refs/heads/main.zip) and open `index.html` locally.

[Try a patch review offline](docs/patch-review.html) · [64-project run](docs/node-matrix.html) · [Evidence and reproduction](EVIDENCE.md)

[Replay a VM failure on two hosts](docs/agent-operations.html) · [Try guided repair and optional MCP service management](docs/agent-operations.md)

**What happens when a VM disappears?** In [12 reviews](docs/agent-operations.md) we deliberately stopped six VMs at different stages. The other worker reran only the interrupted batch. All 50 attempts were reclaimed. In a [separate failover lab](docs/workspaces.md#what-was-tested), a job and a review decision both survived a lost reply and a controller switch. The default installation uses a single controller.

## Five tests passed. The patch still dropped an argument.

A guided Qwen patch for [npm/abbrev-js](https://github.com/npm/abbrev-js/commit/7d26b01237bea985524e6d46f2d9e21b658788b1) passed all five upstream checks twice. We then tried `abbrev(["cat"], "dog").d`. Our [task description](examples/node/agents.json) required keeping every argument, so we expected `"dog"`. The patch returned `undefined`.

We pinned two more [reviewer checks](examples/node/abbrev/contract.test.mjs) alongside the unmodified upstream file. Each row below is a separate review of the same draft. Earlier decisions remain visible.

| Checks | Original | Qwen draft | Second edit | Fresh replay | Download for this review |
|---|---:|---:|---:|---:|---|
| Upstream | 4/5 | 5/5 | — | 5/5 | Draft |
| Upstream + reviewer | 4/7 | 6/7 | — | — | Blocked, HTTP 409 |
| Same seven checks | 4/7 | 6/7 | 7/7 | 7/7 | Second edit |

Download the [final correction](results/fix.patch) and its [review note](results/node-review.md). Compare the patch hash in the note with the downloaded diff. The input hash tells reviewers whether the source, tests, dependency pins or timeout changed between reviews.

The [three receipts](results/node-contract.json) cover nine different task VMs and writable disks. A clean replay can expose failures that depend on earlier state. **The choice of tests still matters.** A human decides whether to apply a patch. The app never pushes upstream.

## Try it

**In one minute**, download this repository and open [the review desk](docs/patch-review.html). Inspect the diff, try a review decision, then choose the blocked run. The patch download disappears. These are recorded jobs. Practice decisions stay in the tab. The [team client](docs/workspaces.md) uses mutual TLS and stores decisions in PostgreSQL.

**Without a server**, download or clone this repository. Open `index.html` for the film with chapters and transcript, or [docs/node-matrix.html](docs/node-matrix.html) for the interactive report. Press **Play**, inspect an orange bar, then open **Patch review** and switch between the three runs. The report is an offline recording with CSV export. GitHub may show the HTML source until you download it.

**With Git and Node.js 22+**, run `npm ci --ignore-scripts` then `npm run node:contract -- --check-patch`. This fetches the pinned GitHub source and applies the supplied correction to a temporary Git index. Only `lib/index.js` should change. Reversing the patch must restore the original 31-file tree. This checks the patch bytes and paths without executing project code. It uses no VM.

**With one Virtax host**, use Linux x86-64 with KVM, a working [Virtax installation](https://docs.virtax.dev/setup/install/one-server), Node.js 22+, npm, Git and access to GitHub, npm and the pinned Node image. We tested Virtax 0.1.22. Provision `VIRTAX_API_KEY` in the host environment through your local secret manager. The default endpoint is `127.0.0.1`. Run from the repository root.

```sh
npm ci --ignore-scripts
npm run proof -- --contract
npm run proof -- --contract --run
```

The first proof command prints a plan. The second runs the **three reviews above in nine new task VMs**. It uses the recorded edits, with no model call, second server or database. The runner checks each test identity, the draft and patch hashes, and its own cleanup inventory. Look in the printed `.aw/proofs/` directory for `review.json`, `review.md` and `fix.patch`. Only the final correction is written as a patch. The HTTP 409 in the film comes from the distributed console. [We ran the command on each host independently](results/node-contract-proof.json). Both produced the same patch and review note, then reported zero remaining VMs, Points or writable disks.

For the shorter Fastify check at the end of the film, use `npm run proof -- --run`. Expect **16/17** on the original, **15/17** on the control, **17/17** on the upstream fix and **17/17** on replay.

If a process is killed, use [the recovery procedure](EVIDENCE.md#interrupted-proof). For the distributed console, see [two-host setup](SETUP.md). To check the shipped code and results locally, run `npm run verify` with Node.js 22+, Git and Python 3.11+. It makes no VM requests. The loopback voter check uses a local OpenSSL executable to create temporary identities.

## Why Virtax

A test can leave data in a temporary directory, change a file or start a process. We need a repeatable starting state even when we run several proposed changes at once.

1. The [worker](app/worker/node-projects.mjs) loads a pinned Node image and calls `machine.capture` when the receiver is ready. That Virtax Point holds the running state. For competing versions a second Point also holds the fixed tests and helpers. Editable files go to each child separately.
2. For each [Node.js batch](app/worker/virtax.mjs), `disk.copy` creates a writable boot disk. `image.point` pairs it with the saved state, and `machine.create` starts the VM. Test files in a batch run in separate Node processes and share that disk. One-off suites can skip the second Point.
3. The [verifier](app/shared/node-project.mjs) checks named failures, test counts, identities and the version digest. The first passing change in submission order must replay on another clone. Failed verification, incomplete replay or unconfirmed cleanup blocks the corresponding export.
4. In distributed mode PostgreSQL records jobs and leases. Redis queues ready IDs. If a VM disappears, another worker can retry its batch from the beginning. Only the current attempt can commit the result. The worker removes the VM and its boot disk, then releases its memory reservation.

### Does a fresh process give each test a fresh filesystem?

We wrote [a small control](examples/node/scratch.test.mjs) that opens a previously unused temporary name. It also verifies that the pinned test helper is read-only. Two copies ran as separate Node processes.

| Same inputs | Result | What happened |
|---|---:|---|
| One VM for both files | **3/4** | The second process found the first file and raised `EEXIST`. |
| One VM per file | **4/4** | Each clone started with an empty scratch path. |

These are our own checks. In the console, **Compare separate VMs** starts a linked job with only the batch width changed. The original failure remains, and neither read-only job can export a patch. In a separate [Pino regression](examples/node/pino.json), we added the control to 73 upstream checks. All three reviews went **74/75 → 75/75 → 75/75** on the original, known fix and replay. [Inspect the 12 reclaimed VMs](results/node-boundary.json) or [repeat both experiments](EVIDENCE.md#shared-files-and-locked-dependencies).

To reproduce the collision and the Pino review on a **single host**, run `npm run proof -- --boundary --run` after setup. The expected collision is part of the experiment. The command validates all six task VMs and checks cleanup before writing the Pino patch. [Both independent host runs](results/node-boundary-proof.json) found zero remaining VMs, Points and disks in their proof namespaces.

The [offline player](index.html) also lets you switch between the control runs and compare how two workers shared six projects with npm dependencies. The controlled collision appears at 0:54.5 in the film. The player also shows the scheduling comparison and a [separate controller handoff drill](SETUP.md#5-optional-controller-handoff-drill).

## What ran on two hosts

[![Replay the two-host workload locally](docs/images/node-matrix-en.png)](docs/node-matrix.html)

| Experiment | Observed result |
|---|---|
| 64 distinct GitHub repositories per run, 16 runs | 1,024 task VMs reclaimed. 62 repositories passed every run. Two had timing-sensitive failures. |
| Six paired runs per strategy | Median elapsed time fell from 34.137 s to 24.459 s when one-off suites skipped an extra project Point. Both strategies used Virtax. |
| First available host, three follow-up runs | Median 23.319 s with 16 slots across two machines. The initial Git fetch took 10.802 s separately. |
| Six projects with pinned npm dependencies | [Sharing small waves](results/node-balanced.json) placed three projects on each host. Project-level median fell from 3.697 s to 2.559 s in sequential tests. The [64-project retest](results/node-placement.json) stayed close to its previous median. |
| Force-stop one VM after file one of five | The other host restarted just that batch. All 13 attempts were reclaimed. |
| [Two controller switches](results/node-handoff.json) in a disposable lab | A Fastify review continued on the new controller. All three review receipts, both approved patches and the rejected draft’s HTTP 409 survived the return switch. The operator laptop was the third voter. |
| 15 historical fixes | 446/446 selected tests passed on both the fix and replay. All 15 exported edits matched upstream. |
| Guided local model, ten tasks | The 7B model passed 4/10 on the first attempt and 8/10 after feedback and hints. One of the eight failed the extra checks above. |

See [workload selection, raw results and limitations](EVIDENCE.md). One trusted operator can enroll multiple teams for selected JavaScript projects. The default two-host deployment depends on the controller and database on host 1. Review inputs before use and keep secrets out of the workspace.

### Did twice the capacity finish twice as fast?

With eight fixed patch reviews per wave, one eligible host finished in **26.67 s** by median and two finished in **20.28 s**. The second host cut elapsed time by 24% and raised cumulative lease time by 28.4%. These [eight deployment checks](results/fleet-automatic.json) follow a [separate paired experiment](docs/fleet-trials.md). We keep extra pristine Points briefly when only one worker can accept a Node.js job. The same setting on two workers gave mixed results, so the controller keeps the ordinary cache in that case.

In [two separate studies of 18 runs each](EVIDENCE.md#vary-the-number-of-slots-on-the-same-two-hosts), 12 slots had the lowest median. Eight slots came within 441 ms of that median in both studies while using 47.8% and 49.0% less total slot time than 16. The `decamelize` suite had timing failures in 0 of 12 runs at eight slots and 10 of 12 at 16 slots. One run also exposed an unexpected result in `p-some`. [Compare the failures](results/node-paired.json) or use the controls below the film in the [offline player](index.html).

### When should one host take fewer VMs?

[Step through 36 additional runs](docs/admission.html). The controller can adjust the concurrency of each worker separately. When a target falls, the worker stops replacing finished tasks until there is room. Leases already in progress continue.

For the 64 GitHub projects, Fixed 8 finished fastest by median at 23.1295 s. Adaptive took 23.796 s and kept the share of time with a task waiting for CPU at 26.1%, compared with 71.2% at Fixed 16. In six synthetic runs alternating waits and computation, Adaptive reached 13 to 15 concurrent leases across both hosts. Each host ended the compute phase at three or four slots. [See the comparison, failures and reproduction steps](EVIDENCE.md#can-each-worker-choose-a-different-limit).

### What if a worker recognizes a workload?

[Compare starting limits](docs/starts.html). The controller can use CPU and queue measurements from earlier jobs to decide how many clones each host should accept at the start. In **Workload shift**, changing a flag turned a waiting task into a compute task. Both workers initially admitted six each. The live measurements cut those limits. The next run started at four each. A [second comparison](docs/starts.html#matched) holds batch size at 48 inputs and shows every paired difference. The [experiment notes](EVIDENCE.md#how-many-slots-should-the-first-batch-get) include slower results and two real Node.js suites where the limit stayed the same.

## What we built during the hackathon

We built the [team gateway, patch review UI](docs/workspaces.md), per-workspace admission and lease limits, per-attempt metering, temporary worker holds and [paired measurements on two hosts](docs/fleet-trials.md). The live workload used two development machines. The controller handoff exercises ran in temporary stacks. The video shows code verification, batching, VM loss and the first controller handoff. The reports include the return switch and team review tests.

During the December 2026 Virtax Holiday Hackathon we also built the worker lifecycle and batching logic, Point reuse, the durable job queue and retry protocol, per-worker CPU and memory admission controls, starting limits informed by previous workloads, the Node.js importer and test harness, the replay and patch checks, the operator console, and the single-host proof. We added ordered review, a bounded local revision loop and an optional MCP adapter for two service profiles. We also built the interactive reports and ran the experiments linked above.

We used Codex to develop and test the application and to prepare the two identified follow-up edits. Local Qwen models generated the guided proposals. Known upstream fixes are labeled separately. The demo uses an ElevenLabs synthetic English voice. Virtax, Node.js, the public repositories and the other [third-party components](NOTICES.md) predate this work.
