// The console and CLI use the same envelope for each attempt. A network
// timeout cannot tell a caller whether the first submit committed.
const temporary = new Set([408, 429, 502, 503, 504]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function requestJSON(
  url,
  data,
  {
    key,
    timeout = 10000,
    fetcher = fetch,
    sleep = pause,
    retryRead = false,
  } = {},
) {
  const writing = data !== undefined;
  // systemd waits three seconds before restarting a crashed controller.
  // Only an existing job's read-only watch should bridge that entire gap.
  const following = !writing && retryRead;
  const deadline = following ? performance.now() + 15000 : Infinity;
  const path = new URL(url, "http://localhost").pathname;
  const submit =
    writing &&
    key &&
    path.match(/^\/v1\/jobs(?:\/([a-f0-9-]{36})\/(retry|isolate))?$/);
  const repeatable = submit || following;
  const request = {
    method: writing ? "POST" : "GET",
    redirect: "error",
    body: writing ? JSON.stringify(data) : undefined,
    headers: {
      ...(writing ? { "Content-Type": "application/json" } : {}),
      ...(key && (writing || path === "/v1/receipt")
        ? { "Idempotency-Key": key }
        : {}),
    },
  };
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0)
      throw new DOMException("Job read timed out", "TimeoutError");
    let response;
    try {
      response = await fetcher(url, {
        ...request,
        signal: AbortSignal.timeout(Math.min(remaining, timeout)),
      });
      if (response.ok) return await response.json();
      const body = await response.json().catch(() => null);
      throw Object.assign(Error(body?.error || "HTTP " + response.status), {
        status: response.status,
      });
    } catch (e) {
      const transient = e.status
        ? temporary.has(e.status)
        : ["TypeError", "TimeoutError", "SyntaxError"].includes(e.name);
      if (!repeatable || !transient) throw e;
      const retryAfter = response?.headers?.get("Retry-After");
      const minimum = retryAfter == null ? 0 : Number(retryAfter) * 1000;
      const blocked =
        !Number.isFinite(minimum) || minimum > 2000 || minimum < 0;
      if (blocked || attempt >= (following ? 5 : 2)) {
        if (!submit || e.status === 429) throw e;
        // A receipt lookup cannot create work, even when the last write
        // never arrived. Verify the original body to catch key reuse.
        if (!blocked) {
          if (minimum) await sleep(minimum);
          const endpoint = String(url).startsWith("/")
            ? "/v1/receipt"
            : new URL("/v1/receipt", url).href;
          const original = submit[1]
            ? { [submit[2]]: submit[1] }
            : JSON.parse(request.body);
          try {
            const receipt = await requestJSON(endpoint, original, {
              key,
              timeout,
              fetcher,
              sleep,
            });
            if (receipt?.duplicate && receipt.id) return receipt;
          } catch (lookup) {
            if (lookup.status === 409) throw lookup;
          }
        }
        e.unconfirmed = true;
        throw e;
      }
      const backoff = Math.min(2000, 250 * 2 ** attempt);
      const delay = Math.max(
        minimum,
        backoff + Math.floor(Math.random() * backoff),
      );
      if (performance.now() + delay >= deadline) throw e;
      await sleep(delay);
    }
  }
}
