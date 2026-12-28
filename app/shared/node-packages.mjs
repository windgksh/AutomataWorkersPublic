// The lock describes one reviewed, flat, pure-JavaScript dependency graph.
// Resolve nothing implicitly. Only the operator fetches npm artifacts.
import semver from "semver";
import { fileList, projectPath } from "./node-files.mjs";
import { keys, requireThat, isObject } from "./input.mjs";

function packageHeaders(input, field) {
  requireThat(
    Array.isArray(input) && input.length > 0 && input.length <= 12,
    "Provide 1–12 npm pins",
  );
  const names = new Set();
  let count = 0;
  return input
    .map((pkg) => {
      requireThat(isObject(pkg), "Expected a package pin");
      keys(pkg, ["name", "version", "integrity", field]);
      const { name, version, integrity } = pkg;
      requireThat(
        typeof name === "string" &&
          /^(?:@[a-z0-9][a-z0-9_.-]{0,78}\/)?[a-z0-9][a-z0-9_.-]{0,78}$/.test(
            name,
          ) &&
          !name.split("/").includes("node_modules") &&
          !names.has(name),
        "Invalid or duplicate npm package name",
      );
      names.add(name);
      requireThat(
        typeof version === "string" &&
          version.length <= 64 &&
          semver.valid(version) === version,
        "Pin an exact npm version",
      );
      requireThat(
        typeof integrity === "string" &&
          /^sha512-[a-zA-Z0-9+/]{86}==$/.test(integrity) &&
          Buffer.from(integrity.slice(7), "base64").toString("base64") ===
            integrity.slice(7),
        "Pin the npm SHA-512 integrity",
      );
      requireThat(
        Array.isArray(pkg[field]) &&
          pkg[field].length >= 1 &&
          pkg[field].length <= 32 &&
          (count += pkg[field].length) <= 96,
        "Too many or missing package files",
      );
      return { name, version, integrity, [field]: pkg[field] };
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}
export function packagePins(input) {
  return packageHeaders(input, "include").map((pkg) => {
    const include = pkg.include.map((p) => projectPath(p)).sort();
    requireThat(
      include.includes("package.json") &&
        new Set(include).size === include.length,
      "List package.json and unique package paths",
    );
    return { ...pkg, include };
  });
}

function validateTree(manifest, list) {
  // Only selected root dependencies (including test helpers) are needed.
  // Each included package must bring all its required runtime dependencies.
  const graph = new Map(list.map((pkg) => [pkg.name, pkg]));
  const reached = new Set();
  function follow(info, root = false) {
    for (const key of root
      ? [
          "dependencies",
          "devDependencies",
          "peerDependencies",
          "optionalDependencies",
        ]
      : ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const requirements = info[key];
      if (requirements === undefined) continue;
      requireThat(isObject(requirements), "Invalid package dependencies");
      for (const [name, range] of Object.entries(requirements)) {
        const dep = graph.get(name);
        if (
          !dep &&
          (root ||
            key === "optionalDependencies" ||
            (key === "peerDependencies" &&
              info.peerDependenciesMeta?.[name]?.optional === true))
        )
          continue;
        requireThat(
          dep &&
            typeof range === "string" &&
            range.length <= 256 &&
            semver.satisfies(dep.version, range),
          "Missing or incompatible dependency " + name.slice(0, 120),
        );
        if (reached.has(name)) continue;
        reached.add(name);
        follow(dep.manifest);
      }
    }
  }
  follow(manifest, true);
  requireThat(reached.size === graph.size, "Unused npm pin");
}

export function lockedPackages(input, manifest) {
  if (input === undefined) return;
  const normalized = packageHeaders(input, "files").map((pkg) => {
    const files = fileList(pkg.files, 32);
    const paths = new Set(files.map((f) => f.path));
    for (const path of paths) {
      const parts = path.split("/");
      while (parts.pop() && parts.length)
        requireThat(!paths.has(parts.join("/")), "Package path collision");
    }
    let meta;
    try {
      meta = JSON.parse(files.find((f) => f.path === "package.json")?.content);
    } catch {}
    requireThat(
      isObject(meta) && meta.name === pkg.name && meta.version === pkg.version,
      "Package name or version mismatch",
    );
    return { ...pkg, files, manifest: meta };
  });
  validateTree(manifest, normalized);
  return normalized.map(({ manifest, ...pkg }) => pkg);
}
