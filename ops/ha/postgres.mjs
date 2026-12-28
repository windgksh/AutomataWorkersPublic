// Physical replication for the isolated rehearsal only. Every pg_ctl operation
// names a test data directory and every SQL connection uses a private socket.
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import pg from "pg";
const exec = promisify(execFile);
const lsn = (expr) => `pg_wal_lsn_diff(${expr},'0/0')::text`;

export class Database {
  constructor({ cluster, id, pgPorts, passwords }, root, run, saved) {
    if (
      !/^[a-f0-9]{12}$/.test(cluster) ||
      ![1, 2].includes(id) ||
      saved !== "/var/lib/aw-ha-" + cluster ||
      run !== "/run/aw-ha-" + cluster ||
      root !== "/var/tmp/aw-ha-" + cluster ||
      Object.values(passwords).some((v) => !/^[a-f0-9]{48}$/.test(v))
    )
      throw Error("Unsafe lab configuration");
    const other = 3 - id;
    const bin = root + "/packages/usr/lib/postgresql/16/bin/";
    const data = saved + "/db";
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: run,
      LANG: "C.UTF-8",
      LD_LIBRARY_PATH: root + "/packages/usr/lib/x86_64-linux-gnu",
    };
    const connection = {
      host: run,
      port: pgPorts[id],
      database: "postgres",
      user: "postgres",
      password: passwords.admin,
      connectionTimeoutMillis: 2000,
      query_timeout: 6000,
      statement_timeout: 4500,
      application_name: "automata-election",
    };
    Object.assign(this, {
      bin,
      env,
      cluster,
      id,
      other,
      data,
      run,
      saved,
      connection,
      pgPorts,
      passwords,
    });
    this.online = false;
    writeFileSync(
      run + "/replica.pass",
      `127.0.0.1:${pgPorts[other]}:replication:aw_stream:${passwords.stream}\n`,
      { mode: 0o600 },
    );
  }
  async command(program, args, timeout = 25000) {
    try {
      await exec(this.bin + program, args, {
        cwd: this.run,
        env: this.env,
        timeout,
      });
    } catch (error) {
      appendFileSync(
        this.saved + "/tools.log",
        String(error.stderr ?? "").slice(-1600),
      );
      // Never echo libpq options or a command containing local paths.
      throw Error(program + " failed " + (error.code ?? "timeout"));
    }
  }
  async sql(text, params = []) {
    const c = new pg.Client(this.connection);
    c.on("error", () => {});
    try {
      await c.connect();
      const { rows } = await c.query(text, params);
      return rows[0];
    } finally {
      await c.end();
    }
  }
  hasData() {
    return existsSync(this.data + "/PG_VERSION");
  }
  async start() {
    if (this.online) return;
    const options = [
      "-h 127.0.0.1",
      "-k " + this.run,
      "-p " + this.connection.port,
    ];
    await this.command("pg_ctl", [
      "start",
      "-w",
      "-t",
      "18",
      "-D",
      this.data,
      "-l",
      this.saved + "/postgres.log",
      "-o",
      options.join(" "),
    ]);
    this.online = true;
  }
  async stop() {
    if (!this.online) return;
    await this.command("pg_ctl", [
      "stop",
      "-m",
      "fast",
      "-w",
      "-t",
      "15",
      "-D",
      this.data,
    ]);
    this.online = false;
  }
  async init(create) {
    if (existsSync(this.data + "/PG_VERSION")) {
      if (create) throw Error("Data directory already exists");
      await this.start();
      return;
    }
    if (this.id !== 1) return;
    if (!create) throw Error("Refusing to bootstrap missing data");
    writeFileSync(this.run + "/init.pass", this.passwords.admin + "\n", {
      mode: 0o600,
    });
    await this.command("initdb", [
      "--username=postgres",
      "-D",
      this.data,
      "--no-locale",
      "-E",
      "UTF8",
      "--data-checksums",
      "--auth-local=scram-sha-256",
      "--auth-host=scram-sha-256",
      "--pwfile=" + this.run + "/init.pass",
    ]);
    writeFileSync(
      this.data + "/pg_hba.conf",
      "local all all scram-sha-256\nhost replication aw_stream 127.0.0.1/32 scram-sha-256\n",
    );
    appendFileSync(
      this.data + "/postgresql.conf",
      "\nmax_connections=48\nshared_buffers=16MB\nwal_keep_size=64MB\njit=off\nsynchronous_commit=remote_apply\n",
    );
    await this.start();
    await this.sql(`CREATE ROLE aw_lab LOGIN PASSWORD '${this.passwords.app}'`);
    await this.sql(
      `CREATE ROLE aw_stream LOGIN REPLICATION PASSWORD '${this.passwords.stream}'`,
    );
    await this.sql("GRANT CREATE ON SCHEMA public TO aw_lab");
    await this.sql(
      "CREATE TABLE aw_generation (cluster text PRIMARY KEY, term bigint NOT NULL, owner smallint NOT NULL)",
    );
    await this.sql("INSERT INTO aw_generation VALUES ($1,0,1)", [this.cluster]);
  }
  async position() {
    if (!this.online) return null;
    const row = await this.sql(
      `SELECT term::text,owner,pg_is_in_recovery() AS recovery,
      ${lsn("CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_flush_lsn() END")} AS lsn
      FROM aw_generation WHERE cluster=$1`,
      [this.cluster],
    );
    if (!row || !row.lsn) throw Error("Missing local generation");
    return { ...row, term: Number(row.term) };
  }
  async follow() {
    await this.stop();
    // Keep the old directory intact until a full new base backup is present.
    const incoming = this.saved + "/copy-" + randomUUID();
    const dsn = `host=127.0.0.1 port=${this.pgPorts[this.other]} user=aw_stream application_name=aw${this.id} passfile=${this.run}/replica.pass sslmode=disable gssencmode=disable connect_timeout=8`;
    await this.command(
      "pg_basebackup",
      [
        "-D",
        incoming,
        "-d",
        dsn,
        "-R",
        "--no-password",
        "--checkpoint=fast",
        "--compress=server-gzip",
        "--wal-method=fetch",
        "--max-rate=2M",
      ],
      180000,
    );
    if (existsSync(this.data))
      renameSync(this.data, this.saved + "/previous-" + randomUUID());
    renameSync(incoming, this.data);
    await this.start();
    const copy = await this.position();
    if (!copy.recovery || copy.owner !== this.other)
      throw Error("Wrong replica");
    return copy;
  }
  async synchronous(enabled) {
    const expected = enabled ? "aw" + this.other : "";
    await this.sql(
      `ALTER SYSTEM SET synchronous_standby_names = '${expected}'`,
    );
    await this.sql("SELECT pg_reload_conf()");
    for (let i = 0; i < 30; i++) {
      const row = await this.sql(
        "SELECT current_setting('synchronous_standby_names') AS names, current_setting('synchronous_commit') AS mode",
      );
      if (row.names === expected && row.mode === "remote_apply") return;
      await delay(100);
    }
    throw Error("Failed to configure synchronous replication");
  }
  async promote(lease) {
    const copy = await this.position();
    if (copy.recovery)
      await this.command("pg_ctl", [
        "promote",
        "-D",
        this.data,
        "-w",
        "-t",
        "15",
      ]);
    // No application is running. A newer generation must be sealed to a
    // majority before this copy is allowed to serve in single-copy mode.
    await this.synchronous(false);
    const row = await this.sql(
      "UPDATE aw_generation SET term=$1,owner=$2 WHERE cluster=$3 AND term<$1 RETURNING term",
      [lease.term, this.id, this.cluster],
    );
    if (!row) throw Error("Generation did not advance");
    return this.position();
  }
  async peer() {
    return this.sql(
      `SELECT state, sync_state AS sync, ${lsn("replay_lsn")} AS replay,
      ${lsn("pg_current_wal_insert_lsn()")} AS inserted FROM pg_stat_replication
      WHERE application_name=$1 AND usename='aw_stream' AND state='streaming'
      AND replay_lsn IS NOT NULL`,
      ["aw" + this.other],
    );
  }
}
