// Pure renderer shared by the live console and the network-free evidence page.
export function errorPath(rows) {
  if (!rows.length || rows.some((e) => e.requestId !== rows[0].requestId))
    return [];
  const errors = rows.filter((e) => e.error);
  if (errors.length < 2) return [];
  const nanos = (ts) =>
    BigInt(Date.parse(ts.slice(0, 19) + "Z")) * 1000000n +
    BigInt(ts.slice(20, 29));
  const start = nanos(errors[0].ts);
  return errors.map((e) => ({
    line: e.line,
    label: e.service + " " + (e.status ?? e.event),
    fromFirstMs: Number(nanos(e.ts) - start) / 1e6,
  }));
}

export function traceView({
  labels: t,
  icons,
  logo,
  initial,
  live = false,
  licenses = "",
}) {
  const $ = (q) => document.querySelector(q);
  const el = (tag, cls, txt) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt !== undefined) n.textContent = txt;
    return n;
  };
  const svg = (k) =>
    '<svg class="icon ' +
    k +
    '" aria-hidden="true" viewBox="0 0 24 24">' +
    icons[k] +
    "</svg>";
  const icon = (k) => {
    const n = el("span");
    n.innerHTML = svg(k);
    return n.firstChild;
  };
  const caption = (value, n) => value + " " + n;
  const plain = (ms) => (ms == null ? "—" : ms.toLocaleString("en-US") + " ms");
  const severity = (e) => (e.error ? 2 : e.slow || e.level === "warn" ? 1 : 0);
  const short = (ts) => ts.slice(11, 23) + ts.slice(23, 29).replace(/0+$/, "");
  const root = $("#timeline");
  const modes = ["time", "completed", "line"];
  root.innerHTML = `<header><div class="wrap nav">
    <div class="brand"><img src="${logo}" width="32" height="30" alt=""><b>Automata</b>&nbsp;Workers</div>
    ${live ? '<a class="back" href="/">' + svg("ArrowLeft") + t.back + "</a>" : '<span class="section">' + t.context + "</span>"}
    <button id="theme" aria-label="${t.theme}" title="${t.theme}">${svg("Sun")}${svg("Moon")}</button>
  </div></header>
  <main class="wrap">
   <div class="context">${svg("CircleDot")}<span id="kind"></span></div>
   <div class="headline"><h1>${t.title}</h1><button id="download">${svg("ArrowDownToLine")} ${t.download}</button></div>
   <p class="intro">${t.lead}</p>
   <div id="launch"></div>
   <section id="results">
     <div class="overview" id="summary"></div>
     <div class="toolbar"><div class="select"><select id="request" aria-label="${t.group}"></select>${svg("ChevronDown")}</div>
      <div class="steps" role="group" aria-label="${t.ordering}">${modes.map((m, i) => '<button data-mode="' + m + '">' + t.sorts[i] + "</button>").join("")}</div>
     </div>
     <div id="errorPath"></div>
     <div id="insight" role="status"></div>
     <div class="matrix">
      <div class="columnNames" aria-hidden="true">${[t.times, t.service, t.action, "HTTP", t.elapsed, t.line, t.finished, t.worker].map((h) => "<span>" + h + "</span>").join("")}</div>
      <div id="events"></div>
     </div>
     <div class="fine"><p>${t.rowHint}</p><p id="receipt"></p></div>
   </section>
   <details id="notes"><summary>${svg("Info")}${t.evidence}${svg("ChevronDown")}</summary><p id="fault">${t.fault}</p><p>${t.scope}</p><p>${t.tips}</p></details>
  </main>
  <footer class="wrap"><p>${live ? t.live : t.offline}</p>${live ? '<div class="license"><a href="/manrope.txt">Manrope</a><a href="/jetbrains-mono.txt">JetBrains Mono</a><a href="/lucide.txt">Lucide</a></div>' : "<details><summary>" + t.license + "</summary><pre></pre></details>"}</footer>`;
  if (!live) $("footer pre").textContent = licenses;
  let record,
    selection,
    mode = "time";
  function save(content, name, type) {
    const url = URL.createObjectURL(new Blob([content], { type })),
      link = el("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  $("#theme").onclick = () => {
    const d = document.documentElement.dataset;
    d.mode = d.mode === "dark" ? "light" : "dark";
    if (live) localStorage.setItem("aw.theme", d.mode);
  };
  $("#download").onclick = () =>
    save(
      JSON.stringify(record, null, 2) + "\n",
      "automata-timeline.json",
      "application/json",
    );
  const scoped = () =>
    record.events.filter(
      (e) => !$("#request").value || e.requestId === $("#request").value,
    );
  function inspect() {
    const rows = scoped(),
      e = rows.find((r) => r.line === selection);
    const card = $("#insight");
    card.className = "s" + severity(e);
    const title = el("div", "selected");
    const state = el("span", "badge", t.health[severity(e)]);
    title.append(
      state,
      el("strong", null, e.service + " / " + e.event),
      el(
        "span",
        "eventDetails",
        e.requestId +
          " · " +
          e.ts.replace(/(\.\d{3})0{6}Z$/, "$1Z").replace("T", " ") +
          (e.seq === null ? "" : " · " + t.seq + " " + e.seq),
      ),
    );
    const rank = el("div", "rank");
    for (const [label, num] of [
      [t.line, e.line],
      [t.finished, e.completed],
      [t.order, rows.indexOf(e) + 1],
      [t.tries, e.attempts],
    ]) {
      const slot = el("div");
      slot.append(el("span", null, label), el("b", null, num));
      rank.append(slot);
    }
    rank.children[2].title = t.sortNote;
    card.replaceChildren(title, rank);
    for (const button of $("#events").children)
      button.setAttribute(
        "aria-pressed",
        String(Number(button.dataset.line) === e.line),
      );
    for (const button of document.querySelectorAll("#errorPath button"))
      button.setAttribute(
        "aria-pressed",
        String(Number(button.dataset.line) === e.line),
      );
  }
  function paint(reset = false) {
    const rows = scoped();
    const first = rows.find((e) => e.error),
      signal = first || rows.find((e) => severity(e));
    if (reset) selection = (signal || rows[0]).line;
    const metrics = [
      [t.events, rows.length, ""],
      [t.errors, rows.filter((e) => e.error).length, first ? "s2" : ""],
      [
        t.slow,
        rows.filter((e) => e.slow).length,
        rows.some((e) => e.slow) ? "s1" : "",
      ],
      [t.retried, rows.reduce((sum, e) => sum + e.attempts - 1, 0), ""],
      [
        first ? t.first : signal ? t.firstAlert : t.first,
        signal
          ? signal.service + (signal.status ? " · " + signal.status : "")
          : t.empty,
        "leadMetric",
      ],
    ];
    $("#summary").replaceChildren(
      ...metrics.map(([label, n, cls]) => {
        const v = el("div", cls);
        v.append(el("span", null, label), el("strong", null, n));
        return v;
      }),
    );
    for (const button of $(".steps").children)
      button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    const path = errorPath(rows),
      trail = $("#errorPath");
    trail.hidden = path.length === 0;
    trail.replaceChildren(el("span", "pathLabel", t.path));
    for (const [index, point] of path.slice(0, 5).entries()) {
      const choice = el("button", "signalStep");
      choice.dataset.line = point.line;
      choice.append(el("b", null, point.label));
      if (index)
        choice.append(el("span", null, "+" + point.fromFirstMs + " ms"));
      choice.onclick = () => {
        selection = point.line;
        inspect();
      };
      trail.append(choice);
    }
    if (path.length > 5)
      trail.append(el("span", "pathLabel", "+" + (path.length - 5)));
    const dates = new Set(rows.map((e) => e.ts.slice(0, 10)));
    if (mode !== "time") rows.sort((a, b) => a[mode] - b[mode]);
    $("#events").replaceChildren(
      ...rows.map((e) => {
        const state = severity(e);
        const b = el("button", "eventRow s" + state);
        b.dataset.line = e.line;
        const time = el("span", "clock");
        time.append(
          el("i", "dot"),
          el(
            "span",
            null,
            (dates.size > 1 ? e.ts.slice(0, 10) + " " : "") + short(e.ts),
          ),
        );
        const svc = el("span", "svc", e.service);
        if (!$("#request").value) svc.append(el("small", null, e.requestId));
        const event = el("span", "eventText", e.event);
        if (e.attempts > 1) {
          const retry = el("span", "retry", "×" + e.attempts);
          retry.prepend(icon("RefreshCw"));
          event.append(retry);
        }
        const status = el("span", "http", e.status || "—");
        const duration = el(
          "span",
          e.slow ? "duration wait" : "duration",
          plain(e.ms),
        );
        const file = el("span", "pos inputLine", e.line);
        const done = el("span", "pos completion", e.completed);
        const worker = el("span", "machine", e.worker.replace("worker-", "W"));
        b.append(time, svc, event, status, duration, file, done, worker);
        b.setAttribute(
          "aria-label",
          [
            e.ts,
            e.requestId,
            e.service,
            e.event,
            t.health[state],
            "HTTP " + (e.status ?? "—"),
            plain(e.ms),
            caption(t.line, e.line),
            caption(t.finished, e.completed),
            e.worker,
            caption(t.tries, e.attempts),
          ].join(" · "),
        );
        b.onclick = () => {
          selection = e.line;
          inspect();
        };
        return b;
      }),
    );
    $("#events").dataset.sort = mode;
    inspect();
  }
  for (const button of $(".steps").children)
    button.onclick = () => {
      mode = button.dataset.mode;
      paint();
    };
  $("#request").onchange = () => paint(true);
  function show(data, example = false) {
    record = data;
    mode = "time";
    $("#kind").textContent = example ? t.recorded : t.fresh;
    $("#fault").hidden = !example;
    const select = $("#request");
    select.replaceChildren(
      new Option(t.all + " · " + record.requests.length, ""),
      ...record.requests.map(
        (r) => new Option(r.requestId + " · " + r.count + t.count, r.requestId),
      ),
    );
    select.value = (
      record.events.find((e) => e.error) ||
      record.events.find((e) => severity(e)) ||
      record.events[0]
    ).requestId;
    const x = record.execution;
    $("#receipt").textContent =
      t.receipt +
      " " +
      x.distinctVMs +
      " / " +
      x.distinctDisks +
      " · " +
      t.done;
    paint(true);
  }
  show(initial, true);
  return { show, save };
}
