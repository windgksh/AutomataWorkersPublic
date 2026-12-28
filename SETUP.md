# Two-host setup and operations

After the operator setup, use [workspace access](docs/workspaces.md) for team members. Only the trusted operator has the infrastructure keys and console. Start the separate gateway for team access. Reviewers can examine jobs and record a decision without administrative access. [Fleet tests](docs/fleet-trials.md) require an otherwise idle installation.

The [optional MCP adapter](docs/agent-operations.md#connect-a-local-mcp-host) runs on the operator computer after setup. Its default tools cannot change service definitions. Use the operator console to check the guest inventory before changing or retiring hosts.

This prototype is for **two dedicated Ubuntu 24.04 x86-64 development machines** and one trusted operator. Review the deployment scripts before running them. Existing databases, Redis instances, shared SSH accounts and public ingress are outside the supported setup.

| Location | Runs | Connection |
|---|---|---|
| Operator | Node.js 22+ adapter, browser and CLI | HTTP on 127.0.0.1 plus an SSH key restricted to the console |
| Host 1 | aw-main, PostgreSQL 16, Redis 7, aw-model, optional aw-local-worker with Virtax | Unix sockets behind SSH, local worker on a separate queue socket |
| Host 2 | aw-worker, Virtax 0.1.22, KVM | Outbound SSH to host 1 and a local Virtax endpoint |

The measured pair used 4 vCPUs, 15,988 MiB RAM, Ubuntu kernel 7.0 and working KVM on each host. These are the measured machines. No GPU is required. Host 1 also ran a worker. We reserved 1 vCPU and 256 MiB per guest for mixed Node, Rust and Python work. Each host allows eight concurrent blocks and 2,048 MiB of guest reservations. The controller, local model and OS need their own headroom.

## 1. Prepare the workers

Follow the [official single-server setup](https://docs.virtax.dev/setup/install/one-server) and [requirements](https://github.com/boxd-sh/virtax) on host 2 and also on host 1 for the dual-worker configuration. Check KVM access and kernel support on each machine. The live workers here use Virtax 0.1.22. Use an independent local single-node cluster per host, keep administrative access private and verify the CLI can list machines before proceeding. The project deploy command does not install Virtax or change the kernel.

The worker service expects a root-readable Virtax API key at `/root/automata-workers/virtax/.virtax-state/api-key`. Adjust the credential source in [aw-worker.service](ops/aw-worker.service) and the corresponding checks in [prepare-worker.sh](ops/prepare-worker.sh) and [deploy.py](ops/deploy.py) if the installer directory differs. The endpoint defaults to `127.0.0.1`. Host 2 needs outbound SSH to host 1 and registry access to the digest pinned in [virtax.mjs](app/worker/virtax.mjs).

The launcher uses a pinned Python OCI image to prepare separate Python and Rust receivers. It captures each running receiver as a Virtax Point before sending any job data. New machines get writable copies of the selected boot disk. Only matching, explicitly enabled Rust maps can borrow an idle VM. Node uses a separate pinned OCI image. All runtimes share eight slots per host. There is no per-job Docker build. One daemon exclusively owns the `awapp=automata-live` namespace in each local cluster. Never start two daemons against the same namespace in one cluster. Startup removes resources belonging to the previous boot.

[Virtax licensing and usage reports](https://docs.virtax.dev/setup/licenses) apply to this cluster. The tested unlicensed configuration reports aggregate counts and sizes to boxd hourly. Review the terms and outbound traffic before deploying elsewhere.

### Optional Node projects

The [Node guest](app/worker/node-projects.mjs) pins the image digest and checks the executable version before capture. Both workers need registry access for the initial image. The operator uses Git to fetch the public fixtures. Only the selected project files travel to the controller.

A fresh worker uses 256 MiB per VM if Node is enabled and the existing guest budget accommodates this size for every slot. Explicit or persisted VM sizes take precedence. At 96 or 128 MiB the Node runtime is unavailable. The other paths continue to work. Select 192 or 256 MiB in the worker budget editor and wait for the new Point to become ready. Setting `AW_NODE_PROJECTS=0` on a worker disables the live Node runtime. Deployment probes still test the Node image in a separate namespace.

Run `npm run -s aw -- doctor --dual --node --idle --wait 95` for a two-worker check and follow [the GitHub examples](EVIDENCE.md). A size change that disables the last available Node worker during an unfinished Node job returns HTTP 409.

## 2. Pin host keys on the operator machine

Use an existing authenticated console or the host provider's trusted channel to obtain both SSH host public keys. For the standard port, place one OpenSSH known_hosts line per host in `.aw/known_hosts` using the exact host names from `.env`. For a custom port use `[host]:port`. Verify fingerprints independently. The deployment and console clients reject unknown keys.

```sh
umask 077
mkdir -p .aw
chmod 700 .aw
test -e .env || cp .env.example .env
chmod 600 .env
touch .aw/known_hosts
chmod 600 .aw/known_hosts
npm ci --ignore-scripts
```

Populate the two sets of `DEV_SERVER_N_HOST`, `PORT`, `USER` and `PASSWORD` entries in the local file. Values with spaces or special characters should be quoted using Node's dotenv format. The installer uses root SSH on these dedicated machines for package and systemd configuration. It passes the password through the SSH library without putting it in a shell command or release archive. Never commit `.env`, `.aw/`, an API key or a Virtax state directory.

## 3. Bootstrap once

The operator needs Python 3.11+, [uv](https://docs.astral.sh/uv/), Node.js 22+, OpenSSH and Git. Check the [pinned Node runtime](ops/node.sh) and [local model installer](ops/model.sh). Dependencies and the model require Internet access during setup.

**On host 1 this step changes the machine-wide Redis and PostgreSQL listeners to Unix sockets and restarts them.** Run it only on new dedicated hosts. The operation installs or configures packages, accounts, two forced SSH commands, systemd services, an offline inference process and a restricted operator identity. It does not change kernels, reboot the servers or publish an HTTP endpoint.

```sh
uv run ops/deploy.py --bootstrap --enable-main-worker
npm start
npm run -s aw -- status
```

Omit `--enable-main-worker` on a new setup with only the dedicated worker. To add the local worker later, provision Virtax on host 1 and use `uv run ops/deploy.py --target main --enable-main-worker` while idle. Later releases detect the installed local queue service configuration. The local worker connects through `/run/aw-local-queue/queue.sock`. The remote worker connects through the forced SSH command on host 1.

Open [the dashboard](http://127.0.0.1:8787/). `npm run console` runs it in the foreground. `npm stop` stops a background adapter started via `npm start`. Closing a browser or adapter does not cancel a job.

The bootstrap command creates a worker key on host 2 and an operator key on this computer. Their public keys are installed on host 1 with `restrict` and separate forced commands. The worker cannot open the HTTP socket using its key. The operator cannot issue worker protocol messages using theirs. Guest code receives neither identity.

Worker bootstrap installs `gcc` and `libc6-dev`. The [native build](ops/build-native.sh) tests and statically links the fixed Rust runner as an unprivileged account. It uses the system Rust compiler when available. Otherwise it downloads the compiler and libraries through Ubuntu's configured APT repositories into temporary storage and removes them after the build. An unchanged source and build script allow reuse of the previous binary. If upgrading a worker that predates Rust support, install the two build dependencies before staging an update.

After bootstrap, local usage only needs `.aw/operator`, `.aw/known_hosts` and the host 1 address and SSH port. Set `AW_MAIN_HOST` and `AW_MAIN_PORT` in the operator environment when running without the administrative `.env` file. Choose a non-default loopback port with `AW_PORT` and use the same environment for CLI commands. This is a single-operator console. Processes on the same computer can reach its loopback port while it runs.

The operator adapter always requests the HTML and all job data through the restricted SSH bridge. When the controller reports the same asset revision as the local checkout, the adapter serves only the matching, allowlisted modules, styles, icons and fonts from memory. The revision covers every path, media type and byte in the UI. A missing or different revision uses the remote files. After updating the checkout, restart just the operator adapter with `npm stop` and `npm start` to reload its copy. Server jobs keep running.

## 4. Check the two-host configuration

```sh
uv run ops/deploy.py --target check
npm run -s aw -- doctor --dual --idle --node --wait 95
npm run -s node:verify -- --manifest examples/node/fastify-error.json --run
```

A clean run reports two workers and no unresolved attempts before and after the test. Review the downloaded patch under `.aw/patches/`. For grouped workloads and failure cases see the [reproduction notes](EVIDENCE.md). The [single-host proof](README.md) uses its own labels and lifecycle. It works without the two-host bootstrap.

To roll forward, wait for both workers to be idle, run `uv run ops/deploy.py` on the operator machine, then restart the adapter. Keep copies of the current configuration, release and database before upgrading. A partial update can leave the two workers on different versions. Check the services and the doctor output before sending new work.

The controller and its database are on host 1. Losing that host interrupts this deployment. Worker failure recovery requires a reachable controller. PostgreSQL holds source, test output and job receipts. Use public examples or reviewed inputs free of secrets. Stop the adapter with `npm stop` when finished. It does not stop the servers. Review the systemd units before decommissioning the hosts.

### Optional per-worker concurrency control

New installations use fixed concurrency. To try the adaptive policy, open **Infrastructure → Settings → Concurrency policy** on each worker. With 256 MiB guests and a 2,048 MiB budget, the ceiling is eight per host if the slot setting also permits eight. Choose **Adaptive · CPU and memory** and save. A four-CPU host normally starts at four and grows only when queued work and spare CPU persist. A lower target lets current work finish. An idle worker creates no new guest. The mode persists in PostgreSQL. Switching back to **Fixed** restores the static limit.

Look for CPU busy, CPU wait and target slots in the same panel. Both CPU and memory [Linux PSI counters](https://docs.kernel.org/accounting/psi.html) must be readable for adaptive control. An absent or stale sample limits admission to one slot. Memory pressure or an unhealthy inventory can block admissions entirely. See the [36-run replay](docs/admission.html) and [instructions to reproduce it](EVIDENCE.md). Use fixed settings to reproduce earlier fixed-capacity demonstrations.

Choose **Adaptive · use prior runs** on a worker for an additional decision at its first lease. The controller considers up to five eligible runs from the past 14 days. Job details show the prior count, CPU usage, CPU wait, queue p95 and starting limit for each worker. The defaults on a fresh installation remain fixed. Switching off history stops collection on that worker and retains existing job records. Read the [experiment notes](EVIDENCE.md#how-many-slots-should-the-first-batch-get) or open the [offline replay](docs/starts.html).

## 5. Optional controller handoff drill

For the lost reply shown in the film at 2:12.5, follow the prerequisites below and append `--team` to the handoff command. The [team version](docs/workspaces.md#what-was-tested) starts a temporary mTLS gateway and local clients. It drops a committed job reply before a controller stop, then drops a saved review reply before a link partition. Use one drill at a time. The isolated lab uses its own operator tunnel and a separate worker on host 2.

Run this only on a dedicated, idle development pair configured as above, with a worker on each host and a working operator console. The test needs the pinned upstream fixtures, both admin SSH connections, loopback-only SSH forwarding, access to the Ubuntu package archive and a local OpenSSL executable. The operator laptop must stay online for the whole drill.

```sh
npm run -s aw -- doctor --dual --node --idle --wait 95
uv run ops/check-node-handoff.py --isolated
```

The [drill](ops/check-node-handoff.py) starts its own temporary PostgreSQL and Redis instances, controller candidates and a two-slot Virtax worker on host 2. It unpacks packages under the lab directory and uses a unique systemd unit, socket directory and guest label. The operator computer provides a third [voter](app/ha/voter.mjs) and forwards lab traffic. The two data nodes can elect a leader with two votes. The [controller](app/ha/member.mjs) checks the replication position before promotion and [rejects writes](app/ha/guard.mjs) if it loses authority.

The drill stops the **temporary** host 1 control services during a Fastify review. It checks the accepted receipt, idempotency and exact Git diff on host 2, then runs two reviews of the same npm project. It also disconnects host 2's test election and replication links and compares all three receipts on the new leader. The previously rejected edit must stay blocked. Finally the drill stops the test worker, checks its resource inventory and removes the lab directories.

This measures a controlled loss of services with a surviving worker. It does not simulate loss of the entire machine or operator network. The regular console and database still depend on host 1. For an operator-independent deployment the voter, routing and replication paths would need separate infrastructure and further testing.

To test a lost acknowledgement, run `uv run ops/check-node-handoff.py --isolated --drop-seal-replies` on the same idle setup. This option affects only the temporary second controller. During its first transition to synchronous replication, the lab lets the remote voters process the request and then discards their successful replies for that round. The controller can make up to three attempts with the identical revision under the same valid lease. Each attempt needs its own majority. A retry does not extend the lease.

To withhold two consecutive rounds of renewal replies after host 2 returns to synchronous replication, add `--drop-renew-replies`. For the combined experiment use `uv run ops/check-node-handoff.py --isolated --drop-seal-replies --drop-renew-replies`. The remote voters still receive the unmodified requests. The caller waits at least 1,450 ms before discarding their replies in each affected round. Its existing lease cannot be extended without a new majority that includes its local vote. Only the temporary controller can inject this fault. To confirm the full experiment, the checker requires four discarded renewal approvals in the elected term, a new overlapping request between the second masked request and recovery, then removal of the writer on partition. An overlap before injection cannot satisfy this check. A real timeout that prevents one of the four approvals makes this experiment inconclusive and the command exits unsuccessfully.

The report includes samples of the serving term during each rejoin. A different term at rejoin, even on the same host, makes the command fail after printing the measurements. An unavailable sample means the observer could not confirm a ready controller. The per-host events use milliseconds relative to each host’s first logged event, so their clocks cannot be compared directly. No vote keys or database error text appear in the report.

### Optional mixed-workload recovery check

On the same idle pair, use a POSIX operator machine with job control signals. Run this separately from the Node.js drill.

```sh
npm run -s aw -- doctor --dual --idle
uv run ops/check-failover.py --isolated --pause-witness
npm run -s aw -- doctor --dual --idle
```

The [scenario](ops/ha/scenario.py) queues five synthetic Rust and Python workloads, stops temporary services, cuts replication, and checks that an out-of-date standby cannot accept a write. It pauses its own local voter with open sockets, then stops that voter. The laptop keeps forwarding the lab connections. With only one server voting, the controller must reject submissions. After recovery, the drill restarts the third voter again and cuts the direct voting path between data nodes. The active server must then renew with the returning voter in the same term.

Save the command's exit status along with its report. A run can finish all 22 inputs and still fail a continuity check. Compare the [recorded observations](EVIDENCE.md#what-a-handoff-does-not-prove) or run `node --test tests/ha-report.test.mjs` to check the supplied evidence offline.
