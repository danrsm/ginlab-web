// Vault pages wear the weekly dashboard's theme (see "The month's theme" in dashboards/DESIGN.md).
// Each dashboard page has a <style id="theme" data-week="2026-W51"> that sets the --th-* variables; app.css maps
// them onto the reader's colours when <html> has the class "themed". The dashboard (common.js) saves its theme in
// localStorage['dash-theme'] = {week, css, t} whenever it is opened or focused, so a page opened from it matches,
// also in a reader tab that is already open. Opened on its own, the reader takes the current week's theme.
(function () {
  const KEY = 'dash-theme', root = document.documentElement;
  const sunday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - d.getDay()); return d; };
  const week = () => {                                                  // ISO week of this week's Sunday
    const s = sunday(), t = new Date(Date.UTC(s.getFullYear(), s.getMonth(), s.getDate()));
    t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
    const y = t.getUTCFullYear();
    return `${y}-W${String(Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7)).padStart(2, '0')}`;
  };
  const saved = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };

  let applied = [];
  function apply(css) {
    let style;
    try { const s = new CSSStyleSheet(); s.replaceSync(css); style = [...s.cssRules].find(r => r.selectorText === ':root')?.style; } catch {}
    const names = style ? [...style].filter(n => n.startsWith('--th-')) : [];
    if (!names.includes('--th-bg') || !names.includes('--th-text')) return false;   // not a theme: keep the current look
    for (const n of applied) root.style.removeProperty(n);
    for (const n of names) root.style.setProperty(n, style.getPropertyValue(n));
    applied = names;
    root.classList.add('themed');
    for (const m of document.querySelectorAll('meta[name=theme-color]')) m.content = style.getPropertyValue('--th-panel').trim();
    dispatchEvent(new Event('themechange'));                            // the link graph is a canvas: redraw it
    return true;
  }

  async function refresh() {
    const s = saved(), wk = week();
    if (s && s.week !== wk && s.t >= sunday().getTime()) return;         // Dan is looking at another week's dashboard
    try {
      const r = await fetch(`/vault/dashboards/${wk}/index.html`);
      if (!r.ok) return;                                                // no page yet: last week's theme stays
      const css = new DOMParser().parseFromString(await r.text(), 'text/html').getElementById('theme')?.textContent;
      if (css && apply(css)) localStorage.setItem(KEY, JSON.stringify({ week: wk, css, t: Date.now() }));
    } catch {}
  }

  const s = saved();
  if (s?.css) apply(s.css);                                             // before the first paint
  addEventListener('storage', e => { if (e.key === KEY) { const n = saved(); if (n?.css) apply(n.css); } });
  addEventListener('DOMContentLoaded', refresh);
})();
