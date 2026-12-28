# Reproduce and challenge the results

Start with [one blocked patch and a passing replay](docs/patch-review.html), [two teams and lost acknowledgements](docs/workspaces.md#what-was-tested), or [40 measured waves with all eight repositories held constant](docs/fleet-trials.md). The last experiment reports slower samples too. All saved reviewer actions are scripted. We have no external adoption data.

[Explore the agent recovery trials](docs/agent-operations.html) or [read the protocol](docs/agent-operations.md). Two series covered 12 ordered reviews and six forced VM stops. All 50 attempts used distinct VMs and writable disks. A separate guided revision used the installed local model. The optional MCP prototype exercises the same isolation boundary for two fixed service profiles. At 2:12.5 the video switches to the first [team controller handoff](results/workspace-handoff.json). The two cards show an abbreviated job ID hash and measured recovery times from the same run.

The [offline report](docs/node-matrix.html) works from a downloaded checkout. The [measurement file](results/node-matrix.json) contains relative times, project names, commits, test identities and digests of the job, VM and disk identifiers. The hashed IDs distinguish resources without publishing operator identifiers. These are application receipts, not independent attestations. The manifests and commands below let you generate your own receipts.

## Run the local checks

From a fresh checkout, with Node.js 22+, npm, Git and Python 3.11+ installed, run the following commands.

```sh
npm ci --ignore-scripts
npm run verify
npm run proof
npm run node:matrix
npm run node:contract
npm run node:boundary
npm run node:dependencies
```

The last five commands print plans. The tests include negative cases for reused writable disks, invalid counts, changed source, replay failures, receipt drift and lost database responses. Check the original distribution with `sha256sum -c SHA256SUMS` on Linux or `shasum -a 256 -c SHA256SUMS` on macOS.

### Exercise the database protocol without a VM

On a Linux development host with the PostgreSQL server tools, `pg_config` and `redis-server` on the path, run `npm run test:isolated` as an unprivileged account. We tested PostgreSQL 16, Redis 7 and Node.js 22.24.0. The checks use temporary, socket-only database clusters and a protocol fixture for the worker. They cover a disconnected database client, duplicate delivery, expired leases, controller restart, cleanup and the 64-job limit. `npm run coverage:isolated` additionally measures the controller modules exercised by these tests. It does not measure the guest runtime.

## Single-host execution

Follow the [quick start](README.md#try-it). The [proof runner](app/cli/node-proof.mjs) captures a fresh Node Point, prepares the workspace and uses at most three concurrent task VMs. Each guest requests one vCPU and 256 MiB. Allow room for the runtime and project builders and the host itself. The process uses the local Virtax API directly. No controller or fallback host execution is involved.

[Two independent runs](results/node-proof.json) used the same source digest. The runner checks that all task VMs and disks are different and its label namespace is empty before it writes a patch. Base images managed by the host have their own cache lifetime.

The [three-review proof](app/cli/contract-proof.mjs) uses the same input builder as [the distributed experiment](bench/node-contract.mjs). Run `npm run proof -- --contract --run`. It compares new measurements with the [recorded test identities, candidate and patch hashes](results/node-contract.json). The second round must actually fail on the named extra test. A timeout or a missing test cannot stand in for that failure. The single-host run exports only the correction after all nine task VMs and disks have been checked. Each measured review is in `review.json` under `contract.rounds`. The ordinary `steps` list covers the final review.

We [extracted the English package on two hosts](results/node-contract-proof.json) and ran that command separately on each. The two runs used 18 distinct task VMs and 18 distinct disks, all different from the nine of each in the distributed run. Each directory contained a JSON receipt, a review note and exactly one patch. The notes and patches matched byte for byte. The proof namespaces finished empty on both hosts. The [test](tests/node-evidence.test.mjs) also checks altered patch hashes, swapped disks, missing cleanup and changed test identities.

### Check the patch before using it

After a successful replay and cleanup, look beside `fix.patch` for `review.md`. The same [review note](results/node-review.md) is available from the console next to **Save patch**. The note shows the original, selected patch and replay. Only those three stages are counted. Other attempts and rejected candidates remain in the full local receipt.

From that directory, run `shasum -a 256 fix.patch` or `sha256sum fix.patch` and compare the value with **Patch SHA-256**. Use the actual filename if you downloaded it. The input digest covers the project, tests and timeout using [canonical JSON](app/shared/node-review.mjs), independent of candidate edits, scheduler and batch count. This is an unsigned application record. Review the actual diff and the tests before applying it. The project catalog keeps the latest successful review per set of fixed inputs. You can still open earlier results from history.

### Check the full Git tree without a server

Use `npm run node:contract -- --check-patch` from the project root after installing dependencies. The [sample patch](results/fix.patch) came from the third distributed review. The command compares it with the hashes in both standalone receipts, checks the note and rebuilds the final edit from the pinned manifest. It needs anonymous GitHub access.

An [isolated Git index](app/cli/node-source.mjs) checks that the diff applies to the full 31-file base tree, changes only `lib/index.js`, and produces the reviewed contents. A reverse application must restore the original tree ID. The command never checks out external code or touches your working tree. This verifies that the bytes can be used. The separately recorded Virtax reviews establish the test results.

### Interrupted proof

A normal exit closes the runner. If an abrupt kill leaves a marker, keep the checkout and use the printed `aw-proof-…` identifier. On the original host with the same endpoint and credentials, preview recovery first. Replace `PROOF_ID` with that identifier.

```sh
npm run proof -- --recover PROOF_ID
npm run proof -- --recover PROOF_ID --run
```

The runner checks the marker, host and process ID before reclaiming its own resources. A live process or unclear ownership blocks recovery. In forced termination drills on both machines, the number of VMs and writable disks at the first observation varied with the timing of the interruption. Recovery removed the remaining proof resources, including two Points on each host. Repeat observations found no remaining labeled resources. Recovery cleans up the interrupted review. Run a new proof to get a result.

## Distributed review

Use [two dedicated hosts](SETUP.md). Wait for an empty queue and confirmed reclamation. The optional waiting mode allows idle Rust guests to expire normally. A broken fleet or orphaned lease fails the check.

```sh
npm run -s aw -- doctor --dual --node --idle --wait 95
npm run node:contract -- --run
npm run node:verify -- --files-per-vm auto --run
npm run node:verify -- --manifest examples/node/fastify-error.json --draft-only --run
```

The [task given to the model](examples/node/agents.json) requires a shallow copy for a single array and separate entries for multiple arguments. A single string should stay intact. The model draft handles a leading array as if it were the only argument, so it loses `"dog"` in the mixed case. This is a reviewer requirement. The upstream test file has five checks and does not include this case.

`node:contract` compares the recorded first proposal and the independent correction across three reviews. It verifies the exact first-proposal digest against the [guided model data](results/node-agents.json), HTTP 200/409/200 responses for both the patch and review note, downloaded patch bytes, test identities and cleanup. `--draft-only` requests a new local model proposal with no reference candidate. Model output can change. A matching test replay demonstrates repeatability within the selected scope.

To compare local diffs, use `npm run node:verify -- --manifest examples/node/fastify-error.json --patch first.patch --patch second.patch --run`. Omit `--run` to preview after fetching the pinned source. Local patches replace example candidates. Only existing editable paths may change. With `--review-test contract.test.mjs --review-count 2`, a local test file joins the frozen workspace. Give its expected baseline diagnostic via `--review-failure "text"` only when it should also fail on the original. Each declared failing file must fail for the named reason. Unlisted failures block selection.

The [importer](app/cli/node-source.mjs) fetches regular Git blobs into a temporary bare repository. Manifest fields pin the base revision, test revision, expected counts and editable paths. It applies local diffs only to a temporary Git index. A direct API request supplies its own bytes and therefore does not independently prove their Git provenance.

### Independent repositories

```sh
npm run node:matrix -- --limit 4 --run
npm run node:matrix -- --whole --run
npm run node:matrix -- --reuse WAVE_ID --whole --snapshot --run
npm run node:matrix -- --resume WAVE_ID --run
npm run node:triage -- --wave WAVE_ID --run
```

Use the wave UUID printed by the full run in place of `WAVE_ID`. Reuse starts a new comparison with fresh submission keys. Resume looks up the original submissions using their saved keys. Repeating a resume must preserve accepted jobs. Triage reruns only failing projects, three times each, one at a time. Original failures stay recorded. The matrix exits with code 0 on full success, 1 on project failures and 2 on an incomplete check. The measured suite regularly exits 1.

- [64 repositories](examples/node/suites.json) from 12 owners contributed 149 selected files and 9,246 tests per run. One repository, `jsdom/webidl-conversions`, accounts for 6,975 tests. This is a deliberately selected corpus, so project-level results are more useful than a single test pass percentage.
- Two 4-vCPU development hosts each offered eight slots and 2,048 MiB of guest reservations. Each task used one vCPU and 256 MiB. We used a pinned Node.js v22.24.0 image and a warm runtime Point. The controller ran on host 1. All 64 projects were submitted in a wave with up to 16 simultaneous assignments.
- The comparison used six matched pairs with the same pins. Direct cloning came first in three pairs and second in three. Each snapshot run also built 64 project Points. Builder time is included. Builders are excluded from the count of task VMs. Elapsed time runs from the first PostgreSQL job creation through the last settled result, including queueing and task cleanup. Initial Git fetch, model generation, setup and client downloads are separate.
- Snapshot median was 34.137 s, direct median 24.4585 s. Their relative difference was 28.4%. A later change let the first available host take a single-use suite immediately. Three follow-ups took 23.034, 23.319 and 23.832 s. Time to the first assignment on both hosts fell from 1.8465 to 0.477 s by median. This second comparison was unpaired. One eight-slot diagnostic took 27.508 s. The shipped scheduler includes the newer policy, including when you rerun an older input. No other runtime was benchmarked in this comparison.
- Across the 16 runs, 62 repositories passed every time. `sindresorhus/decamelize` missed a timing limit on ten runs and passed on all three quiet reruns. `wooorm/trim-lines` missed its 30 ms check on every run, including the three quiet reruns. A separate Codex edit passed both original tests and a new suite with 137,257 short inputs and 25 other cases. Run `npm run node:trim -- --run`. Timing thresholds remain machine-sensitive.
- The [earlier batch-size study](docs/node-batches.html) repeated one pinned project. It measures a different question. In a separate [worker-loss test](results/node-recovery.json), we added a delay test to interrupt a specific VM. The controller remained online. Host 1 restarted the interrupted batch from host 2. All other batches ran once. This demonstrates bounded recomputation, with a single accepted result per batch.

### Vary the number of slots on the same two hosts

The [slot comparison](results/node-pressure.json) is a separate experiment from the 16 runs in the film. We reused the same downloaded inputs. Each of 18 waves ran 64 independent suites in 64 new VMs. Every wave included the same 149 files and 9,246 checks. The worker used an existing runtime Point and skipped the extra project Point. We changed the guest memory budget on each host to allow four, six or eight active VMs. Each VM kept its 256 MiB limit. Each possible ordering of the three limits ran once.

| Total slots | Guest budget | Median elapsed | Fastest to slowest | Median slot time | Passed across six runs |
|---:|---:|---:|---:|---:|---:|
| 8 | 2 GiB | 23.378 s | 21.933–24.124 s | 168.6 s | 55,470 / 55,476 |
| 12 | 3 GiB | 22.937 s | 21.901–23.392 s | 243.6 s | 55,468 / 55,476 |
| 16 | 4 GiB | 23.256 s | 22.579–24.264 s | 322.9 s | 55,463 / 55,476 |

The fastest median was at 12 slots. The ranges overlapped. Eight slots took 122 ms longer by median than 16 and used 47.8% less aggregate slot time. Slot time is the sum of database lease durations from assignment through completion. Concurrent leases add to the total. We did not measure resident RAM, CPU consumption or billing. All 1,152 VMs and their writable disks were reclaimed.

`trim-lines` missed one timing check in all 18 runs. `decamelize` missed timing checks in zero, two and four runs at 8, 12 and 16 slots respectively. Run 15 also produced an unexpected order in [p-some](https://github.com/sindresorhus/p-some/blob/59fc9af881d9cbf0aa5d2cb551a82e435b1af1ad/test.js#L226). One check expected `[1, 2]` and received `[1, 3]`. The fixture uses timed promises. The receipt does not explain the cause. These observations are separate from the original 16 runs.

We [repeated all 18 runs](results/node-pressure-repeat.json) using the driver extracted from the English ZIP. All 1,152 additional VM and disk pairs were reclaimed. The two sets of jobs had the same input hash and no shared job, VM or disk identifiers.

| Slots across both hosts | Repeat median | Range | Median total slot time | Checks passed | Runs with a `decamelize` failure |
|---:|---:|---:|---:|---:|---:|
| 8 | 21.915 s | 21.729–22.095 s | 165.9 s | 55,470 / 55,476 | 0/6 |
| 12 | 21.837 s | 21.511–22.818 s | 241.6 s | 55,467 / 55,476 | 2/6 |
| 16 | 23.860 s | 22.425–24.469 s | 325.5 s | 55,458 / 55,476 | 6/6 |

Twelve slots again had the lowest median. Eight came within 78 ms and used 49.0% less aggregate slot time than 16. The `p-some` failure did not recur. The `trim-lines` timing check failed in every run of both studies. Across both studies `decamelize` failed in 0/12, 4/12 and 10/12 runs as capacity increased. Each failed project can have multiple failing checks. The [player](index.html) compares the two studies on the same scale.

For this workload, we would start with four slots per host and retest when the workload changes. Neither study identifies the cause of a failed timing check. The controller shared one host, project placement varied, and both studies used the same two machines.

For the offline plan, run `node bench/node-sweep.mjs`. **The command below temporarily changes the budgets of both workers and starts 1,152 task VMs in waves.** Use a dedicated, idle pair in **Fixed** mode with eight 256 MiB slots per host and no other operator making changes. Replace `WAVE_ID` with a complete default `--whole` suite wave, including failed tests.

```sh
node bench/node-sweep.mjs --reuse WAVE_ID --run
```

The [driver](bench/node-sweep.mjs) records the initial limits, revisions and wave IDs under `.aw/sweeps/`. It checks the queue and limits between runs. On normal completion, cancellation or error it attempts to restore both budgets. It stops if it sees another revision. An abrupt process kill, operator disconnect or unreachable worker may prevent restoration. Check the queue with `npm run -s aw -- doctor --dual --node --idle --wait 95` and inspect **Infrastructure → Settings** on each host before continuing. Our starting values were 2,048 MiB per host and 256 MiB per VM. Recalculate from existing journals offline by passing 18 `--wave UUID` arguments in order to `node bench/node-pressure.mjs`.

### Can each worker choose a different limit?

Open the [36-run replay](docs/admission.html) locally. Select **Wait & compute**, step through the target changes and compare each worker's solid target line with the dashed occupancy line. Orange slots show active or draining work above a lower target. Switch to **GitHub 64** for the pinned Node suites. The controls export the full trial table and per-worker samples as CSV. This experiment is separate from the film and the earlier fixed-limit studies.

[![Active and draining slots on two workers during a reduction](docs/images/admission-en.png)](docs/admission.html)

At 15.860 seconds in the first adaptive mixed trial, the database showed 151 queued tasks, nine active leases and 80 ended leases. Worker 2 held six slots with a target of five. Four leases were active and two slots were still draining. The controller kept the earlier work and waited for free slots.

Each development host has four logical CPUs. Each guest gets one vCPU and 256 MiB. Fixed 8 permits four guests per worker with a 1,024 MiB budget. Fixed 16 and Adaptive allow up to eight with a 2,048 MiB budget. On each of the two workloads, the three conditions ran once per block in each of the six possible orders. Every trial started and ended with both workers idle. The 36 trials used 5,472 distinct task VMs and writable disks. We verified reclamation separately from the result timestamps.

| 64 projects per trial | Elapsed | Queue p95 | CPU busy | CPU wait | Failed checks across six runs | Runs with a decamelize failure |
|---|---:|---:|---:|---:|---:|---:|
| Fixed 8 | 23.1295 s | 15.925 s | 94.765% | 27.720% | 6 | 0/6 |
| Fixed 16 | 24.3445 s | 13.0595 s | 94.780% | 71.225% | 12 | 4/6 |
| Adaptive | 23.796 s | 15.8435 s | 92.150% | 26.090% | 6 | 0/6 |

The [GitHub trials](results/admission-github.json) used the same 149 files and 9,246 checks each time. All 18 trials missed the performance check in `trim-lines`. Six additional misses came from performance checks in `decamelize`. Adaptive admitted at most eight tasks across both workers in this workload and was faster than Fixed 8 in only two of six matched blocks. Small samples, overlapping times, varying project placement and a controller sharing the first host limit what we can infer. The results do not identify the cause of any single failure.

The [synthetic trials](results/admission-mixed.json) alternate 80 waits of 1.2 seconds each, 80 arithmetic tasks and another 80 waits. Each input gets its own Python VM. The [driver](bench/adaptive-work.mjs) checks the expected integer for each task, a single successful attempt and a reclamation timestamp. The workload models changes in CPU demand. It includes no external services or model inference. In the six adaptive runs, the two hosts added slots on 64 decisions and reduced targets on 29. Across the twelve host runs, the last reading before computation ended was four slots eleven times and three once. By the end of the final waiting phase, all twelve showed six or seven.

| 240 synthetic tasks per trial | Elapsed | Queue p95 | CPU busy | CPU wait | Peak leases across six trials |
|---|---:|---:|---:|---:|---:|
| Fixed 8 | 60.5845 s | 56.207 s | 67.425% | 20.885% | 8 |
| Fixed 16 | 45.182 s | 41.7255 s | 90.405% | 55.485% | 16 |
| Adaptive | 50.1585 s | 46.4775 s | 82.130% | 31.200% | 15 |

All 4,320 arithmetic and waiting tasks returned the expected values. Fixed 16 was fastest in every block of this workload. Adaptive cut median elapsed time by 17.2% relative to Fixed 8. Compared with Fixed 16, it took 11.0% longer and reduced the CPU wait share by 24.285 percentage points. The two workloads favor different fixed limits.

Elapsed time uses the first database job creation and last job completion in a trial. Source retrieval is excluded. Queue wait is the time from each job's creation to its task's first lease. We take the 95th percentile by nearest rank within each trial. The table reports medians of the six trial values per column. Host CPU readings use complete intervals between one second after the start and one second before the end, weighted by interval length across both workers. [CPU busy](https://man7.org/linux/man-pages/man5/proc_stat.5.html) counts guest time once. [CPU wait](https://docs.kernel.org/accounting/psi.html) measures time when at least one task needed a CPU and had to wait. Both can be high at once. This includes work outside the VMs.

The [controller](app/main/admission.mjs) opens at most one slot at a time when three or more saturated measurements show queued work and spare CPU. Two high-pressure measurements can reduce the target. A two-second cooldown separates ordinary changes. Each worker keeps its own state. Resource holds and guest reservations still apply. The controller uses sustained demand for scaling. Queue percentiles are calculated after a trial.

For offline inspection, run `node --test tests/adaptive-runs.test.mjs`. To see the workload sizes without submitting anything, run `node bench/compare-admission.mjs` and `node bench/compare-admission.mjs --mixed`.

**Live reproduction temporarily changes both worker policies and memory budgets.** Start on a dedicated, quiet pair with both workers set to Adaptive, 256 MiB per VM, 2,048 MiB per host and a ceiling of eight slots. Use the ID of a complete pinned `--whole` run from two fixed workers for `WAVE_ID`. Each of the following commands starts a full study. They launch 1,152 and 4,320 task VMs respectively.

```sh
node bench/compare-admission.mjs --reuse WAVE_ID --run
node bench/compare-admission.mjs --mixed --run
```

The [driver](bench/compare-admission.mjs) reports a directory under `.aw/comparisons/` for each study. Its name is the study ID. Keep the accompanying matrix journals. `node bench/admission-report.mjs --study STUDY_ID > report.json` rechecks the local inputs, revisions, leases, measurement history and restored policies before exporting a report without raw host or VM identifiers. Normal completion and handled interruptions attempt to restore both initial settings. A lost operator process or a competing edit can prevent that. After interruption inspect **Infrastructure → Settings** and run `npm run -s aw -- doctor --dual --node --idle --wait 120` before further work.

### How many slots should the first batch get?

[Replay the initial 42 runs](docs/starts.html) or [compare the same batch size across two wait durations](docs/starts.html#matched). Each view has its own CSV. **Workload shift → Target slots** shows the controller reducing an overestimate. Worker selection changes the traces and point readings. The cards summarize the entire scenario.

[![Measured starting limits, queue delays and concurrent leases](docs/images/starts-en.png)](docs/starts.html)

The controller can consult up to five compatible observations per worker. It checks up to 24 recent completed profiles from the same family over 14 days. Successful work needs complete cleanup and no retries. CPU time, CPU pressure and queue-to-lease times are distinct signals. Only intervals with one job on a host contribute CPU samples. After the recorded comparison, a mixed-workload drill showed that a brief solo period could still leave a recommendation based on a queue affected by competition. The controller now excludes a worker's entire observation on overlap or reconnection. It also checks that exclusive intervals cover at least half the run. All history observations in the 42 trials and four Node runs meet that coverage requirement. Host processes, including the database on one host, still contribute to CPU readings. The [matching code](app/main/workload.mjs) checks the runtime, program shape, input scales, VM grouping and host configuration. The [first-lease decision](app/main/starts.mjs) checks live capacity again. The host can lower its limit while earlier guests finish.

#### Measured comparison

Each cell compares **live feedback alone → live feedback with history**. Each condition has six pairs with identical inputs inside each pair. Each policy ran first three times. Only the history policy collects observations for subsequent predictions. The two arms share the same live controller. Both hosts have four logical CPUs and a limit of eight 256 MiB guests each.

| Inputs | First slots | Ninth lease (s) | Queue p95 (s) | Completion (s) | CPU wait | Faster with history |
|---|---:|---:|---:|---:|---:|---:|
| Short wait, 72 | 8 → 9 | 1.7325 → 0.8945 | 15.2595 → 15.5295 | 18.9345 → 19.205 | 25.255% → 25.84% | 1/6 |
| Long wait, 48 | 8 → 11 | 1.72 → 0.3015 | 17.443 → 15.033 | 23.306 → 22.8915 | 11.705% → 12.295% | 6/6 |
| Compute, 64 | 8 → 8 | 1.789 → 1.817 | 13.046 → 12.7265 | 14.645 → 14.438 | 33.79% → 34.82% | 2/6 |

For short waits, the ninth lease came 838 ms earlier by median but completion took 270.5 ms longer. For long waits, the difference between completion medians was 414.5 ms faster with history. The median within-pair difference was 455.5 ms faster. In the compute trials both policies always started with four slots per host. Completion medians differed by 207 ms in favor of history, yet the median within-pair difference was 41 ms slower. The data do not establish a general speedup.

The [initial 29 runs](results/learned-starts.json) include three training runs, 12 pairs and two workload shifts. Short waits are 1.96–2.428 seconds per input. Each compute input sums 4,656,000 integer remainders. The [13-run follow-up](results/learned-long.json) had its own training run and six additional pairs. We changed both the batch size and waiting time, to 4.60–5.068 seconds. Compare the policies within each condition. These are synthetic Python jobs run on real Virtax machines. All 2,800 task VMs and writable disks were reclaimed. Training and shift trials do not enter the pair statistics.

The table gives medians per condition. First slots sum the initial admission limits on both hosts. We added the ninth lease as an exploratory startup metric during the first study because eight leases fill both CPU baselines. Queue p95 is the 95th percentile of per-task times to first lease. Completion runs from database acceptance to settlement. It excludes pre-insert syntax analysis and client network time. Cleanup acknowledgments are checked separately. The recorded CPU wait fraction weights complete host intervals by duration, skipping the first and last second. Individual traces start at the first available reading.

An input flag changed the behavior of a third function from waiting to computation. Both hosts began with six slots. The first host reduced its limit at 2.016 seconds and reached four at 9.638 seconds. The other host cut to four at 1.661 seconds. Both began the next run at four because earlier observations disagreed. CPU wait measured 38.96% and 29.53% in those runs. This example demonstrates a mistaken prediction and correction. There are only two observations.

Faster completion can occupy more slots. In the original long waits the median total lease time rose from 265.3785 to 271.9015 seconds (+2.46%). The median of mean concurrent leases rose from 11.31 to 11.85. Sum each attempt’s lease duration, counting overlapping intervals separately, then divide by the total elapsed time to get mean concurrency for that run. Leases include launch time and exclude disposal after the attempt ends. CPU seconds and billing costs require separate measurements. Both replay CSV files include `total_lease_ms` and `mean_concurrent_leases`.

#### Does the result hold with 48 inputs in both conditions?

[Switch to the equal-size trials](docs/starts.html#matched) or inspect the [separate record](results/learned-matched.json). We ran this follow-up after adding the overlap exclusion. Both durations used the same 48 integer inputs within a round. The Python code varied its base sleep from 1.96 to 4.60 seconds and added the same 0–468 ms offset for a given input. These waits model a delay. They make no external service calls.

Each duration began with a new 96-input training run and no matches on either host. The next eight rounds used four combinations each. Each duration went first four times. Within each duration each policy went first four times. The rows below compare **live feedback alone → live feedback with history**. Each pair uses identical inputs and the same function. Across rounds, values and local names change. A run can inform the next forecast, so these pairs do not represent independent users.

| Duration | Initial slots | Queue p95 (s) | Completion (s) | Median paired change (ms) | Faster with history |
|---|---:|---:|---:|---:|---:|
| Short | 8 → 11 | 10.332 → 10.097 | 13.654 → 13.1825 | −483.5 | 5/8 |
| Long | 8 → 11 | 17.314 → 15.288 | 23.307 → 22.7415 | −495 | 7/8 |

The paired change subtracts the live-only time from the time with history for each input pair, then takes the median. Completion medians fell 3.45% and 2.43%. Median total lease time rose from 138.346 to 146.442 seconds (+5.85%) and from 262.6165 to 269.241 seconds (+2.52%). This follow-up reclaimed 1,728 fresh task VMs and writable disks. We checked for duplicate identifiers across all 4,528 VMs and all 4,528 disks in both views. The different campaigns do not establish a batch-size cutoff.

In short-wait pair 7, host 1 used five prior recommendations of 5, 6, 7, 6 and 7. An earlier recommendation of 4 had left the five-run window. Host 1 now admitted 6, host 2 admitted 7. Starting at 13 took 13.312 seconds, 169 ms longer than starting at 8. The new observation on host 1 recommended 4.

The last long-wait pair illustrates a separate risk. With history, queue p95 fell from 17.422 to 15.187 seconds while completion took 24.233 seconds instead of 23.322. An earlier lease can still finish later.

#### Pinned Node.js suites

We also ran [two pinned suites](examples/node/suites.json) twice each with one file per VM. Both hosts found the prior observation specific to each project and kept four initial slots. The [four receipts](results/learned-node.json) cover 1,318 passing checks, 118 distinct VMs and 118 distinct writable disks. The second pass hit the prepared project cache on all 59 files. That makes these useful matching checks, with a cache difference that precludes attributing elapsed time to history.

| Project | Files per run | Checks per run | First run | Second run |
|---|---:|---:|---:|---:|
| tj/commander.js | 32 | 387 | 11.079 s | 10.044 s |
| fastify/busboy | 27 | 272 | 10.464 s | 9.159 s |

#### Reproduce or inspect the observations

Run these checks offline after installation. They rederive the forecasts, comparisons, resource uniqueness and suite totals from the included records.

```sh
node bench/history-report.mjs
node bench/history-report.mjs --summary
node bench/start-suites.mjs
node --test tests/workload.test.mjs tests/learned-starts.test.mjs
node bench/learned-starts.mjs
node bench/learned-starts.mjs --long
node bench/learned-starts.mjs --matched
```

For a live measurement, use two dedicated idle workers with adaptive control, four logical CPUs and eight 256 MiB slots each. The following comparisons temporarily turn history on and off and attempt to restore the original flags at the end. If another operator changes the settings or the process is killed, check both policies and the idle state before resuming. Each command prints its private directory under `.aw/history/`.

```sh
node bench/learned-starts.mjs --run
node bench/learned-starts.mjs --long --run
node bench/learned-starts.mjs --matched --run
node bench/history-report.mjs PRIVATE_TRIAL_DIRECTORY > comparison.json
```

Export each directory separately. The exporter rechecks private receipts, exact workload inputs, expected output values, leases, cleanup, policy revisions and restoration. It replaces machine and disk identities with digests and uses relative times. The offline verifier can check consistency of the exported records. Checking the original replies and cleanup acknowledgments requires the private trial directory.

For the Node.js repeatability check, enable **Adaptive · use prior runs** on both workers and run `node bench/start-suites.mjs --run > suites.json`. This fetches the pinned repositories, submits four jobs and checks the results. Existing matching profiles and warm project cache entries can differ from those in the recorded experiment.

### Check a failure on both hosts

The [matched trials](results/node-paired.json) revisit all three failed projects in run 15 of the slot study. Each pair had an overlapping lease on each host. All 18 additional task VMs were reclaimed.

| Suite | Run 15 | Host 1 · three repeats | Host 2 · three repeats |
|---|---:|---|---|
| p-some | 100/101 | 101/101 every time | 101/101 every time |
| decamelize | 31/32 | 32/32 every time | 32/32 every time |
| trim-lines | 1/2 | 1/2 every time | 1/2 every time |

The first two failures did not recur in those checks. They remain failures in run 15. We do not infer the cause from a later pass.

`npm run node:triage -- --wave WAVE_ID --run` repeats each failed suite three times, one at a time. The scheduler may send all three to the same host. For a wave with one batch per failed suite, request three pairs instead.

```sh
npm run node:triage -- --wave WAVE_ID --paired
npm run node:triage -- --wave WAVE_ID --paired --run
```

The second command submits two copies together when the fleet is idle. It checks both worker IDs and the overlap between their PostgreSQL lease intervals. Overlapping leases can include setup and cleanup. They do not prove that particular JavaScript instructions ran at the same time. If both copies land on one worker, the intervals do not overlap, or the jobs need additional attempts, the journal records the placement and the command exits with code 2. The original result, ordinary retries and paired trials keep separate records. Repeating the same command recovers its prior decisions. Inspect `.aw/triage/WAVE_ID/paired/evidence.json` before sharing any data.

If one of the three pairs lacks a valid comparison, the current client labels the whole project `incomparable`. To start a new independent diagnostic, use `npm run node:triage -- --wave WAVE_ID --paired --series 1 --run`. Each number from 1 through 999 uses separate keys under `paired-N/`. Reusing a number resumes that series. Leave the original failed wave and any unmatched pairs on record.

We caught a [same-host pair](results/node-pair-placement.json) while rechecking the first wave of the second slot study. Only five of six pairs ran on distinct hosts. Host 1 took both copies of `decamelize` 114 ms apart. Its leases overlapped by 3.545 seconds. The earlier client reported the six passing test counts and `same_host`, then exited with code 2. That observation cannot establish a two-host comparison.

The [queue](app/main/buffer.mjs) had skipped its sharing rule with only one pending grant. We [reproduced the polling order](tests/buffer.test.mjs) and now give the idle peer a bounded opportunity to take that last grant. We tried five fresh series on the same original wave. All 30 pairs used distinct hosts with at least 1.303 seconds of lease overlap. All 72 diagnostic VMs and writable disks across the earlier and later runs were reclaimed. The scheduler can still fall back to one host when the other stops polling, so we check the actual leases every time.

After that change, we [retested all 64 repositories](results/node-placement-tail.json) three times. Elapsed times were 24.267, 22.798 and 23.799 seconds. Workers split the projects 32/32, 32/32 and 37/27. The median was 0.337 seconds higher than the earlier three-wave measurement. We found no clear speed advantage for large waves. The three runs and six quiet rechecks reclaimed 198 task VMs.

### Shared files and locked dependencies

For a one-host check, run `npm run proof -- --run --manifest examples/node/pino.json`. The [original Pino suite](examples/node/pino.json) has 73 selected upstream checks. Expect 72/73, 73/73 and 73/73. The distributed experiment adds two reviewer checks, so its totals are different.

On an idle two-host console, run each command separately.

```sh
npm run node:boundary -- --run
npm run node:dependencies -- --run
```

The [first experiment](results/node-boundary.json) creates two identical [test files](examples/node/scratch.test.mjs). Each checks the permissions of a pinned npm helper and exclusively creates the same path under `/tmp`. The names collide across fresh processes in a shared VM (3/4). Separate writable clones pass 4/4. These controls use our code and the Pino package metadata. They do not describe a Pino bug. In the console, use **Compare separate VMs** to make this comparison for a failed, reclaimed multi-file suite. A changed result can also reflect timing or other variation. The original decision is preserved.

Next the command adds one copy of the control to the real Pino regression. The upstream change fixes a failure in how error objects are serialized. Three reviews passed 74/75 on the original, 75/75 on the fix and 75/75 on a fresh replay. The last two reviews reused cached project Points. Every task received a different VM and writable disk. All 12 task VMs across the two controls and three reviews were reclaimed.

The [operator importer](app/cli/npm-source.mjs) fetches exact npm versions over HTTPS, verifies the SHA-512 of each archive and reads only the selected regular files. A lock may name up to 12 packages, one version per name, 32 files per package and 96 package files in total. The 384 KiB job limit still applies. The [validator](app/shared/node-packages.mjs) checks the supplied dependencies and version ranges. The root can select only the dependencies it needs. Required dependencies of those packages must be present. The guest sees read-only files. No guest npm install, network fetch or package lifecycle step is needed. A direct API client supplies file bytes and is responsible for checking their provenance.

### Capacity changes the batching decision

We [selected six projects](examples/node/dependencies.json) that load pinned npm files, including a scoped package and a transitive dependency. Each experiment alternated the order across six pairs. A wave ran 185 checks from 12 files. The controller measured from first job creation through final cleanup. The initial downloads took 2.134 s and 1.605 s respectively and are excluded.

| Capacity per host | One VM per project, median | One VM per file, median | Project placements |
|---|---:|---:|---|
| [8 slots, 2,048 MiB](results/node-dependencies.json) | 3.697 s | 3.545 s | All six on host 1 |
| [3 slots, 768 MiB](results/node-capacity.json) | 2.628 s | 4.401 s | Three on each host |

The first available worker could claim all six single-batch suites at once. With three slots per host the same suites spread over both hosts, and the 12 file VMs ran in waves. Placement, parallelism and Point hits all matter. The first experiment had warm Points, and one file run in the second built a project Point. Each condition reclaimed all 108 task VMs. All 24 waves passed 185/185. This is one workload on two small hosts. A 3-slot limit is not a universal recommendation.

Use `npm run node:dependencies -- --run` at the desired capacity. The script records the worker settings and rejects changes during a campaign. Before a comparison, run `npm run node:matrix -- --manifest examples/node/dependencies.json --per-file --run` once to warm the project cache. Set limits only on idle dedicated workers and restore them afterwards. To recheck a saved campaign without new work, run `npm run node:dependencies -- --saved PACKAGE_RUN_UUID` in the same checkout.

### Sharing a small wave across hosts

The [revised scheduler](app/main/scheduler.mjs) limits how many IDs a worker reads when the pending grants are all initial, independent, single-batch Node suites. It takes account of occupied slots. A busy host can yield for up to 360 ms before its next eligible poll can take work again. An isolated request can start immediately on either idle worker. When a pair arrives together or in two successive deliveries, an idle peer gets a chance at the remaining grant. A saturated fleet and a single available worker skip this delay. The database still checks the job limit, retry ownership and lease.

We repeated the [same six pairs](results/node-balanced.json) with eight slots per host. Each project run placed three jobs on each host. The median fell from 3.697 s to **2.5585 s**. File-by-file runs took a median 3.524 s, with a slowest run of 6.792 s. Waiting for one VM to reach the running state took 5.411 s in that run. We kept that observation. The initial 1.738 s download was separate. Across all three experiments, 36 waves passed 6,660 checks and reclaimed 324 task VMs. These are sequential before-and-after measurements. Hardware and load can affect the difference.

We also [retested the 64 repositories](results/node-placement.json) three times. The median was 23.462 s, close to the previous 23.319 s. We saw 9,245, 9,243 and 9,245 passes out of 9,246. In the second run two timing checks failed in `decamelize` and one failed in `trim-lines`. On three quiet retries each, the former passed 32/32 every time and the latter stayed at 1/2. All 192 task VMs and all six diagnostic VMs were reclaimed. These runs are separate from the 16 runs in the video. To generate this follow-up table from new journals, run `node bench/node-placement.mjs --wave A --wave B --wave C --triage B` with your wave IDs after running `node:triage` for B.

### Known fixes and model-generated edits

```sh
npm run node:matrix -- --manifest examples/node/patches.json --whole --run
npm run node:export -- --wave PATCH_WAVE_ID --check-upstream
npm run node:agents -- --run
npm run node:agents -- --retry-from FIRST_ID --run
npm run node:agents -- --retry-from SECOND_ID --rewrite --run
npm run node:agents -- --retry-from THIRD_ID --rewrite --hints examples/node/reviewer-hints.json --run
```

Replace each identifier with the corresponding printed UUID. Run one experiment at a time. The [15 historical examples](examples/node/patches.json) supplied known fixes against failing originals. The 29 selected files yielded 387/446 baseline passes, 446/446 after the change and 446/446 on replay. The exporter applied the downloaded diffs to pinned Git trees in temporary indexes and checked the bytes of the edited files. For `npm/abbrev-js` and `npm/npm-normalize-package-bin` the test revision is a later port to `node:test`. All pins are explicit.

For the [ten guided tasks](examples/node/agents.json), the model received a chosen source range and a requirement. No historical candidate was available to that path. A later round supplied trusted counts and a reviewer-selected regression label, followed by a prompt reordering and then [reviewer hints](examples/node/reviewer-hints.json). Already accepted projects dropped out. Unchanged and repeated drafts stayed visible without spending another VM.

| Local Qwen2.5-Coder Instruct, Q4_K_M | Initial pass | After four rounds | Distinct proposals | Rejected proposals | Task VMs |
|---|---:|---:|---:|---:|---:|
| 1.5B | 0/10 | 2/10 | 16 | 14 | 34 |
| 7B | 4/10 | 8/10 | 20 | 12 | 48 |

Every one of the 26 rejected proposals returned HTTP 409 on patch download. All ten successful responses matched their reviewed patch bytes. Models can repair the same project. These ten responses are **not** ten distinct solved tasks. The 7B first round took 188.615 s for sequential fetch and drafting, followed by 9.183 s for parallel verification. The model was the larger time cost. The later [extra checks](results/node-contract.json) found an error in a previously accepted edit. None of these trials measure autonomous bug discovery or general model quality.

The packaged two-host service uses [the 1.5B model](ops/model.sh). The 7B run used a separate temporary CPU-only llama.cpp server and the [pinned model](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/blob/13fb94bfda8c8cf22497dc57b78f391a9acb426a/qwen2.5-coder-7b-instruct-q4_k_m.gguf). To evaluate a separately configured, trusted local llama.cpp socket, set `AW_MODEL_SOCKET` to its absolute Unix socket path and `AW_MODEL_LABEL` to its model label. Add `--local-socket` on each agent command. The operator needs access to the socket. The VM workers need neither model weights nor model credentials.

## Boundaries

The target is reviewed, small `node:test` projects. A manifest selects up to 96 files, 32 test files, eight editable paths and eight changes. Patch reviews use JS, CJS, MJS and JSON, with 128 KiB per plain file and 384 KiB per serialized job. Read-only suites additionally support bounded data fixtures. There is no shell step, arbitrary npm installation, TypeScript compiler, external test service or general CI replacement. Each file runs in a fresh Node process within its version's batch. Processes in a batch can interact. Use a smaller batch for stronger separation.

The system checks test-runner evidence and repeatability. It cannot guarantee that arbitrary hostile tests tell the truth, that a change is safe, or that every edge case is covered. Keep all credentials out of fixtures and review diffs before use. Source and diagnostics remain in PostgreSQL and local operator journals. The system assumes a trusted operator.

## A controller failure during patch review

In a [separate drill](results/node-handoff.json), both servers ran a temporary controller candidate, PostgreSQL 16 and Redis. A single Virtax worker on host 2 had two 256 MiB slots. The operator laptop supplied a third vote and forwarded the lab channels. The application implements [voting](app/ha/voter.mjs) and [leadership](app/ha/member.mjs) and checks [writer authority](app/ha/guard.mjs) at the controller. See the [setup and exact command](SETUP.md#5-optional-controller-handoff-drill).

| Controlled fault | New controller ready | Worker reconnected | Synchronous rejoin after restart or reconnection |
|---|---:|---:|---:|
| Host 1 lab services stopped | Host 2 in 14.141 s | 17.398 s | 22.031 s |
| Host 2 lab vote and replication paths disconnected | Host 1 in 13.310 s | 14.819 s | 22.795 s |

The first two times start at fault injection. The last starts when waiting for the repaired pair. They are individual observations. Immediately before stopping the services, two Fastify batches had finished, two were active and eleven were queued. The same key returned the original job. Changing its input returned HTTP 409. The original, control, fix and fresh replay passed 24, 24, 25 and 25 of 25 checks respectively. Five additional batches were for the replay.

The new controller also handled two npm reviews. After the second switch, all three receipt digests matched. The two approved patches and their [review notes](results/node-review.md) were byte-identical to the earlier downloads. The rejected draft still returned HTTP 409 for both. [The verifier](ops/ha/reviews.mjs) reconstructs the expected Git patches independently and checks the complete attempt record. The test reclaimed 26 task VMs with distinct disks. Its final inventory had zero machines, Points or writable disks.

We observed no simultaneous leaders in 27 election samples. Sampling cannot exclude shorter overlaps. This was a service interruption with a surviving worker. We did not power off a host, disconnect the operator computer or switch the main deployment. The default console still has a single controller.

We [repeated the drill from the English distribution](results/node-handoff-repeat.json). The new controllers were ready after 14.246 s and 13.044 s. Worker reconnection took 15.766 s and 16.190 s. After restoring each peer or link, synchronous replication took another 34.549 s and 21.765 s, respectively. Both experiments produced the same decisions, scope digests, patch bytes and review notes using 52 distinct task VMs. Each run created new job IDs. We observed one primary at most in 55 samples across both experiments. Neither drill tested a physical host outage.

In a [third drill](results/node-handoff-ack.json) the lab deliberately ignored two successful voter replies during the second host's return to synchronous replication. One retry completed that transition in the same term, 1.261 s after the retry event. The later partition still forced the isolated writer to stop. Controllers became ready in 13.494 s and 12.346 s. Catch-up took 21.575 s and 22.596 s. We saw the elected term in all 23 and 24 catch-up samples. The three reviews matched the earlier decisions, including both patch hashes, and all 26 new task VMs were reclaimed. These samples cannot establish uninterrupted service.

In the [fourth Node.js drill](results/node-handoff-renew.json), the isolated controller ignored two replies to a replication transition and four more replies over two lease renewals. The transition completed 830 ms after its retry. A fresh majority renewed the existing authority 2.772 s after the first masked round began. This is a measured interval within the lease, not an outage duration. When we subsequently cut the links, the isolated writer stopped. The two switches took 14.044 s and 12.848 s to accept work. All 49 catch-up samples showed the elected term. Across the four Node.js drills we reclaimed 104 distinct task VMs and writable disks. All four returned the same decisions and the same bytes for both permitted downloads.

We [repeated the combined fault after enabling connection reuse](results/node-handoff-reuse.json). The controllers accepted work in 13.473 s and 11.800 s. Workers reconnected in 15.759 s and 16.310 s. Replication caught up in another 26.451 s and 26.970 s after we restored the services or links. All 48 catch-up samples retained the elected term. We saw at most one writer in 71 observations.

Two renewal rounds missed their deadline and one pair of requests overlapped **before** fault injection. Counting any overlap in the term could credit the wrong event. The [checker](ops/ha/topology.py) now requires an overlap after the second masked round starts and before recovery. A [negative test](tests/test_ha.py) removes just that overlap while keeping the earlier one. In this trace, after two discarded replication replies the retry succeeded in 464 ms. We then discarded four renewal replies. A separate request started 604 ms after the second masked round began and renewed the lease 2.646 s after the first round began. The later partition forced the old writer to stop. We cannot attribute the two earlier misses to a specific cause.

Across all five Node.js drills, [the cross-check](tests/node-handoff.test.mjs) verifies the decisions, patch and note bytes, and the reclamation of 130 distinct task VMs and writable disks. None of the five drills powered off a physical server.

### What a handoff does not prove

During a [separate mixed-workload exercise](results/controller-failover-review.json), the same temporary writer returned in a higher term before its peer finished catching up. In [another attempt](results/controller-failover-interrupted.json), after recovering a stale replica, the routing check failed when the third voter stopped. We had verified 21 inputs at that point. The run ended without a final inventory or enough data to determine whether the writer or the health probe was unavailable. Neither incident is evidence of continuous availability.

On a [repeat with event capture](results/controller-failover-observed.json), the final rejoin missed two renewals. Host 2 fenced itself when its lease expired, then won the next term. The observer recorded 14 samples without a confirmed serving writer. We recovered all 22 inputs and reclaimed all 22 attempts. The continuity check failed. We did not identify which network or scheduling conditions caused the missing replies.

The [election code](app/ha/lease.mjs) now sends to all three voters and can complete a ballot, renewal or replication transition as soon as its own vote and one independent matching vote arrive. Waiting for a silent third participant had cost a valid pair its remaining lease time in a [controlled test](tests/ha.test.mjs). This test establishes a failure mode. It cannot establish the cause of the earlier observations. A later [mixed-workload test](results/controller-failover-paused.json) kept the writer through both a 12.721 s pause and a shutdown of the third voter. It failed after a separate restart of that voter. The writer reached the waiting state after two consecutive renewal misses. This run used the first available majority but still waited for each renewal attempt to finish before starting the next.

The [supervisor](app/ha/member.mjs) can start a second renewal when at most 2.4 s remain and the pending one has taken at least 600 ms. At most two rounds may await confirmation. Each must get its own majority before expiry. Late replies cannot revive a revoked or expired lease. The lab records recent role samples and filtered controller events on failure.

One [repeat with overlapping renewals](results/controller-failover-trace.json) finished all 22 inputs. In the [very next trial](results/controller-failover-silent.json), host 1 stopped serving while the third voter was paused. We verified 21 inputs before this failure. The last input had yet to be submitted. That trial has no final inventory.

### Checking the voting connection

We reproduced a separate transport issue on Node.js 22.23.4 and 26.13.0. A certificate check supplied on each HTTPS request prevented the client from reusing its socket. Giving each peer a dedicated [agent with the same certificate checks](app/ha/voter.mjs) reduced 24 local handshakes to two. We observed this twice on each Node version. The first two requests open one connection to each peer. The [loopback test](tests/ha-wire.test.mjs) verifies reuse for the remaining 22 requests, checks rejection of a different voter certificate and exercises an unresponsive connection. New voters are still in their startup quarantine during these requests and must reject the renewals. This test measures connection reuse only.

We then ran the [same mixed workload](SETUP.md#optional-mixed-workload-recovery-check) on the two development servers. We kept the 1,450 ms request timeout, 5,200 ms local authority window and 9,000 ms grant unchanged. Run `node bench/voter-report.mjs` from the package root to [recalculate the counts and medians](bench/voter-report.mjs).

| Trial | Calls reusing a connection | Approvals / calls | Timeouts | Median approval | Overlapping renewals |
|---|---:|---:|---:|---:|---:|
| [Before pooling](results/controller-failover-links.json) | 0/432 | 32/34 | 2 | 1,260.5 ms | 9 |
| [Per-peer pool](results/controller-failover-reuse.json) | 310/410 | 36/36 | 0 | 644 ms | 0 |
| [Pool, English ZIP](results/controller-failover-reuse-repeat.json) | 292/390 | 36/36 | 0 | 646.5 ms | 0 |

The reuse and overlap columns cover the whole drill. The middle three columns cover only host 1 renewing with host 2 in term 4. We paused and then stopped the third voter during this term while leaving the two data servers connected. Medians exclude unsuccessful calls. Other phases deliberately sever links or stop a server.

Both runs with the new client finished and reclaimed 22 attempts each. Across 118 catch-up samples following six controller switches, we saw the elected term every time. We measured the deliberate outage for the stale replica separately. Outside term 4, one data-peer call timed out in the first pooled run and two in the repeat. The laptop relayed the traffic over SSH. These observations come from three sequential trials on a variable network. They cannot establish the cause of every earlier expiry or predict uptime.
