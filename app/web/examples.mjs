export function examples(english = true) {
  const t = (ko, en) => en;
  return {
    map: {
      kind: "map",
      name: "Order totals after discounts",
      source:
        "def run(item):\n    subtotal = item['price'] * item['qty']\n    return subtotal * (100 - item['discount']) // 100",
      items: Array.from({ length: 128 }, (_, i) => ({
        price: 100 + i,
        qty: i % 12,
        discount: i % 4 === 0 ? 10 : 0,
      })),
      blockSize: 8,
      parallel: 4,
      timeout: 3,
      reduce: "sum",
    },
    clean: {
      kind: "map",
      name: "File isolation across fresh VMs",
      source:
        "def run(item):\n    import os\n    from pathlib import Path\n    path = Path('marker')\n    assert not path.exists(), 'marker already present'\n    path.write_text(str(item))\n    return {'item': item, 'uid': os.getuid(), 'fresh': True}",
      items: Array.from({ length: 32 }, (_, i) => i + 1),
      blockSize: 1,
      parallel: 4,
      timeout: 3,
      reduce: "list",
    },
    verify: {
      kind: "verify",
      name: "Order total · zero-quantity bug",
      source:
        "def run(item):\n    return item['price'] * (item.get('qty') or 1)",
      candidates: [
        "def run(item):\n    return item['price'] * item.get('qty', 0)",
        "def run(item):\n    return item['price'] * item.get('qty', 1)",
      ],
      cases: [
        { input: { price: 250, qty: 0 }, expected: 0 },
        { input: { price: 250 }, expected: 250 },
        { input: { price: 250, qty: 2 }, expected: 500 },
      ],
      parallel: 3,
      timeout: 3,
    },
    ai: {
      kind: "map",
      name: "Local AI · sum of squares",
      source: "def run(item):\n    return item ** 2",
      items: Array.from({ length: 64 }, (_, i) => i + 1),
      blockSize: 4,
      parallel: 4,
      timeout: 3,
      reduce: "sum",
    },
  };
}

// Same synthetic inputs and functions as one round of ops/check-mix.py.
// Each job goes through the ordinary route and block admission paths.
export function mixedExamples(english = true, seed = 1) {
  const titles = [
    "Order totals",
    "HTTP 5xx counts",
    "Shipping quotes",
    "Sensor alerts",
    "Support routing",
  ];
  const subjects = [
    "Please refund my order",
    "Delivery is late",
    "How do I set this up?",
    "REFUND requested",
  ];
  const jobs = [
    [
      examples(english).map.source,
      (i) => ({ price: 100 + i, qty: i % 12, discount: [0, 5, 10, 20][i % 4] }),
    ],
    [
      "def run(item):\n    return sum(item)",
      (i) =>
        Array.from({ length: 60 }, (_, j) =>
          (i + j) % 4 === 0 ? (i * 7 + j * 13) % 9 : 0,
        ),
    ],
    [
      `def run(item):
    units = (item['grams'] + 499) // 500
    return 2500 + max(0, units - 1) * 350 + item['zone'] * 700`,
      (i) => ({ grams: 1 + ((i * 137) % 8300), zone: i % 4 }),
    ],
    [
      `def run(item):
    return min(1, max(0, abs(item['reading'] - item['target']) - item['tolerance']))`,
      (i) => {
        const target = 200 + (i % 90);
        return {
          reading: target + ((i * 13) % 23) - 11,
          target,
          tolerance: 3 + (i % 10),
        };
      },
    ],
    [
      `def run(item):
    from pathlib import Path
    marker = Path("support-case")
    if marker.exists():
        raise RuntimeError("cross-request state")
    marker.write_text(str(item['case']))
    subject = item["subject"].lower()
    if "refund" in subject:
        return "billing"
    if "delivery" in subject:
        return "logistics"
    return "product"`,
      (i) => ({ case: i, subject: subjects[i % 4] }),
    ],
  ];
  return jobs.map(([source, input], k) => ({
    kind: "map",
    name: titles[k],
    source,
    items: Array.from({ length: 20 }, (_, i) => input(100 * seed + i)),
    parallel: "auto",
    blockSize: 1,
    reuse: true,
    timeout: 5,
  }));
}
