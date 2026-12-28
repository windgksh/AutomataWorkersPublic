// All of the drawing is local. Every illuminated worker die corresponds to a
// slot reported by the daemon. Inactive links carry no animated packets.
const rep = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("");
const group = (x, y, art, attrs = "") =>
  '<g transform="translate(' + x + " " + y + ')" ' + attrs + ">" + art + "</g>";
const path = (d, fill, edge = "none", width = 1) =>
  '<path d="' +
  d +
  '" fill="' +
  fill +
  '" stroke="' +
  edge +
  '" stroke-width="' +
  width +
  '" stroke-linejoin="round"/>';
const url = (id) => "url(#" + id + ")";
const gradient = (id, colors, dir = 'x1="0" x2="1" y1="0" y2=".25"') =>
  '<linearGradient id="' +
  id +
  '" ' +
  dir +
  ">" +
  colors
    .map(
      (color, i) =>
        '<stop offset="' +
        i / (colors.length - 1) +
        '" stop-color="' +
        color +
        '"/>',
    )
    .join("") +
  "</linearGradient>";
const line = (d, c, w = 1) => path(d, "none", c, w);
const rhombus = (r, d) =>
  "M0 " + -d + " L" + r + " 0 0 " + d + " " + -r + " 0 Z";
function lid(r, d, z, fill, edge, left = "darkL", right = "darkR") {
  const a = d / r,
    b = 5,
    k = b * a;
  const top =
    "M -" +
    b +
    " " +
    (-d + k) +
    " Q0 " +
    (-d - k) +
    " " +
    b +
    " " +
    (-d + k) +
    " L" +
    (r - b) +
    " " +
    -k +
    " Q" +
    (r + b) +
    " 0 " +
    (r - b) +
    " " +
    k +
    " L" +
    b +
    " " +
    (d - k) +
    " Q0 " +
    (d + k) +
    " " +
    -b +
    " " +
    (d - k) +
    " L" +
    (-r + b) +
    " " +
    k +
    " Q" +
    (-r - b) +
    " 0 " +
    (-r + b) +
    " " +
    -k +
    " Z";
  return group(
    0,
    0,
    path(
      "M" +
        -r +
        " 0 L0 " +
        d +
        " " +
        r +
        " 0 v" +
        z +
        " L0 " +
        (d + z) +
        " " +
        -r +
        " " +
        z +
        "Z",
      url(right),
      "#070713",
      1.3,
    ) +
      path(
        "M" + -r + " 0 L0 " + d + " v" + z + " L" + -r + " " + z + "Z",
        url(left),
      ) +
      line(
        "M" +
          (-r + 1) +
          " " +
          (z - 1) +
          " L0 " +
          (d + z - 1) +
          " " +
          (r - 1) +
          " " +
          (z - 1),
        "#969fde44",
        0.9,
      ) +
      line("M0 " + d + " v" + (z - 1), "#b9c3ff56", 1.3) +
      path(top, url(fill), edge, 1.12),
  );
}
const defs =
  "<defs>" +
  '<pattern id="lattice" width="76" height="36" patternUnits="userSpaceOnUse"><path d="M0 18 38 0 76 18 38 36Z" fill="none" stroke="currentColor" stroke-width=".65"/><circle cx="38" cy="0" r="1.1" fill="currentColor"/></pattern>' +
  '<pattern id="grill" width="4.4" height="4" patternUnits="userSpaceOnUse"><path d="M0 0h2v4H0Z" fill="#070a15"/></pattern>' +
  '<radialGradient id="halo"><stop stop-color="#856aff" stop-opacity=".56"/><stop offset=".55" stop-color="#7350fa" stop-opacity=".21"/><stop offset="1" stop-color="#4023c4" stop-opacity="0"/></radialGradient>' +
  '<radialGradient id="shadow"><stop stop-color="#06020e" stop-opacity=".8"/><stop offset=".7" stop-color="#040319" stop-opacity=".4"/><stop offset="1" stop-color="#0b081d" stop-opacity="0"/></radialGradient>' +
  '<filter id="bloom" x="-100%" width="300%" y="-100%" height="300%"><feGaussianBlur stdDeviation="3.4"/></filter>' +
  gradient("darkL", ["#4c4f70", "#25263c", "#181a2c", "#292d4b"]) +
  gradient("darkR", ["#2b2b48", "#111426", "#141525", "#24283c"]) +
  gradient("cap", ["#606583", "#343754", "#303253", "#484974", "#292b45"]) +
  gradient("capMetal", ["#393951", "#222640", "#474769", "#38395a"]) +
  gradient("glass", ["#b4afff", "#7260e7", "#9377ff", "#6650d6", "#3c3184"]) +
  gradient("glassL", ["#9990f3", "#4632af", "#6b51ed", "#a08bff"]) +
  gradient("glassR", ["#a793ff", "#573bc8", "#463391", "#6d59f2"]) +
  gradient("steel", ["#545679", "#222238", "#383a52", "#8984be"]) +
  gradient("violet", ["#887eff", "#cec6ff", "#9385ff", "#7658eb"]) +
  gradient("tube", ["#272140", "#7f66ef", "#af9aff", "#7357ef", "#343359"]) +
  gradient("chip", ["#6a68ac", "#4a4883", "#514a8c", "#9286d2"]) +
  gradient("active", ["#f7efff", "#ad92ff", "#8464ff", "#b49eff"]) +
  gradient("logo", ["#fff", "#e8e0ff", "#b3a3ff"]) +
  "</defs>";
