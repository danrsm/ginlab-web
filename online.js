// ginlab online: everything is read from the private repo with a GitHub token the user pastes.
// No vault data is part of this site. Token: fine-grained, only the ginlab repo, Contents read (+ write for checkboxes).
(function () {
  const REPO = "danrsm/ginlab", API = "https://api.github.com/repos/" + REPO, KEY = "ginlab-token";
  const NEW_TOKEN = "https://github.com/settings/personal-access-tokens/new?name=ginlab-web&description=ginlab%20dashboard%20(read%20%2B%20tick%20done)&target_name=danrsm&expires_in=365&contents=write";
  const stored = () => localStorage.getItem(KEY) || sessionStorage.getItem(KEY);
  const enc = p => p.split("/").map(encodeURIComponent).join("/");

  function logout() { localStorage.removeItem(KEY); sessionStorage.removeItem(KEY); location.reload(); }

  function loginUI(msg) {
    return new Promise(resolve => {
      const d = document.createElement("div");
      d.innerHTML = `<style>
        .gl-login{position:fixed;inset:0;display:grid;place-items:center;background:#0b1220;z-index:9999;font:15px/1.45 system-ui,sans-serif;color:#e6edf7}
        .gl-box{width:min(420px,92vw);background:#14213b;border:1px solid #2a3d63;border-radius:14px;padding:22px}
        .gl-box h2{margin:0 0 6px;font-size:20px} .gl-box p{color:#9fb0c8;margin:6px 0 14px;font-size:13.5px}
        .gl-box input[type=password]{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #2a3d63;background:#0b1220;color:#fff;font:14px monospace}
        .gl-box label{display:flex;gap:8px;align-items:center;margin:12px 0;font-size:14px}
        .gl-box button{width:100%;padding:10px;border:0;border-radius:8px;background:#9fd3ff;color:#0b1220;font-weight:700;font-size:15px}
        .gl-err{color:#ff8a8a;font-size:13px;min-height:1em;margin-top:8px} .gl-box a{color:#9fd3ff}</style>
        <form class="gl-login"><div class="gl-box"><h2>ginlab</h2>
        <p>Paste a GitHub fine-grained token for the <b>ginlab</b> repo (Contents: read and write).
        <a href="${NEW_TOKEN}" target="_blank" rel="noopener">Create one</a>.</p>
        <input type="password" autocomplete="off" placeholder="github_pat_…" required>
        <label><input type="checkbox" checked> Remember on this device</label>
        <button>Open</button><div class="gl-err">${msg || ""}</div></div></form>`;
      document.body.appendChild(d);
      const f = d.querySelector("form");
      f.onsubmit = async e => {
        e.preventDefault();
        const t = f.querySelector("input[type=password]").value.trim(), err = f.querySelector(".gl-err");
        err.textContent = "Checking…";
        const r = await fetch(API, { headers: { Authorization: "Bearer " + t }, cache: "no-store" }).catch(() => null);
        if (!r || !r.ok) { err.textContent = r ? `GitHub said ${r.status}: this token can't read ${REPO}.` : "Network error."; return; }
        (f.querySelector("input[type=checkbox]").checked ? localStorage : sessionStorage).setItem(KEY, t);
        d.remove(); resolve(t);
      };
    });
  }

  let tokenP = null;
  const token = () => tokenP ||= (stored() ? Promise.resolve(stored()) : loginUI());

  async function gh(path, { accept = "application/vnd.github+json", ...opt } = {}) {
    const t = await token();
    const r = await fetch(API + path, { ...opt, headers: { Authorization: "Bearer " + t, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", ...(opt.headers || {}) } });
    if (r.status === 401) { localStorage.removeItem(KEY); sessionStorage.removeItem(KEY); tokenP = null; await loginUI("The saved token stopped working (expired or revoked). Paste a new one."); return gh(path, { accept, ...opt }); }
    return r;
  }
  const raw = (path, ref = "master", opt = {}) => gh(`/contents/${enc(path)}?ref=${ref}`, { accept: "application/vnd.github.raw+json", ...opt });

  const b64dec = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, "")), c => c.charCodeAt(0)));
  const b64enc = s => { const b = new TextEncoder().encode(s); let o = ""; for (let i = 0; i < b.length; i += 0x8000) o += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(o); };

  let doneMod = null;
  async function apply(item) {
    doneMod ||= import(URL.createObjectURL(new Blob([await (await raw("dashboards/done.mjs", "master", { cache: "no-store" })).text()], { type: "text/javascript" })));
    const pl = (await doneMod).plan(item);
    for (let attempt = 0; attempt < 3; attempt++) {
      const g = await gh(`/contents/${enc(pl.path)}?ref=master`, { cache: "no-store" });
      if (!g.ok) throw new Error(`read ${pl.path}: ${g.status}`);
      const j = await g.json();
      const r = await gh(`/contents/${enc(pl.path)}`, { method: "PUT", body: JSON.stringify({
        message: `${pl.message}\n\n(ticked on the online dashboard)`, content: b64enc(pl.edit(b64dec(j.content))), sha: j.sha, branch: "master" }) });
      if (r.ok) return;
      if (r.status === 403 || r.status === 404) throw new Error("this token is read-only (it needs Contents: read and write)");
      if (r.status !== 409 && r.status !== 422) throw new Error(`GitHub said ${r.status}`);
    }
    throw new Error("the file kept changing; try again");
  }

  const loadDash = async week => {
    const r = await raw(`dashboards/${week}/data.json`, "web-data", { cache: "no-cache" });
    if (!r.ok) throw new Error(`no data for ${week} yet`);
    return r.json();
  };

  function addLogout() {
    const b = document.createElement("button");
    b.textContent = "Log out"; b.title = "Forget the GitHub token on this device";
    b.style.cssText = "position:fixed;right:10px;bottom:10px;z-index:9998;font:12px system-ui;padding:4px 10px;border-radius:999px;border:1px solid #8888;background:#0008;color:#ddd;cursor:pointer;opacity:.6";
    if (document.getElementById("mnav") && innerWidth <= 760) b.style.bottom = "64px";      // above the reader's bottom bar on a phone
    b.onclick = () => confirm("Forget the token on this device?") && logout();
    document.body.appendChild(b);
  }

  window.GL = { token, gh, raw, apply, loadDash, logout, addLogout, REPO };
})();
