# How long should a worker keep a Virtax Point?

We varied the number of hosts that accept jobs and the time workers keep an untouched source Point for the next phase. A Point is local to its worker. Keeping one longer can avoid a rebuild on that host. It cannot help a replay sent to another host.

**Decision.** When exactly one Node.js worker accepts work, keep an extra Point for up to 15 seconds after a baseline or candidate. With two available workers, use the ordinary cache. The [controller](../app/main/router.mjs) makes that choice on each assignment. An explicit `--replay-window-ms 0` or `--replay-window-ms 15000` overrides it. The [worker](../app/worker/node-projects.mjs) always releases the task VM and disk. Its normal cache keeps two idle source Points for up to 90 seconds. Extra entries count toward a ceiling of eight idle Points or the worker's slot capacity, whichever is lower, subject to the two normal entries. Cleanup runs on a sweep. Pressure can evict idle entries sooner.

## One release, two settings

[16 waves in balanced order](../results/fleet-crossover.json) used one release. In these eight paired comparisons, each pair had the same eight inputs and serving host count. We reversed the order within each host count. With one worker the 15-second setting won all four pairs and reduced the median by 22.5%. With two it won two pairs, lost two and increased the median by 4.1%. Lower build counts did not consistently predict a faster result.

| Setting | Serving hosts | Elapsed s | Sum of lease s | Point builds | First lease s | Peak leases |
|---|---:|---:|---:|---:|---:|---:|
| Extra window off | 1 | 35.135 | 100.428 | 21.5 | 3.9133 | 3 |
| Extra window off | 2 | 20.349 | 95.044 | 14.5 | 0.687 | 7 |
| 15 seconds | 1 | 27.2295 | 82.061 | 7 | 3.707 | 3 |
| 15 seconds | 2 | 21.188 | 93.792 | 13 | 2.161 | 7 |
| Automatic, separate run | 1 | 26.6705 | 77.4465 | 7 | 3.841 | 3 |
| Automatic, separate run | 2 | 20.276 | 99.4075 | 16 | 0.6298 | 7 |

Each row is the median of four waves. First lease is the median of the per-wave median across jobs. Peak is the maximum number of simultaneous PostgreSQL leases inside a wave. A fractional value is possible when taking the median of four samples. The last two rows were collected **after choosing the defaults**. Keep them separate from the controlled comparisons.

| Pair | Hosts | First setting in seconds | Off, s | 15 seconds, s | Elapsed change, s | Build change |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 0 | 36.554 | 27.56 | -8.994 | -14 |
| 2 | 2 | 0 | 24.782 | 23.696 | -1.086 | -3 |
| 3 | 2 | 15 | 20.041 | 22.238 | 2.197 | -6 |
| 4 | 1 | 15 | 34.295 | 26.772 | -7.523 | -15 |
| 5 | 2 | 0 | 20.657 | 20.138 | -0.519 | -2 |
| 6 | 1 | 0 | 31.511 | 26.899 | -4.612 | -14 |
| 7 | 1 | 15 | 35.975 | 29.496 | -6.479 | -17 |
| 8 | 2 | 15 | 19.041 | 19.061 | 0.02 | 1 |

Each change subtracts the off value from the 15-second value. A negative change favors keeping the Point longer. The last pair differed by only 20 ms. Four pairs per host count on shared virtual servers do not justify a universal speed claim.

## Check the chosen defaults

[Eight later waves](../results/fleet-automatic.json) supplied no retention option. We verified the chosen setting in all 192 attempt records. One serving host took 26.6705 s by median and two took 20.276 s. The elapsed reduction was 24% and the two-host run finished first in 4 of four adjacent comparisons. Both servers stayed provisioned the whole time. We paused new work on worker 2 in the one-host condition. The controller, PostgreSQL, Redis and worker 1 stayed on host 1.

Two [earlier](../results/fleet-before.json) [series](../results/fleet-after.json) had different concurrency targets and ran at different times. Enabling the window coincided with a 11.2% improvement on one host and a 7.1% regression on two. Two-host cumulative lease time increased 36%. That confound prompted the paired experiment. The 16 earlier waves are included for transparency.

## What was measured

- **40 scored waves** covered 320 jobs, 960 distinct task VMs and 960 distinct writable disks. Setup runs are excluded. Each wave used the first eight repositories in [the fixed input list](../examples/node/patches.json) once each. There were 22 selected files and 385 expected checks per phase, with one baseline, one known candidate and one fresh replay per project. This is a scheduling experiment with fixed edits. It does not measure model quality.
- The controller timed the interval from first accepted job to last terminal result, including queueing. Git fetches, local parsing and model calls are outside it. Each worker had a 2,048 MiB task budget and a 256 MiB VM size. The adaptive limit could choose fewer than eight concurrent leases. Both hosts used Node v22.24.0.
- The trial [collector](../bench/fleet-usage.mjs) checked fresh VM and disk identities, test results, cleanup, patch bytes, accepted hosts and the [usage ledger](../app/shared/usage.mjs). [Verification](../tests/fleet-evidence.test.mjs) compares input, outcome and patch hashes across all five groups and rejects reused IDs or inconsistent timings. These are application records. Their checksums can detect accidental changes, but cannot independently attest to execution.
- [Host counters](../ops/measure-fleet.py) span a wider interval around each wave, including coordination, sampling and unrelated host traffic. Both hosts report interface bytes, CPU ticks, CPU pressure and file system usage sampled about every 200 ms. CPU pressure measures time with a runnable task waiting for CPU. The sum of two sampled increases can occur at different times and can miss short spikes. There is no per-job network or disk charge here.

## Recompute from the archive

```sh
node --test tests/fleet-evidence.test.mjs
node bench/fleet-crossover.mjs --summary
node bench/fleet-crossover.mjs --automatic
node bench/fleet-report.mjs --compare results/fleet-before.json results/fleet-after.json
```

## Repeat on a dedicated pair

Start the two-host operator bridge described in the release setup guide on an idle test installation. Both workers must accept the pinned Node image with adaptive and learned limits on, 256 MiB per VM and 2,048 MiB per worker. The measurement command uses the operator's SSH configuration to read host counters. Use a new local folder per run. Inputs can contain upstream code. Keep them private.

```sh
umask 077
mkdir -p .aw/study
node bench/fleet-usage.mjs --prepare > .aw/study/inputs.json
uv run ops/measure-fleet.py --run --inputs .aw/study/inputs.json --order 12 --out .aw/study/warm
uv run ops/measure-fleet.py --run --inputs .aw/study/inputs.json --order 12212112 --crossover --out .aw/study/fixed
node bench/fleet-crossover.mjs --pack .aw/study/fixed > .aw/study/fixed.json
uv run ops/measure-fleet.py --run --inputs .aw/study/inputs.json --order 12212112 --out .aw/study/auto
node bench/fleet-report.mjs --pack .aw/study/auto > .aw/study/auto.json
node app/cli/aw.mjs doctor --dual --managed --node --idle
```

The command temporarily pauses new leases on worker 2, never stops the server and releases the hold at the end of each wave. A lost client leaves a hold for at most 180 seconds. Normal jobs and events stay in PostgreSQL. Do not run this on a fleet serving other users.