function glow(x, y, rx, ry, type = "halo") {
  return (
    '<ellipse cx="' +
    x +
    '" cy="' +
    y +
    '" rx="' +
    rx +
    '" ry="' +
    ry +
    '" fill="' +
    url(type) +
    '"/>'
  );
}
function led(x, y, c, r = 1.6) {
  return group(
    x,
    y,
    '<circle r="' +
      r * 2.1 +
      '" fill="' +
      c +
      '" filter="url(#bloom)" opacity=".72"/><circle r="' +
      r +
      '" fill="' +
      c +
      '"/>',
  );
}
function platform(x, y, r, d) {
  return group(
    x,
    y,
    glow(0, 2, r * 1.7, d * 1.75) +
      glow(0, 0, r * 1.26, d * 1.3, "shadow") +
      path(rhombus(r + 22, d + 10), "none", "#958ced44", 0.8) +
      path(rhombus(r + 9, d + 4), "none", "#8b7de681", 0.9) +
      rep(
        4,
        (i) =>
          '<g transform="scale(' +
          (i % 2 ? 1 : -1) +
          " " +
          (i > 1 ? 1 : -1) +
          ')">' +
          line("M" + (r + 5) + " 8 l-28 13", "#b7a6ff", 1.6) +
          "</g>",
      ),
  );
}
function control(online) {
  const device = rep(3, (i) =>
    group(
      0,
      48 - i * 27,
      lid(106, 48, 22, "cap", "#959cca") +
        '<g transform="matrix(1 .453 0 1 -98 7)">' +
        '<rect width="90" height="13" rx="2" fill="#101325" stroke="#686993" stroke-width=".7"/>' +
        '<rect x="4" y="2.5" width="44" height="8" rx="1.5" fill="#343755"/>' +
        '<rect x="4" y="2.5" width="44" height="8" rx="1.5" fill="url(#grill)"/>' +
        line("M54 4h16m-16 4h9", "#474964", 1) +
        led(78, 6.5, online ? "#69edcb" : "#ef9c79", 1.9) +
        led(84, 6.5, "#9688ff", 1.4) +
        "</g>" +
        '<g transform="matrix(1 -.453 0 1 8 47)">' +
        '<rect width="90" height="12" rx="2" fill="#10121f" stroke="#555775" stroke-width=".7"/>' +
        rep(
          6,
          (n) =>
            '<rect x="' +
            (5 + n * 9) +
            '" y="3" width="6" height="6" rx="1" fill="#3e405f" stroke="#777699" stroke-width=".45"/>',
        ) +
        line("M65 4h19m-19 3h16", "#a196ff", 1.5) +
        "</g>" +
        line("M-101 24.3 0 70 101 24.3", "#9a89ff", 1.2),
    ),
  );
  const top = group(
    0,
    -6,
    path(rhombus(96, 43), "#1e2140", "#696d95", 0.8) +
      path(rhombus(89, 40), url("capMetal"), "#8788b3", 0.65) +
      '<g transform="matrix(1.34 .61 -1.34 .61 0 -24)">' +
      '<path d="M2 28 14 6h7L9 28zm11 0L23 10l3.5 6.3L20 28zm11 0 5-8.8 5 8.8z" fill="#9980ff" filter="url(#bloom)"/>' +
      '<path d="M2 28 14 6h7L9 28zm11 0L23 10l3.5 6.3L20 28zm11 0 5-8.8 5 8.8z" fill="url(#logo)"/></g>' +
      rep(
        4,
        (i) =>
          '<circle cx="' +
          [78, 0, -78, 0][i] +
          '" cy="' +
          [0, 35, 0, -35][i] +
          '" r="1.2" fill="#c0c2df"/>',
      ),
  );
  return platform(200, 137, 109, 50) + group(200, 73, device + top);
}
function buffer(online) {
  const blocks = rep(3, (i) =>
    group(
      0,
      36 - i * 24,
      glow(0, 20, 127, 48) +
        lid(
          78,
          36,
          14,
          i === 2 ? "glass" : "capMetal",
          "#c0b6ff",
          "glassL",
          "glassR",
        ) +
        line("M-74 12 0 46 74 12", "#e6ddff", 1.2) +
        line("M-74 14 0 48 74 14", "#ab8cff", 1.5) +
        '<g transform="matrix(1 .46 0 1 -62 13)">' +
        rep(
          7,
          (j) =>
            '<rect x="' +
            j * 7 +
            '" width="4" height="3" rx=".7" fill="' +
            (online && j <= i + 2 ? "#e9e7ff" : "#3e2a8a") +
            '"/>',
        ) +
        "</g>",
    ),
  );
  const top = group(
    0,
    -12,
    path(rhombus(67, 30), "#694bd945", "#e6ddff91", 1) +
      '<g fill="none" stroke="#f1efff" stroke-width="3.4" stroke-linejoin="round" stroke-linecap="round">' +
      '<path d="m0 -17 25 11 -25 11 -25 -11z M-25 1 0 12 25 1 M-25 8 0 19 25 8"/></g>',
  );
  return (
    platform(600, 130, 89, 41) +
    group(600, 91, lid(90, 41, 9, "cap", "#8983ab") + blocks + top)
  );
}
function processor(active, slots) {
  const order = [
    [0, 0],
    [0, 1],
    [1, 0],
    [1, 1],
    [0, 2],
    [2, 0],
    [1, 2],
    [2, 1],
    [2, 2],
  ];
  let n = 0;
  const dies = order
    .map(([i, j]) => {
      const x = (j - i) * 42,
        y = (i + j - 2) * 19.5;
      if (i === 1 && j === 1)
        return group(
          x,
          y,
          lid(36, 16, 5, "capMetal", "#a8a6e6") +
            path(rhombus(24, 10), url("glass"), "#dfd6ff") +
            line("M-11 -1 -4 2 10 -4 M-6 4 1 6 14 0", "#fbfaff", 1.4),
        );
      n++;
      const busy = n <= active,
        ready = n <= slots,
        loc = busy ? "active" : ready ? "chip" : "cap";
      const color = busy ? "#bcffdc" : ready ? "#b8a9ff" : "#777488";
      const depth = busy ? 23 : 14;
      return group(
        x,
        y,
        path(rhombus(41, 19), "#161626", "#726c9e") +
          group(
            0,
            -depth,
            lid(
              35,
              16,
              depth,
              loc,
              busy ? "#efffea" : "#b4aedf",
              busy ? "glassL" : "darkL",
              busy ? "glassR" : "darkR",
            ) +
              path(
                rhombus(29, 13),
                busy ? "#d5c5ff77" : "#21155842",
                busy ? "#faf9ff" : "#aca6dd",
                0.8,
              ) +
              line("M-21 0 0 -9 12 -3.8 M-8 6 0 9 21 0", "#f7f3ff69", 0.8) +
              rep(4, (m) =>
                line(
                  "M" + (-30 + m * 6) + " " + (6 + m * 2.76) + "v5",
                  "#8b87ae",
                  1.5,
                ),
              ) +
              line("M8 16 27 7", color, 2.2) +
              (busy
                ? glow(0, 0, 65, 31) + led(0, 0, "#eaffff", 3)
                : led(-6, 17, color, 1.6)),
          ),
      );
    })
    .join("");
  return (
    platform(1000, 123, 137, 63) +
    group(
      1000,
      119,
      lid(138, 63, 14, "cap", "#9496bf") +
        group(0, -7, lid(134, 61, 6, "capMetal", "#bdb1fa")) +
        line("M-131 8 0 68 131 8", "#8179e5", 1.8) +
        group(0, -18, dies),
    )
  );
}
function link(x, reverse, busy, scale = 1) {
  const paths = rep(5, (i) => {
    const y = (i - 2) * 11;
    const d =
      "M0 " +
      y * 0.51 +
      " H52 Q63 " +
      y * 0.51 +
      " 78 " +
      y * 0.82 +
      " L111 " +
      y * 1.72 +
      " Q124 " +
      y * 2 +
      " 138 " +
      y * 2 +
      " h60 Q211 " +
      y * 2 +
      " 226 " +
      y * 1.52 +
      " L257 " +
      y * 0.78 +
      " Q270 " +
      y * 0.5 +
      " 282 " +
      y * 0.5 +
      " H322";
    return (
      line(d, "#1b143d59", 4) +
      line(d, i === 2 ? "#a592ff" : url("tube"), i === 2 ? 1.5 : 1) +
      (busy
        ? '<path class="pulse packet' +
          i +
          '" d="' +
          d +
          '" fill="none" stroke="#f6eeff" stroke-width="2.3" stroke-linecap="round"/>'
        : "") +
      '<circle cx="145" cy="' +
      y * 2 +
      '" r="2.1" fill="#b6abff"/>'
    );
  });
  return group(
    x,
    114,
    '<g transform="scale(' +
      (reverse ? -scale : scale) +
      ' 1)">' +
      paths +
      "</g>",
  );
}
function branch(busy) {
  // The second worker pulls directly from the same queue.
  return rep(3, (i) => {
    const h = 184 + 7 * i;
    const d = `M473 127 C594 130 568 ${h} 688 ${h} H835 Q893 ${h} 940 151 L1036 122`;
    return (
      line(d, "#1b143d59", 4) +
      line(d, i === 1 ? "#a592ff" : "#8370d199", 1.4) +
      (busy
        ? `<path class="pulse packet${i}" d="${d}" fill="none" stroke="#f6eeff" stroke-width="2.3" stroke-linecap="round"/>`
        : "")
    );
  });
}
function edge(x, s) {
  return group(
    x,
    128,
    '<g transform="scale(' +
      s +
      ' 1)">' +
      rep(9, (i) => {
        const y = (i - 4) * 11;
        return line(
          "M0 " + y * 0.4 + "H35L" + (68 + i * 5) + " " + y + "H240",
          "currentColor",
          0.9,
        );
      }) +
      "</g>",
  );
}
export function topology(h) {
  const w = h.worker,
    online = w.online,
    busy = h.stats.active > 0 && online;
  const bg =
    '<rect x="0" width="1200" height="216" fill="url(#lattice)"/>' +
    edge(133, -1) +
    edge(1080, 1);
  if (w.nodes?.length === 2) {
    const [a, b] = w.nodes;
    const compact = (x, origin, art) =>
      `<g transform="translate(${x} 101) scale(.86) translate(-${origin} -110)">${art}</g>`;
    const chip = (node, x) =>
      `<g data-node="${node.id === "worker-1" ? "1" : "2"}" opacity="${node.online ? 1 : 0.48}">` +
      compact(
        x,
        1000,
        processor(node.online ? node.active : 0, node.online ? node.slots : 0),
      ) +
      "</g>";
    const active = (n) => n.online && n.active > 0;
    return (
      '<svg class="topology" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 216" aria-hidden="true">' +
      defs +
      bg +
      link(177, false, active(a) || active(b), 0.76) +
      link(477, false, active(a), 0.76) +
      branch(active(b)) +
      compact(150, 200, control(h.postgres.online)) +
      compact(450, 600, buffer(h.redis.online)) +
      chip(a, 750) +
      chip(b, 1050) +
      "</svg>"
    );
  }
  return (
    '<svg class="topology" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 216" aria-hidden="true">' +
    defs +
    bg +
    link(244, false, busy) +
    link(952, true, busy) +
    control(h.postgres.online) +
    buffer(h.redis.online) +
    processor(online ? w.active : 0, online ? w.slots : 0) +
    "</svg>"
  );
}
