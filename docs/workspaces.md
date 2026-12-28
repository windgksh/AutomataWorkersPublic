# Share a Virtax fleet with a review team

A builder submits pinned Node.js code. A reviewer can inspect the same test names, exact diff and fresh replay, then record a decision. A decision never applies a patch or changes eligibility for export.

[Practice on three recorded jobs](patch-review.html) after downloading the repository. The page works offline. It stores practice decisions in memory and clears them on a page reload. The live client uses a separate authenticated connection and persists decisions in PostgreSQL.

## Who can do what?

| Identity | Can see | Can change |
|---|---|---|
| Builder | Own jobs, results, usage, eligible patches and review history | Submit, cancel and retry own jobs |
| Reviewer | Jobs and evidence from one workspace, including submitted code | Begin a review and append one decision per job as a non-author |
| Operator | The whole installation | Enrollment, infrastructure, services and the privileged API |

The [gateway](../app/cli/workspace-gateway.mjs) authenticates client certificates over mutual TLS 1.3. It looks up the leaf certificate on every request and chooses the workspace, member and role. [The controller](../app/main/workspaces.mjs) checks that scope again for the requested operation. A builder cannot see a different builder's job by ID. A reviewer from another workspace sees no such job. The workspace status includes aggregate pending and active counts. Existing operator jobs remain private to the operator.

Each workspace gets **four unfinished jobs and two concurrent leases**. The database serializes admission and allocation. The limits apply across both workers. A repeated request key from the same member returns the original receipt. Reusing it with different inputs returns 409. Identical member names and keys in different teams are independent. A fifth unfinished submission returns 429. A worker can reuse an untouched project Point only within the same submitting identity. Every test batch still gets its own VM and boot disk.

## Run the local checks

From the root with Node.js 22+, npm and OpenSSL installed, run the following. The transport test makes a temporary certificate authority, gateway and clients on loopback and removes them afterward. The evidence tests read saved runs.

```sh
npm ci --ignore-scripts
node --test tests/workspaces.test.mjs tests/workspace-evidence.test.mjs tests/node-handoff.test.mjs tests/usage.test.mjs
```

## Connect a live team

Use an operator-controlled two-host installation as described in the release setup guide. Run the operator adapter with the privileged console on `127.0.0.1:8787`. Keep it on a trusted host separate from the member workstations. Only the gateway needs access to it. Do not forward this port to members. A local process with access to the operator socket has operator privileges.

1. Use your team's private CA to issue a server certificate with a subject alternative name matching the gateway host and a distinct TLS client certificate for every member. Keep the CA key offline. Put the CA's public certificate, the gateway's certificate and key, and **only public client certificates** on the gateway host. Put each private member key on that member's machine. Keep configurations and PEM files outside the repository. Use mode `0600` for private keys.
2. Put the example below in an operator-owned `gateway.json`. Paths are relative to that file. Substitute your own private interface address and certificate names. Omit `bind` to restrict the gateway to loopback. Restrict the listener to the team network. Use stable, unique member identifiers within a team. Never recycle a member identifier for another person.

```json
{
  "bind": "192.0.2.10",
  "port": 9443,
  "operatorPort": 8787,
  "cert": "gateway.pem",
  "key": "gateway.key",
  "ca": "team-ca.pem",
  "members": [
    {"workspace": "build", "member": "alex", "role": "builder", "cert": "alex.pem"},
    {"workspace": "build", "member": "kim", "role": "reviewer", "cert": "kim.pem"}
  ]
}
```

3. Start `npm run workspace -- serve /private/gateway.json` on the operator host. Send SIGHUP to the gateway Node process after changing the member list. An invalid reload stops the gateway. Restart it to rotate server or CA material. Removing a member stops subsequent requests. It cannot recall data already downloaded.
4. On each separate member workstation, configure `client.json` with the right identity. For example, Alex uses the following. Kim uses `kim.pem` and `kim.key`. Use the same gateway DNS name or IP that appears in the server certificate.

```json
{
  "host": "192.0.2.10",
  "port": 9443,
  "localPort": 8788,
  "cert": "alex.pem",
  "key": "alex.key",
  "ca": "team-ca.pem"
}
```

5. Start `npm run workspace -- connect /private/client.json` and leave the client running. In another terminal use `AW_PORT=8788 npm run workspace -- who`. Open `http://127.0.0.1:8788/` on that workstation to inspect jobs. Local programs with access to that port can act as the member. Use a dedicated OS account on a trusted machine.
6. As the builder, run the following from the repository root. It fetches the fixed Git objects locally and submits two recorded candidate edits. For your own edits, supply one or more `--patch PATH` arguments against the editable file. Do not send secrets or restricted third-party source.

```sh
AW_PORT=8788 npm run node:verify -- \
  --manifest examples/node/abbrev/project.json --fallback \
  --review-test examples/node/abbrev/contract.test.mjs --review-count 2 \
  --review-failure 'multiple arguments keep later entries' --run --json
```

7. As the reviewer, refresh the page. Verify the baseline **4/7**, first edit **6/7**, second edit **7/7** and new VM replay **7/7**. Inspect the diff, expand the IDs and compare them with what you requested. **Begin review** starts a server-side elapsed timer. Confirming a decision saves one immutable record. If the reply is lost, refresh before retrying. A repeated identical submission returns the same record. A different decision returns 409. A blocked case has no downloadable patch and offers only block-related choices or further review.

For a script, run `AW_PORT=8788 npm run workspace -- jobs` and `AW_PORT=8788 npm run workspace -- usage JOB_ID`. A reviewer can call `begin JOB_ID` and then `feedback JOB_ID REVIEW_HASH DECISION` on the same CLI. The allowed choices depend on the [recorded outcome](../app/main/workspace-reviews.mjs). Elapsed time includes any pauses after the reviewer starts. An adoption is self-reported. There is no GitHub write or merge tracking.

## What was tested

- [Two simultaneous teams](../results/workspaces.json) and [a separate repeat](../results/workspaces-repeat.json) used the same base source, request keys and overlapping member names. Each trial has eight jobs and 26 reclaimed attempts. Both builders reached two leases. The test checks patch bytes, receipts, quotas, owner-specific Points, revocation, duplicate review events, blocked exports and cross-team visibility.
- [Controller handoff](../results/workspace-handoff.json) and [repeat](../results/workspace-handoff-repeat.json) deliberately discarded the accepted job reply and a saved review reply. The same gateway and clients recovered the records after a primary change in each direction. The lab used two temporary PostgreSQL stacks, one isolated Virtax worker and a third voter on the operator laptop. SSH links also traverse the laptop. The normal two-host deployment still has one controller.
- [The browser run](../results/workspace-browser.json) submitted through the builder CLI and checked both downloads, cancellation of an unconfirmed choice, persistence after reload and removal of a revoked reviewer's page on refresh. All identities and votes in these trials are synthetic. No independent user adoption is claimed.

On an **idle, dedicated development pair**, `node tests/live-workspaces.mjs --run` creates fresh temporary client identities and real jobs. `node tests/live-team-review.mjs --run` also requires the Playwright Chromium browser. Both append jobs and events to the development database. The separate fault drill `uv run ops/check-node-handoff.py --isolated --team` requires the lab prerequisites in the release setup guide and deliberately interrupts only lab services. Run these exercises one at a time.

The gateway supports bounded Node reviews and suites. It has no global model endpoint, service administration, arbitrary shell, self-enrollment or payment system. Membership is managed by the operator. These measurements cover team access to a trusted deployment. They do not establish safety for unrestricted Internet submissions.
