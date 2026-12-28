import { readFileSync } from "node:fs";
import lucide from "lucide";

export function webAssets() {
  const assets = new Map();
  function file(path, type, src) {
    assets.set(path, [type, readFileSync(new URL(src, import.meta.url))]);
  }
  for (const key of [
    "app",
    "node-project",
    "examples",
    "timeline",
    "playback-state",
    "compose",
    "routing",
    "memory",
    "strings",
    "overview",
    "receipts",
    "results",
    "limits-panel",
    "logs",
    "trace-copy",
    "trace-session",
    "trace-view",
    "trace-sample",
    "cluster",
  ])
    file("/" + key + ".mjs", "text/javascript", "../web/" + key + ".mjs");
  file("/", "text/html", "../web/index.html");
  file("/logs", "text/html", "../web/logs.html");
  for (const key of ["logs", "evidence"])
    file("/" + key + ".css", "text/css", "../web/" + key + ".css");
  for (const key of ["event-run", "log-timeline"])
    file(
      "/shared/" + key + ".mjs",
      "text/javascript",
      "../shared/" + key + ".mjs",
    );
  file("/shared/request.mjs", "text/javascript", "../shared/request.mjs");
  file("/node-project.css", "text/css", "../web/node-project.css");
  file("/style.css", "text/css", "../web/style.css");
  file("/console.css", "text/css", "../web/console.css");
  file("/memory.css", "text/css", "../web/memory.css");
  file("/routing.css", "text/css", "../web/routing.css");
  file("/logo.svg", "image/svg+xml", "../web/logo.svg");
  const base = "../../node_modules/@fontsource-variable/";
  for (const key of ["jetbrains-mono", "manrope"]) {
    file(
      "/" + key + ".woff2",
      "font/woff2",
      base + key + "/files/" + key + "-latin-wght-normal.woff2",
    );
    file("/" + key + ".txt", "text/plain", base + key + "/LICENSE");
  }
  file("/lucide.txt", "text/plain", "../../node_modules/lucide/LICENSE");
  const names =
    "Activity ArrowLeft ArrowRight ArrowUpRight ArrowDownToLine Box Boxes Braces Bug Check CheckCheck ChevronDown ChevronLeft ChevronRight CircleAlert CircleCheck CircleDot CircleStop CircleX Clock3 CodeXml Copy Cpu Database Download FileCode2 FlaskConical Gauge GitBranch GitCompareArrows Grid2X2 HardDrive History Info Languages Layers3 Lightbulb List ListFilter LoaderCircle Menu MemoryStick Network Pause Pencil Play Plus RefreshCw RotateCcw RotateCw Search Server Settings2 ShieldCheck SlidersHorizontal Sparkles Square SquareTerminal Timer Trash2 TriangleAlert Waypoints Workflow X Zap LayoutDashboard ChartSpline ChartNoAxesCombined Sun Moon ChevronsUpDown PanelLeft ServerCog SquareStack ChevronUp Cloud ArrowDownRight Maximize2 GitMerge CircleHelp ChartArea ExternalLink".split(
      " ",
    );
  const icons = Object.fromEntries(
    names.map((key) => {
      if (!lucide[key]) throw Error("Missing Lucide icon " + key);
      return [
        key,
        lucide[key]
          .map(
            ([tag, attrs]) =>
              "<" +
              tag +
              " " +
              Object.entries(attrs)
                .map(([k, v]) => k + '="' + v + '"')
                .join(" ") +
              "/>",
          )
          .join(""),
      ];
    }),
  );
  assets.set("/icons.mjs", [
    "text/javascript",
    Buffer.from(
      "// Lucide licenses at /lucide.txt\nexport default " +
        JSON.stringify(icons),
    ),
  ]);
  return assets;
}
