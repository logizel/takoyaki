// Routes global fetch to canned GitHub responses. Each handler returns
// [status, body, headers?]; unknown URLs fail the test loudly.
export function stubGitHub(routes) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method ?? "GET"} ${String(url).replace("https://api.github.com", "")}`;
    calls.push({ key, init });
    for (const [pattern, handler] of routes) {
      if (key.startsWith(pattern)) {
        const [status, body, headers] = typeof handler === "function" ? await handler(init, key) : handler;
        return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
      }
    }
    throw new Error(`unexpected request: ${key}`);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}
