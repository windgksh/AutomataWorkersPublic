// A trusted gateway chooses the principal from the user's client certificate.
// The public workspace API never accepts a workspace or a role in the body.
import { requireThat, isObject } from "./input.mjs";
import { uuid } from "./wire.mjs";

export const workspaceLimits = Object.freeze({ jobs: 4, leases: 2 });
const slug = (s) => typeof s === "string" && /^[a-z][a-z0-9_-]{0,30}$/.test(s);
export function principal(v) {
  requireThat(
    isObject(v) &&
      slug(v.workspace) &&
      slug(v.member) &&
      ["builder", "reviewer"].includes(v.role),
    "Unknown workspace identity",
    403,
  );
  return { workspace: v.workspace, member: v.member, role: v.role };
}

export function workspaceKey(actor, key) {
  const { workspace, member } = principal(actor);
  requireThat(
    typeof key === "string" && /^[A-Za-z0-9_.:-]{1,96}$/.test(key),
    "Idempotency-Key required",
  );
  // Slashes are never legal in a key on the operator API.
  return "workspace/" + workspace + "/" + member + "/" + key;
}

export function workspaceAction(actor, method, path) {
  const { role } = principal(actor);
  const get = method === "GET",
    post = method === "POST";
  if (get && ["workspace", "jobs", "receipt"].includes(path))
    return { action: path };
  if (post && path === "receipt") return { action: "verify-receipt" };
  if (post && path === "jobs") {
    requireThat(role === "builder", "Builder access required", 403);
    return { action: "create" };
  }
  const bits = /^jobs\/([a-f0-9-]{36})(?:\/([a-z-]+))?$/.exec(path);
  requireThat(bits && uuid(bits[1]), "Not found", 404);
  const [, id, action = "detail"] = bits;
  if (
    get &&
    (!bits[2] || ["patch", "review", "results", "usage"].includes(action))
  )
    return { action, id };
  if (
    post &&
    ["cancel", "retry", "begin-review", "feedback"].includes(action)
  ) {
    const review = action === "begin-review" || action === "feedback";
    requireThat(
      role === (review ? "reviewer" : "builder"),
      review ? "Reviewer access required" : "Builder access required",
      403,
    );
    return { action, id };
  }
  requireThat(false, "Not found", 404);
}
export function controllerPath(actor, method, url) {
  const { workspace, member, role } = principal(actor);
  requireThat(
    typeof url === "string" && url.startsWith("/v1/"),
    "Not found",
    404,
  );
  const path = url.slice(4);
  workspaceAction(actor, method, path);
  return "/v1/team/" + workspace + "/" + member + "/" + role + "/" + path;
}
