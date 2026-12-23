// Online reader: answer the reader app's /api/* and /vault/* requests from the private repo (via online.js).
(function () {
  const realFetch = window.fetch.bind(window);
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
  let lastSha = null;
  const dataSha = async () => (await (await GL.gh("/commits/web-data", { accept: "application/vnd.github.sha", cache: "no-store" })).text()).trim();
  async function route(url) {
    const u = new URL(url, location.href), p = u.pathname.replace(/^.*?\/(api|vault)\//, "/$1/");
    if (p === "/api/me") return json({ reader: true, online: true, auth: false, fullAccess: false, user: "web", users: {}, push: null });
    if (p === "/api/index") { lastSha ||= await dataSha().catch(() => null); return GL.raw("index.json", "web-data", { cache: "no-cache" }); }
    if (p.startsWith("/vault/")) return GL.raw(decodeURIComponent(p.slice(7)), "master");
    if (p === "/api/changes") {                     // poll the data branch every 2 min instead of a live file watcher
      if (!u.searchParams.has("since")) return json({ seq: 0, paths: [] });
      const since = Number(u.searchParams.get("since"));
      await new Promise(r => setTimeout(r, 120e3));
      const sha = await dataSha().catch(() => lastSha);
      if (sha && lastSha && sha !== lastSha) { lastSha = sha; return json({ seq: since + 1, paths: [], all: true }); }
      lastSha ||= sha; return json({ seq: since, paths: [] });
    }
    return json({ error: "read-only online reader" }, 403);
  }
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    return /^\/(api|vault)\//.test(url) ? route(url) : realFetch(input, init);
  };
  addEventListener("DOMContentLoaded", () => {
    GL.addLogout();
    // In the phone app, return to the dashboard this page was opened from, so that Back there doesn't lead here again.
    document.getElementById("btn-dash")?.addEventListener("click", e => {
      const key = sessionStorage.getItem("dash-entry");
      if (!key || !window.navigation?.entries().some(x => x.key === key)) return;
      e.preventDefault(); navigation.traverseTo(key);
    });
  });
})();
