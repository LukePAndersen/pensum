// Shared test helpers: a global fetch mock (no network) and fixtures.
export const DOMAIN = "your-school.instructure.com";
export const ORIGIN = `https://${DOMAIN}`;
export const TOKEN = "t0k3n-for-tests-0123456789abcdef"; // gitleaks:allow

const realFetch = globalThis.fetch;

/**
 * Replace global fetch. `handler(url: URL, init) => { status?, body?, headers? } | undefined`.
 * Unhandled requests fail the call loudly. Returns { calls, restore }.
 */
export function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    calls.push({ url, init, method: (init.method ?? "GET").toUpperCase(), headers: { ...(init.headers ?? {}) }, body: init.body });
    const r = await handler(url, init);
    if (!r) return new Response(JSON.stringify({ errors: [{ message: `unmocked ${url.pathname}` }] }), { status: 599 });
    const body = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(r.status === 204 ? null : body, {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  };
  return { calls, restore: () => (globalThis.fetch = realFetch) };
}

export const iso = (ms) => new Date(ms).toISOString();
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export function baseConfig(overrides = {}) {
  return {
    canvasToken: "1234~abcdefabcdefabcdefabcdef",
    canvasDomain: DOMAIN,
    transport: "http",
    port: 0,
    authToken: TOKEN,
    authInPath: false,
    trustProxy: 1,
    timezone: "America/New_York",
    excludeTerms: [],
    ...overrides,
  };
}
