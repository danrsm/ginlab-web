// Silicon Bridge vault browser: client.
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('sb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('sb.' + k, JSON.stringify(v)); } catch {} },
};

// ============================================================ vault model

const V = { root: '', files: new Map(), pages: [], byName: new Map(), backlinks: new Map() };

// Absolute paths (from Claude's tool calls) to vault-relative ones; Windows paths use
// backslashes and any drive-letter case.
function stripRoot(p) {
  if (!p || !V.root) return p;
  const n = String(p).replace(/\\/g, '/'), root = V.root + '/';
  const win = V.platform === 'win32';
  return (win ? n.toLowerCase().startsWith(root.toLowerCase()) : n.startsWith(root)) ? n.slice(root.length) : p;
}
const baseName = p => p.split('/').pop().replace(/\.md$/i, '');
const folderOf = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';

function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  if (!m) return { fm: {}, body: text, fmLines: 0, fmError: null };
  let fm = {}, fmError = null;
  try { fm = jsyaml.load(m[1], { schema: jsyaml.CORE_SCHEMA }) || {}; } catch (e) { fmError = e.message; }
  return { fm, body: text.slice(m[0].length), fmLines: m[0].split('\n').length - (m[2] ? 1 : 0), fmError };
}

function parsePage(f) {
  const { fm, body, fmLines, fmError } = splitFrontmatter(f.content);
  const inline = {};
  for (const m of body.matchAll(/^\s*[-*]?\s*\**([A-Za-z][\w \-]*?)\**::\s*(.+)$/gm)) inline[m[1].trim().toLowerCase().replace(/\s+/g, '-')] = m[2].trim();
  const links = [];
  const scan = (s, inFm) => { for (const m of String(s).matchAll(/!?\[\[([^\]\n]+?)\]\]/g)) links.push({ target: m[1], fm: inFm }); };
  scan(body.replace(/```[\s\S]*?```/g, ''), false);
  scan(JSON.stringify(fm), true);
  for (const m of body.matchAll(/\]\(([^)\s]+\.md)(#[^)]*)?\)/g)) if (!/^[a-z]+:/i.test(m[1])) links.push({ target: decodeURIComponent(m[1]), md: true });
  const tags = new Set([...(Array.isArray(fm.tags) ? fm.tags : fm.tags ? [fm.tags] : [])].map(String));
  for (const m of body.matchAll(/(?:^|\s)#([A-Za-z][\w\-/]*)/g)) tags.add(m[1]);
  return { ...f, name: baseName(f.path), folder: folderOf(f.path), fm, body, fmLines, fmError, inline, links, tags: [...tags], type: fm.type || 'other' };
}

function buildIndex(data) {
  V.root = data.root; V.vault = data.vault; V.platform = data.platform;
  V.files = new Map(); V.byName = new Map();
  for (const f of data.files) {
    const entry = f.path.endsWith('.md') ? parsePage(f) : { ...f, name: f.path.split('/').pop(), folder: folderOf(f.path), type: 'file' };
    V.files.set(f.path, entry);
    const key = (f.path.endsWith('.md') ? baseName(f.path) : f.path.split('/').pop()).toLowerCase();
    if (!V.byName.has(key)) V.byName.set(key, entry);
  }
  V.pages = [...V.files.values()].filter(f => f.path.endsWith('.md'));
  V.backlinks = new Map();
  for (const p of V.pages) {
    p.out = new Set();
    for (const l of p.links) {
      const t = resolveLink(l.target, p.path);
      if (t && t.path !== p.path) {
        p.out.add(t.path);
        if (!V.backlinks.has(t.path)) V.backlinks.set(t.path, new Set());
        V.backlinks.get(t.path).add(p.path);
      }
    }
  }
}

// "Name", "Name#Heading", "Name|alias", "Folder/Name", "Folder/Name.md", absolute paths.
function splitTarget(raw) {
  let t = String(raw).split('|')[0].trim(), anchor = '';
  const h = t.indexOf('#');
  if (h >= 0) { anchor = t.slice(h + 1); t = t.slice(0, h); }
  return { t, anchor };
}

function resolveLink(raw, fromPath = '') {
  let { t } = splitTarget(raw);
  if (!t) return fromPath ? V.files.get(fromPath) : null;
  t = t.replace(/\\/g, '/');
  t = stripRoot(t);
  t = t.replace(/^\.?\//, '');
  if (V.files.has(t)) return V.files.get(t);
  if (V.files.has(t + '.md')) return V.files.get(t + '.md');
  const rel = folderOf(fromPath) ? folderOf(fromPath) + '/' + t : t;
  if (V.files.has(rel)) return V.files.get(rel);
  if (V.files.has(rel + '.md')) return V.files.get(rel + '.md');
  const key = t.split('/').pop().replace(/\.md$/i, '').toLowerCase();
  if (V.byName.has(key)) return V.byName.get(key);
  const withExt = t.split('/').pop().toLowerCase();
  return V.byName.get(withExt) || null;
}

async function loadIndex() {
  const r = await fetch('/api/index');
  buildIndex(await r.json());
}

// ============================================================ markdown

marked.use({
  gfm: true,
  extensions: [
    {
      name: 'wikilink', level: 'inline',
      start(src) { const i = src.indexOf('[['); return i < 0 ? undefined : (src[i - 1] === '!' ? i - 1 : i); },
      tokenizer(src) {
        const m = /^(!?)\[\[([^\]\n]+?)\]\]/.exec(src);
        if (m) return { type: 'wikilink', raw: m[0], embed: !!m[1], target: m[2] };
      },
      renderer(t) {
        const [target, alias] = t.target.split('|');
        if (t.embed) return `<span class="embed-ph" data-embed="${esc(target)}"></span>`;
        const label = alias || target.replace(/#\^?/, ' › ');
        return `<a class="internal" data-wl="${esc(target)}">${esc(label)}</a>`;
      },
    },
    {
      name: 'tag', level: 'inline',
      start(src) { const m = /(^|\s)#[A-Za-z]/.exec(src); return m ? m.index + m[1].length : undefined; },
      tokenizer(src) { const m = /^#([A-Za-z][\w\-/]*)/.exec(src); if (m) return { type: 'tag', raw: m[0], tag: m[1] }; },
      renderer(t) { return `<span class="tag">#${esc(t.tag)}</span>`; },
    },
    {
      name: 'highlight', level: 'inline',
      start(src) { const i = src.indexOf('=='); return i < 0 ? undefined : i; },
      tokenizer(src) { const m = /^==([^=\n]+)==/.exec(src); if (m) return { type: 'highlight', raw: m[0], text: m[1] }; },
      renderer(t) { return `<mark>${esc(t.text)}</mark>`; },
    },
  ],
});

// Render a markdown body into an element as line-tagged blocks, so line ranges can be highlighted.
function renderMarkdown(el, body, { lineOffset = 0, sourcePath = '', embedDepth = 0 } = {}) {
  const tokens = marked.lexer(body);
  let line = lineOffset + 1;
  const parts = [];
  for (const tok of tokens) {
    const n = (tok.raw.match(/\n/g) || []).length;
    const start = line, end = line + Math.max(0, n - (tok.raw.endsWith('\n') ? 1 : 0));
    line += n;
    if (tok.type === 'space') continue;
    let html;
    if (tok.type === 'code' && tok.lang === 'dataview') html = `<div class="dv" data-q="${esc(tok.text)}"></div>`;
    else { const arr = [tok]; arr.links = tokens.links; html = marked.parser(arr); }
    parts.push({ html, start, end, tok });
  }
  el.innerHTML = parts.map((p, i) => `<div class="blk" data-l1="${p.start}" data-l2="${p.end}" data-i="${i}">${p.html}</div>`).join('');
  // List items get their own line tags so a single log entry can be highlighted.
  for (const [i, p] of parts.entries()) {
    if (p.tok.type !== 'list') continue;
    const lis = $$(':scope > ul > li, :scope > ol > li', el.children[i]);
    let l = p.start;
    p.tok.items.forEach((it, j) => {
      const n = (it.raw.match(/\n/g) || []).length;
      if (lis[j]) { lis[j].dataset.l1 = l; lis[j].dataset.l2 = l + Math.max(0, n - (it.raw.endsWith('\n') ? 1 : 0)); lis[j].classList.add('blk'); }
      l += n;
    });
  }
  decorate(el, sourcePath, embedDepth);
  return el;
}

function renderInline(s, sourcePath) {
  const span = document.createElement('span');
  span.innerHTML = marked.parseInline(String(s));
  decorate(span, sourcePath);
  return span.innerHTML;
}

// Turn wikilinks, vault-relative links, code paths, embeds, callouts and dataview blocks into live elements.
function decorate(el, sourcePath, embedDepth = 0) {
  for (const a of $$('a[data-wl]', el)) {
    const { anchor } = splitTarget(a.dataset.wl);
    const f = resolveLink(a.dataset.wl, sourcePath);
    if (f) { a.dataset.path = f.path; a.dataset.anchor = anchor; a.href = hrefFor(f.path, anchor); }
    else { a.classList.add('unresolved'); a.title = 'Not created yet'; a.href = '#'; }
  }
  for (const a of $$('a[href]:not(.internal)', el)) {
    const href = a.getAttribute('href');
    if (/^(https?|mailto|obsidian):/i.test(href) || href.startsWith('#/')) { if (/^https?:/.test(href)) a.target = '_blank'; continue; }
    let [p, anchor = ''] = href.split('#');
    try { p = decodeURIComponent(p); anchor = decodeURIComponent(anchor); } catch {}
    const f = resolveLink(p, sourcePath);
    if (f) { a.classList.add('internal'); a.dataset.path = f.path; a.dataset.anchor = anchor; a.href = hrefFor(f.path, anchor); }
  }
  // `People/X.md` or `People/X.md:12-20` in inline code.
  for (const c of $$('code', el)) {
    if (c.closest('pre') || c.closest('a')) continue;
    const m = /^(.+?\.(?:md|pdf|png|jpe?g))(?::(\d+)(?:-(\d+))?)?$/i.exec(c.textContent.trim());
    if (!m) continue;
    const f = resolveLink(m[1], sourcePath);
    if (!f) continue;
    const anchor = m[2] ? `L${m[2]}${m[3] ? '-L' + m[3] : ''}` : '';
    const a = document.createElement('a');
    a.className = 'internal'; a.dataset.path = f.path; a.dataset.anchor = anchor; a.href = hrefFor(f.path, anchor);
    a.dataset.weak = '1'; // a mention, not an explicit link: lower priority for auto-open
    c.replaceWith(a); a.appendChild(c);
  }
  for (const ph of $$('.embed-ph', el)) {
    const f = resolveLink(ph.dataset.embed, sourcePath);
    if (!f) { ph.outerHTML = `<a class="internal unresolved">${esc(ph.dataset.embed)}</a>`; continue; }
    const src = '/vault/' + f.path.split('/').map(encodeURIComponent).join('/');
    if (/\.(png|jpe?g|gif|svg|webp)$/i.test(f.path)) ph.outerHTML = `<img src="${src}" alt="${esc(f.name)}">`;
    else if (/\.pdf$/i.test(f.path)) ph.outerHTML = `<iframe class="embed-pdf" src="${src}"></iframe>`;
    else if (f.body != null && embedDepth < 1) {
      const box = document.createElement('div'); box.className = 'embed markdown';
      const { anchor } = splitTarget(ph.dataset.embed);
      renderMarkdown(box, anchor ? sectionOf(f.body, anchor) : f.body, { sourcePath: f.path, embedDepth: embedDepth + 1 });
      ph.replaceWith(box);
    } else ph.outerHTML = `<a class="internal" data-path="${esc(f.path)}" href="${hrefFor(f.path)}">${esc(f.name)}</a>`;
  }
  for (const bq of $$('blockquote', el)) {
    const p = bq.firstElementChild;
    const m = p && /^\[!(\w+)\][+-]?\s*(.*)/.exec(p.innerHTML);
    if (!m) continue;
    bq.classList.add('callout');
    p.innerHTML = `<div class="callout-title">${m[2] || m[1]}</div>` + p.innerHTML.slice(m[0].length).replace(/^\s*(<br>)?/, '');
  }
  for (const d of $$('.dv', el)) {
    try { d.replaceWith(runDataview(d.dataset.q, sourcePath)); }
    catch (e) { d.innerHTML = `<div class="dv-error">Dataview: ${esc(e.message)}</div>`; }
  }
}

function sectionOf(body, heading) {
  const lines = body.split('\n');
  const i = lines.findIndex(l => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, '').trim().toLowerCase() === heading.toLowerCase());
  if (i < 0) return body;
  const level = lines[i].match(/^#+/)[0].length;
  let j = i + 1;
  while (j < lines.length && !(new RegExp(`^#{1,${level}}\\s`).test(lines[j]))) j++;
  return lines.slice(i, j).join('\n');
}

// ============================================================ dataview (a practical subset)

function fieldOf(page, name) {
  const n = name.trim();
  const lower = n.toLowerCase();
  if (lower === 'file.name') return page.name;
  if (lower === 'file.link') return `[[${page.name}]]`;
  if (lower === 'file.path') return page.path;
  if (lower === 'file.folder') return page.folder;
  if (lower === 'file.mtime') return new Date(page.mtime).toISOString().slice(0, 16).replace('T', ' ');
  if (lower === 'file.tags') return page.tags;
  for (const k of Object.keys(page.fm)) if (k.toLowerCase() === lower || k.toLowerCase().replace(/[-_ ]/g, '') === lower.replace(/[-_ ]/g, '')) return page.fm[k];
  const ik = lower.replace(/\s+/g, '-');
  if (ik in page.inline) return page.inline[ik];
  return null;
}

function parseExpr(src, here) {
  const toks = [];
  const re = /\s*(?:("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?)|(!=|<=|>=|=|<|>|\(|\)|,|!)|([A-Za-z_][\w.\-]*))/y;
  let m;
  while (re.lastIndex < src.length && (m = re.exec(src))) toks.push(m[1] ? { s: JSON.parse(m[1]) } : m[2] ? { n: +m[2] } : m[3] ? { op: m[3] } : { id: m[4] });
  if (re.lastIndex < src.trim().length) throw new Error(`cannot parse WHERE near "${src.slice(re.lastIndex)}"`);
  let i = 0;
  const peek = () => toks[i], next = () => toks[i++];
  const isWord = (t, w) => t && t.id && t.id.toLowerCase() === w;
  function or() { let l = and(); while (isWord(peek(), 'or')) { next(); const r = and(), a = l; l = p => truthy(a(p)) || truthy(r(p)); } return l; }
  function and() { let l = not(); while (isWord(peek(), 'and')) { next(); const r = not(), a = l; l = p => truthy(a(p)) && truthy(r(p)); } return l; }
  function not() { if (peek()?.op === '!') { next(); const e = not(); return p => !truthy(e(p)); } return cmp(); }
  function cmp() {
    const l = atom();
    const t = peek();
    if (t && ['=', '!=', '<', '>', '<=', '>='].includes(t.op)) {
      next(); const r = atom();
      return p => {
        let a = norm(l(p)), b = norm(r(p));
        switch (t.op) {
          case '=': return a === b; case '!=': return a !== b;
          case '<': return a != null && b != null && a < b; case '>': return a != null && b != null && a > b;
          case '<=': return a != null && b != null && a <= b; case '>=': return a != null && b != null && a >= b;
        }
      };
    }
    return l;
  }
  function atom() {
    const t = next();
    if (!t) throw new Error('unexpected end of WHERE');
    if (t.op === '(') { const e = or(); next(); return e; }
    if ('s' in t) return () => t.s;
    if ('n' in t) return () => t.n;
    if (t.id && peek()?.op === '(') {
      next(); const args = [];
      while (peek() && peek().op !== ')') { args.push(or()); if (peek()?.op === ',') next(); }
      next();
      const fn = t.id.toLowerCase();
      if (fn === 'contains') return p => { const a = args[0](p), b = norm(args[1](p)); return Array.isArray(a) ? a.map(norm).includes(b) : String(a ?? '').toLowerCase().includes(String(b).toLowerCase()); };
      if (fn === 'date') return p => { const v = args[0](p); return v === 'today' || v == null ? new Date().toISOString().slice(0, 10) : norm(v); };
      if (fn === 'length') return p => { const v = args[0](p); return v == null ? 0 : v.length; };
      throw new Error(`unknown function ${t.id}`);
    }
    if (t.id === 'true') return () => true;
    if (t.id === 'false') return () => false;
    if (t.id === 'null') return () => null;
    if (t.id === 'today') return () => new Date().toISOString().slice(0, 10);
    if (/^this\./i.test(t.id)) { const self = V.files.get(here); return () => self ? fieldOf(self, t.id.slice(5)) : null; }
    return p => fieldOf(p, t.id);
  }
  const e = or();
  return p => truthy(e(p));
}
const norm = v => v == null || v === '' ? null : typeof v === 'string' ? v.replace(/^\[\[(.*?)(\|.*)?\]\]$/, '$1') : v;
const truthy = v => !(v == null || v === false || v === '' || (Array.isArray(v) && !v.length));

function cmpVals(a, b) {
  a = norm(a); b = norm(b);
  if (a == null && b == null) return 0; if (a == null) return 1; if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function splitTop(s, sep = ',') {
  const out = []; let cur = '', q = false, depth = 0;
  for (const c of s) {
    if (c === '"') q = !q;
    if (!q && c === '(') depth++; if (!q && c === ')') depth--;
    if (!q && !depth && c === sep) { out.push(cur); cur = ''; } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map(x => x.trim());
}

function runDataview(src, here) {
  const q = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).join(' ');
  const parts = q.split(/\b(FROM|WHERE|SORT|GROUP BY|LIMIT|FLATTEN)\b/);
  const head = parts[0].trim();
  const clauses = {};
  for (let i = 1; i < parts.length; i += 2) clauses[parts[i]] = parts[i + 1].trim();
  const hm = /^(TABLE|LIST|TASK)(\s+WITHOUT\s+ID)?\s*(.*)$/i.exec(head);
  if (!hm) throw new Error('only TABLE and LIST queries are supported');
  const kind = hm[1].toUpperCase(), withoutId = !!hm[2];
  let rows = [...V.pages];
  if (clauses.FROM) {
    const alts = clauses.FROM.split(/\s+or\s+/i).map(s => s.trim());
    rows = rows.filter(p => alts.some(a => {
      if (a.startsWith('"')) { const f = JSON.parse(a); return p.path === f || p.path.startsWith(f.replace(/\/$/, '') + '/'); }
      if (a.startsWith('#')) return p.tags.some(t => t === a.slice(1) || t.startsWith(a.slice(1) + '/'));
      if (a.startsWith('[[')) { const t = resolveLink(a.slice(2, -2), here); return t && (p.out.has(t.path) || V.backlinks.get(p.path)?.has(t.path)); }
      return false;
    }));
  }
  if (clauses.WHERE) { const pred = parseExpr(clauses.WHERE, here); rows = rows.filter(p => { try { return pred(p); } catch { return false; } }); }
  if (clauses.SORT) {
    const keys = splitTop(clauses.SORT).map(k => { const m = /^(.*?)(?:\s+(ASC|DESC|ASCENDING|DESCENDING))?$/i.exec(k); return { f: m[1], desc: /^desc/i.test(m[2] || '') }; });
    rows.sort((a, b) => { for (const k of keys) { const c = cmpVals(fieldOf(a, k.f), fieldOf(b, k.f)); if (c) return k.desc ? -c : c; } return 0; });
  }
  if (clauses.LIMIT) rows = rows.slice(0, parseInt(clauses.LIMIT, 10));
  const cols = kind === 'TABLE' ? splitTop(hm[3]).map(c => { const m = /^(.*?)\s+AS\s+"([^"]*)"$/i.exec(c); return m ? { f: m[1], label: m[2] } : { f: c, label: c }; }) : [];
  const groups = new Map();
  if (clauses['GROUP BY']) for (const r of rows) { const g = norm(fieldOf(r, clauses['GROUP BY'])) ?? '—'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }
  else groups.set(null, rows);

  const link = p => `<a class="internal" data-path="${esc(p.path)}" href="${hrefFor(p.path)}">${esc(p.name)}</a>`;
  const cell = (p, f) => {
    const v = fieldOf(p, f);
    if (v == null) return '';
    const s = Array.isArray(v) ? v.join(', ') : String(v);
    const status = f.toLowerCase() === 'status' ? ` class="pill s-${esc(s)}"` : '';
    return status ? `<span${status}>${esc(s)}</span>` : renderInline(s, p.path);
  };
  const wrap = document.createElement('div');
  wrap.className = 'dv-result';
  let html = '';
  for (const [g, rs] of groups) {
    if (g !== null) html += `<div class="dv-group">${esc(g)} <span class="pill">${rs.length}</span></div>`;
    if (kind === 'LIST') html += `<ul>${rs.map(p => `<li>${link(p)}${hm[3] ? ': ' + cell(p, hm[3]) : ''}</li>`).join('')}</ul>`;
    else html += `<table><thead><tr>${withoutId ? '' : '<th>File</th>'}${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rs.map(p => `<tr>${withoutId ? '' : `<td>${link(p)}</td>`}${cols.map(c => `<td>${cell(p, c.f)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }
  if (!rows.length) html = '<div class="dv-group">No results</div>';
  wrap.innerHTML = html;
  return wrap;
}

// ============================================================ navigation

const nav = { stack: [], idx: -1, path: null, mode: 'preview', target: null };
const hrefFor = (p, anchor) => '#/' + p.split('/').map(encodeURIComponent).join('/') + (anchor ? '?a=' + encodeURIComponent(anchor) : '');

function parseHash() {
  const h = location.hash;
  if (h === '#graph') return { path: ':graph' };
  if (!h.startsWith('#/')) return null;
  const [p, qs] = h.slice(2).split('?');
  if (!p) return null; // "#/?chat=<id>", a link to a chat (see chatInHash)
  const anchor = new URLSearchParams(qs || '').get('a') || '';
  return { path: p.split('/').map(decodeURIComponent).join('/'), anchor };
}

// target: { anchor: 'Heading' | 'L12-L15' | '^block', text: 'snippet to find' }
function open(path, target = {}, { push = true } = {}) {
  if (path !== ':graph' && !V.files.has(path)) { toast(`Not found: ${path}`); return; }
  // On a phone, show the page, unless the chat opened it: then only mark the Page tab.
  // (a page the chat opened only puts a dot on the Files tab)
  if (MOBILE.matches && push && $('#app').dataset.pane !== 'page') autoOpening ? $('#mnav [data-pane=files]').classList.add('badge') : setPane('page', { record: false });
  if (push) {
    nav.stack = nav.stack.slice(0, nav.idx + 1);
    if (nav.stack[nav.idx] !== path) { nav.stack.push(path); nav.idx++; }
  }
  const first = nav.path === null, same = nav.path === path;
  nav.path = path; nav.target = target;
  if (push) recordHistory({ replace: first });
  renderCurrent();
  if (path === ':graph') { renderGlobalGraph(); updateChrome(); return; }
  if (nav.mode === 'edit' && !same) nav.mode = 'preview';
  renderPage({ keepScroll: same && !target.anchor && !target.text && !target.lines });
  updateChrome();
  store.set('last', path);
}

// The browser's history follows the app: every page opened and, on a phone, every change of view is an
// entry, so the phone's back button (and the browser's) steps back inside the app instead of leaving it.
// An entry's address holds the page; its state holds the place in nav.stack and the phone view.
function recordHistory({ replace = false } = {}) {
  const h = nav.path === ':graph' ? '#graph' : nav.path ? hrefFor(nav.path, nav.target?.anchor) : location.hash || '#';
  const st = { idx: nav.idx, pane: $('#app').dataset.pane || null }, cur = history.state;
  if (replace || !cur || (location.hash === h && cur.pane === st.pane)) history.replaceState(st, '', h);
  else history.pushState(st, '', h);
}
window.addEventListener('popstate', e => {
  const st = e.state || {}, h = parseHash();
  if (h && (V.files.has(h.path) || h.path === ':graph')) {
    if (nav.stack[st.idx] === h.path) nav.idx = st.idx; else { nav.stack = [h.path]; nav.idx = 0; } // after a reload the stack starts over
    if (h.path !== nav.path) open(h.path, { anchor: h.anchor }, { push: false });
  }
  if (MOBILE.matches && st.pane) setPane(st.pane, { record: false });
  updateChrome();
});

function updateChrome() {
  $('#nav-back').disabled = nav.idx <= 0;
  $('#nav-fwd').disabled = nav.idx >= nav.stack.length - 1;
  const p = nav.path;
  $('#crumbs').innerHTML = p === ':graph' ? '<b>Graph</b>' : p ? esc(folderOf(p).split('/').filter(Boolean).join(' / ')) + (folderOf(p) ? ' / ' : '') + `<b>${esc(baseName(p))}</b>` : '';
  $$('#view-mode button').forEach(b => b.classList.toggle('active', b.dataset.mode === nav.mode));
  $('#view-mode').hidden = p === ':graph' || !p?.endsWith('.md');
  $('#btn-graph').classList.toggle('active', p === ':graph');
  $$('#tree .tree-label.active').forEach(e => e.classList.remove('active'));
  const node = $(`#tree .tree-label[data-path="${CSS.escape(p || '')}"]`);
  if (node) {
    node.classList.add('active');
    for (let f = node.parentElement.closest('.tree-folder'); f; f = f.parentElement.closest('.tree-folder')) f.classList.remove('collapsed');
    node.scrollIntoView({ block: 'nearest' });
  }
  renderLinksPanel();
  document.title = p && p !== ':graph' ? `${baseName(p)} · Silicon Bridge` : 'Silicon Bridge';
}

function renderPage({ keepScroll = false } = {}) {
  const viewer = $('#viewer');
  const scroll = viewer.scrollTop;
  const f = V.files.get(nav.path);
  viewer.innerHTML = '';
  if (!f) return;
  const src = '/vault/' + f.path.split('/').map(encodeURIComponent).join('/');
  if (!f.path.endsWith('.md')) {
    if (/\.pdf$/i.test(f.path)) viewer.innerHTML = `<iframe src="${src}" style="width:100%;height:100%;border:0"></iframe>`;
    else if (/\.(png|jpe?g|gif|svg|webp)$/i.test(f.path)) viewer.innerHTML = `<div class="page"><img src="${src}" style="max-width:100%"></div>`;
    else viewer.innerHTML = `<div class="empty"><a href="${src}" target="_blank">Open ${esc(f.name)}</a></div>`;
    return;
  }
  if (nav.mode === 'edit') return renderEditor(f);
  if (nav.mode === 'source') {
    const pre = document.createElement('div');
    pre.className = 'source';
    pre.innerHTML = f.content.split('\n').map((l, i) => `<div class="src-line blk" data-l1="${i + 1}" data-l2="${i + 1}"><span class="ln">${i + 1}</span><span>${esc(l) || ' '}</span></div>`).join('');
    viewer.appendChild(pre);
  } else {
    const page = document.createElement('div');
    page.className = 'page';
    if (f.type === 'brainstorm') page.appendChild(brainstormBar(f));
    page.insertAdjacentHTML('beforeend', `<h1 class="page-title">${esc(f.name)}</h1>`);
    page.appendChild(renderProps(f));
    const md = document.createElement('div');
    md.className = 'markdown';
    renderMarkdown(md, f.body, { lineOffset: f.fmLines, sourcePath: f.path });
    // Drop a leading H1 that repeats the page title.
    const first = md.querySelector('.blk > h1');
    if (first && first.parentElement === md.firstElementChild && first.textContent.trim().toLowerCase() === f.name.toLowerCase()) md.firstElementChild.remove();
    page.appendChild(md);
    viewer.appendChild(page);
  }
  if (keepScroll) viewer.scrollTop = scroll;
  else if (!applyTarget(f, nav.target)) viewer.scrollTop = 0;
}

function renderProps(f) {
  const box = document.createElement('div');
  box.className = 'props blk';
  box.dataset.l1 = 1; box.dataset.l2 = Math.max(1, f.fmLines);
  const entries = Object.entries(f.fm).filter(([k]) => k !== 'type' || true);
  if (!entries.length && !f.fmError) { box.hidden = true; return box; }
  const val = (k, v) => {
    if (v == null || v === '') return '<span style="color:var(--faint)">—</span>';
    if (Array.isArray(v)) return v.length ? v.map(x => val(k, x)).join(' ') : '<span style="color:var(--faint)">—</span>';
    if (typeof v === 'object') return esc(JSON.stringify(v));
    const s = String(v);
    if (['status', 'type', 'relation', 'region', 'role', 'kind'].includes(k)) return `<span class="pill s-${esc(s)}">${esc(s)}</span>`;
    return renderInline(s, f.path);
  };
  box.innerHTML = `<table>${entries.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${val(k, v)}</td></tr>`).join('')}</table>` + (f.fmError ? `<div class="dv-error">Frontmatter error: ${esc(f.fmError)}</div>` : '');
  return box;
}

function renderEditor(f) {
  const viewer = $('#viewer');
  viewer.innerHTML = `<div class="editor"><div class="editor-bar"><span>Editing <b>${esc(f.path)}</b></span><span class="spacer"></span><span id="ed-status"></span><button id="ed-cancel">Cancel</button><button id="ed-save" class="active">Save (Ctrl+S)</button></div><textarea spellcheck="true"></textarea></div>`;
  const ta = $('textarea', viewer);
  ta.value = f.content;
  ta.dataset.orig = f.content;
  ta.focus();
  $('#ed-cancel').onclick = () => setMode('preview');
  $('#ed-save').onclick = saveEditor;
}

async function saveEditor() {
  const ta = $('#viewer .editor textarea');
  if (!ta) return;
  const r = await fetch('/api/file?path=' + encodeURIComponent(nav.path), { method: 'PUT', body: ta.value });
  if (!r.ok) { toast('Save failed: ' + (await r.json()).error); return; }
  ta.dataset.orig = ta.value;
  $('#ed-status').textContent = 'Saved (not committed: ask Claude to commit, or use git)';
  await loadIndex(); renderTree();
}

function setMode(mode) {
  if (nav.mode === 'edit' && mode !== 'edit') {
    const ta = $('#viewer .editor textarea');
    if (ta && ta.value !== ta.dataset.orig && !confirm('Discard unsaved changes?')) return;
  }
  nav.mode = mode; nav.target = null;
  renderPage(); updateChrome();
}

// Scroll to and flash the targeted part of the page. Returns true if something was targeted.
function applyTarget(f, target) {
  if (!target) return false;
  const viewer = $('#viewer');
  let range = null;
  const a = target.anchor || '';
  const lm = /^L(\d+)(?:-L?(\d+))?$/.exec(a);
  if (lm) range = [+lm[1], +(lm[2] || lm[1])];
  else if (a.startsWith('^')) {
    const i = f.content.split('\n').findIndex(l => l.trimEnd().endsWith(a));
    if (i >= 0) range = [i + 1, i + 1];
  } else if (a) {
    const lines = f.content.split('\n');
    const i = lines.findIndex(l => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, '').trim().toLowerCase() === a.toLowerCase().trim());
    if (i >= 0) {
      const level = lines[i].match(/^#+/)[0].length;
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^#{1,${level}}\\s`).test(lines[j])) j++;
      range = [i + 1, j];
    }
  }
  if (!range && target.lines) range = target.lines;
  if (!range && target.text) {
    const first = target.text.split('\n').find(l => l.trim().length > 3)?.trim();
    const lines = f.content.split('\n');
    const i = first ? lines.findIndex(l => l.includes(first)) : -1;
    if (i >= 0) range = [i + 1, i + target.text.trim().split('\n').length];
  }
  if (!range) return false;
  const [l1, l2] = range;
  const hits = $$('.blk', viewer).filter(b => +b.dataset.l1 <= l2 && +b.dataset.l2 >= l1);
  // Prefer the most specific elements: drop blocks that contain another hit.
  const leaves = hits.filter(b => !hits.some(o => o !== b && b.contains(o)));
  if (!leaves.length) return false;
  leaves[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
  leaves.forEach(b => b.classList.add('flash'));
  setTimeout(() => leaves.forEach(b => b.classList.remove('flash')), 2600);
  return true;
}

document.addEventListener('click', e => {
  const a = e.target.closest('a.internal');
  if (!a || !a.dataset.path) return;
  if (e.ctrlKey || e.metaKey) return; // let the browser open a new tab
  e.preventDefault();
  open(a.dataset.path, { anchor: a.dataset.anchor || '' });
});

window.addEventListener('hashchange', () => {
  const c = chatInHash();
  if (c) { history.replaceState(history.state, '', nav.path && nav.path !== ':graph' ? hrefFor(nav.path) : '#'); openChatLink(c); return; }
  const h = parseHash();
  if (h && (h.path !== nav.path || h.anchor)) open(h.path, { anchor: h.anchor });
});

const goBack = () => history.back(), goFwd = () => history.forward(); // the popstate handler above does the rest

// ============================================================ sidebar: tree, search, switcher

const TYPE_COLORS = ['person', 'organization', 'task', 'milestone', 'meeting', 'funding', 'home'];
const typeColor = t => `var(--t-${TYPE_COLORS.includes(t) ? t : 'other'})`;
const collapsed = new Set(store.get('collapsed', []));

function renderTree() {
  const filter = $('#tree-filter').value.trim().toLowerCase();
  const root = { dirs: new Map(), files: [] };
  for (const f of V.files.values()) {
    if (filter && !f.path.toLowerCase().includes(filter)) continue;
    let node = root;
    const parts = f.path.split('/');
    parts.slice(0, -1).forEach((d, i) => {
      if (!node.dirs.has(d)) node.dirs.set(d, { dirs: new Map(), files: [], path: parts.slice(0, i + 1).join('/') });
      node = node.dirs.get(d);
    });
    node.files.push(f);
  }
  const html = node => {
    let s = '';
    for (const [name, d] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      const c = !filter && collapsed.has(d.path) ? ' collapsed' : '';
      s += `<div class="tree-folder${c}" data-dir="${esc(d.path)}"><div class="tree-label"><span class="caret">▶</span>${esc(name)}</div><div class="tree-children">${html(d)}</div></div>`;
    }
    for (const f of node.files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })))
      s += `<div class="tree-label" data-path="${esc(f.path)}" title="${esc(f.path)}"><span class="dot" style="background:${typeColor(f.type)}"></span>${esc(f.name)}</div>`;
    return s;
  };
  $('#tree').innerHTML = html(root);
  updateChrome();
}

$('#tree').addEventListener('click', e => {
  const l = e.target.closest('.tree-label');
  if (!l) return;
  if (l.dataset.path) return open(l.dataset.path);
  const folder = l.parentElement;
  folder.classList.toggle('collapsed');
  const d = folder.dataset.dir;
  folder.classList.contains('collapsed') ? collapsed.add(d) : collapsed.delete(d);
  store.set('collapsed', [...collapsed]);
});
$('#tree-filter').addEventListener('input', renderTree);

function runSearch() {
  const q = $('#search-input').value.trim();
  const out = $('#search-results');
  if (q.length < 2) { out.innerHTML = ''; return; }
  const ql = q.toLowerCase();
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig');
  const hits = [];
  for (const p of V.pages) {
    const lines = p.content.split('\n');
    const m = [];
    lines.forEach((l, i) => { if (l.toLowerCase().includes(ql)) m.push(i + 1); });
    const nameHit = p.name.toLowerCase().includes(ql);
    if (m.length || nameHit) hits.push({ p, m, score: (nameHit ? 100 : 0) + m.length });
  }
  hits.sort((a, b) => b.score - a.score);
  out.innerHTML = hits.slice(0, 80).map(({ p, m }) => `<div class="search-hit" data-path="${esc(p.path)}" data-line="${m[0] || ''}"><div class="sh-title"><span class="dot" style="display:inline-block;background:${typeColor(p.type)}"></span> ${esc(p.name)}</div>${m.slice(0, 3).map(n => `<div class="sh-line" data-line="${n}">${esc(p.content.split('\n')[n - 1].trim()).replace(re, x => `<mark>${x}</mark>`)}</div>`).join('')}</div>`).join('') || '<div class="empty">No matches</div>';
}
$('#search-input').addEventListener('input', runSearch);
$('#search-results').addEventListener('click', e => {
  const h = e.target.closest('.search-hit'); if (!h) return;
  const line = e.target.closest('[data-line]')?.dataset.line;
  open(h.dataset.path, line ? { anchor: `L${line}` } : {});
});

$$('[data-ltab]').forEach(b => b.onclick = () => showLeftTab(b.dataset.ltab));
function showLeftTab(t) {
  $$('[data-ltab]').forEach(x => x.classList.toggle('active', x.dataset.ltab === t));
  $$('.ltab').forEach(x => x.hidden = x.id !== 'ltab-' + t);
  if (t === 'search') $('#search-input').focus();
  store.set('ltab', t);
}

function fuzzy(q, s) {
  q = q.toLowerCase(); s = s.toLowerCase();
  if (!q) return 1;
  const i = s.indexOf(q);
  if (i >= 0) return 1000 - i - s.length * .1;
  let j = 0, score = 0;
  for (const c of s) { if (c === q[j]) { j++; score++; } if (j === q.length) return score; }
  return 0;
}
let swSel = 0, swItems = [];
function openSwitcher() { $('#switcher').hidden = false; $('#switcher-input').value = ''; renderSwitcher(); $('#switcher-input').focus(); }
function renderSwitcher() {
  const q = $('#switcher-input').value.trim();
  swItems = [...V.files.values()].map(f => ({ f, s: Math.max(fuzzy(q, f.name), fuzzy(q, f.path) * .5) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 40);
  swSel = 0;
  drawSwitcher();
}
function drawSwitcher() {
  $('#switcher-list').innerHTML = swItems.map(({ f }, i) => `<div class="sw-item${i === swSel ? ' sel' : ''}" data-i="${i}"><span class="dot" style="background:${typeColor(f.type)}"></span>${esc(f.name)}<span class="sw-path">${esc(f.folder)}</span></div>`).join('');
  $('#switcher-list .sel')?.scrollIntoView({ block: 'nearest' });
}
$('#switcher-input').addEventListener('input', renderSwitcher);
$('#switcher-input').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { swSel = Math.min(swSel + 1, swItems.length - 1); drawSwitcher(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { swSel = Math.max(swSel - 1, 0); drawSwitcher(); e.preventDefault(); }
  else if (e.key === 'Enter') { const it = swItems[swSel]; if (it) { $('#switcher').hidden = true; open(it.f.path); } }
  else if (e.key === 'Escape') $('#switcher').hidden = true;
});
$('#switcher').addEventListener('click', e => {
  const it = e.target.closest('.sw-item');
  if (it) { $('#switcher').hidden = true; open(swItems[+it.dataset.i].f.path); }
  else if (e.target.id === 'switcher') $('#switcher').hidden = true;
});

// ============================================================ links panel + graphs

function renderLinksPanel() {
  const panel = $('#links-panel');
  const p = V.files.get(nav.path);
  if (!p || !p.out) { panel.innerHTML = '<div class="empty">Open a page to see its links</div>'; localGraph?.setData([], []); return; }
  const item = path => { const f = V.files.get(path); return `<div class="link-item" data-path="${esc(path)}"><span class="dot" style="background:${typeColor(f.type)}"></span>${esc(f.name)}</div>`; };
  const back = [...(V.backlinks.get(p.path) || [])].sort();
  const ctx = src => {
    const f = V.files.get(src);
    const line = f.body.split('\n').find(l => [...l.matchAll(/\[\[([^\]]+?)\]\]/g)].some(m => resolveLink(m[1], src)?.path === p.path));
    return line ? `<div class="link-ctx">${renderInline(line.replace(/^\s*[-*]\s*/, '').slice(0, 220), src)}</div>` : '';
  };
  const unresolved = [...new Set(p.links.filter(l => !resolveLink(l.target, p.path)).map(l => splitTarget(l.target).t))];
  panel.innerHTML = `<h4>Backlinks (${back.length})</h4>${back.map(b => item(b) + ctx(b)).join('') || '<div class="link-ctx">None</div>'}
    <h4>Outgoing (${p.out.size})</h4>${[...p.out].sort().map(item).join('') || '<div class="link-ctx">None</div>'}
    ${unresolved.length ? `<h4>Not created yet</h4>${unresolved.map(u => `<div class="link-ctx">${esc(u)}</div>`).join('')}` : ''}
    ${p.tags.length ? `<h4>Tags</h4><div>${p.tags.map(t => `<span class="tag">#${esc(t)}</span>`).join(' ')}</div>` : ''}
    <h4>Open elsewhere</h4><div class="link-ctx" style="padding-left:6px"><a href="http://obsidian.localhost/${encodeURIComponent(V.vault)}/${p.path.replace(/\.md$/, '').split('/').map(encodeURIComponent).join('/')}" target="_blank">Obsidian</a></div>`;
  if (localGraph && !$('#rtab-links').hidden) drawLocalGraph();
}
$('#links-panel').addEventListener('click', e => { const i = e.target.closest('.link-item'); if (i) open(i.dataset.path); });

class Graph {
  constructor(canvas, { onOpen }) {
    this.c = canvas; this.ctx = canvas.getContext('2d'); this.onOpen = onOpen;
    this.nodes = []; this.edges = []; this.view = { x: 0, y: 0, k: 1 }; this.hover = null; this.alpha = 0; this.autoFit = true;
    new ResizeObserver(() => this.resize()).observe(canvas);
    addEventListener('themechange', () => this.draw());
    let drag = null, pan = null, moved = false;
    const pt = e => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left - this.view.x) / this.view.k, y: (e.clientY - r.top - this.view.y) / this.view.k, sx: e.clientX, sy: e.clientY }; };
    canvas.addEventListener('mousedown', e => { const p = pt(e); moved = false; const n = this.nodeAt(p); if (n) { drag = n; n.fixed = true; } else { pan = { ...p, vx: this.view.x, vy: this.view.y }; this.autoFit = false; } });
    window.addEventListener('mousemove', e => {
      if (!this.c.isConnected) return;
      const p = pt(e);
      if (drag) { drag.x = p.x; drag.y = p.y; moved = true; this.kick(.3); }
      else if (pan) { this.view.x = pan.vx + (e.clientX - pan.sx); this.view.y = pan.vy + (e.clientY - pan.sy); moved = true; this.draw(); }
      else if (e.target === canvas) { const h = this.nodeAt(p); if (h !== this.hover) { this.hover = h; canvas.style.cursor = h ? 'pointer' : 'grab'; this.draw(); } }
    });
    window.addEventListener('mouseup', () => { if (drag && !moved) this.onOpen(drag.id); if (drag) drag.fixed = false; drag = null; pan = null; });
    canvas.addEventListener('wheel', e => {
      e.preventDefault(); this.autoFit = false;
      const r = canvas.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      const k = Math.min(6, Math.max(.15, this.view.k * Math.exp(-e.deltaY * .0015)));
      this.view.x = mx - (mx - this.view.x) * k / this.view.k; this.view.y = my - (my - this.view.y) * k / this.view.k; this.view.k = k;
      this.draw();
    }, { passive: false });
  }
  resize() {
    const r = this.c.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    if (!r.width) return;
    const first = !this.w;
    this.w = r.width; this.h = r.height;
    this.c.width = r.width * dpr; this.c.height = r.height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (first) { this.view.x = this.w / 2; this.view.y = this.h / 2; }
    this.draw();
  }
  setData(nodes, edges, focus) {
    const old = new Map(this.nodes.map(n => [n.id, n]));
    this.nodes = nodes.map(n => Object.assign(old.get(n.id) || { x: (Math.random() - .5) * 300, y: (Math.random() - .5) * 300, vx: 0, vy: 0 }, n));
    const idx = new Map(this.nodes.map(n => [n.id, n]));
    this.edges = edges.map(([a, b]) => [idx.get(a), idx.get(b)]).filter(([a, b]) => a && b);
    for (const n of this.nodes) n.deg = 0;
    for (const [a, b] of this.edges) { a.deg++; b.deg++; }
    this.focus = focus;
    if (focus && idx.get(focus) && !old.has(focus)) { const f = idx.get(focus); f.x = 0; f.y = 0; }
    this.kick(1);
  }
  kick(a) { this.alpha = Math.max(this.alpha, a); if (!this.raf) this.raf = requestAnimationFrame(() => this.tick()); }
  tick() {
    this.raf = null;
    const N = this.nodes, a = this.alpha;
    for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
      const p = N[i], q = N[j]; let dx = q.x - p.x, dy = q.y - p.y; let d2 = dx * dx + dy * dy || 1;
      if (d2 > 250000) continue;
      const f = 900 / d2 * a; dx *= f; dy *= f; p.vx -= dx; p.vy -= dy; q.vx += dx; q.vy += dy;
    }
    for (const [p, q] of this.edges) {
      const dx = q.x - p.x, dy = q.y - p.y, d = Math.sqrt(dx * dx + dy * dy) || 1, f = (d - 70) / d * .04 * a;
      p.vx += dx * f; p.vy += dy * f; q.vx -= dx * f; q.vy -= dy * f;
    }
    for (const n of N) {
      n.vx -= n.x * .012 * a; n.vy -= n.y * .012 * a;
      if (n.id === this.focus) { n.vx -= n.x * .05; n.vy -= n.y * .05; }
      if (!n.fixed) { n.x += n.vx; n.y += n.vy; }
      n.vx *= .6; n.vy *= .6;
    }
    this.alpha *= .975;
    if (this.autoFit) this.fit();
    this.draw();
    if (this.alpha > .01) this.raf = requestAnimationFrame(() => this.tick());
  }
  fit() {
    if (!this.nodes.length || !this.w) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
    const pad = 50, k = Math.min(2, (this.w - 2 * pad) / Math.max(1, x1 - x0), (this.h - 2 * pad) / Math.max(1, y1 - y0));
    this.view = { k, x: this.w / 2 - (x0 + x1) / 2 * k, y: this.h / 2 - (y0 + y1) / 2 * k };
  }
  radius(n) { return 3.5 + Math.sqrt(n.deg) * 1.6; }
  nodeAt(p) { let best = null, bd = Infinity; for (const n of this.nodes) { const d = Math.hypot(n.x - p.x, n.y - p.y); if (d < this.radius(n) + 4 / this.view.k && d < bd) { best = n; bd = d; } } return best; }
  draw() {
    const { ctx, w, h, view } = this; if (!w) return;
    const css = getComputedStyle(document.documentElement), col = v => css.getPropertyValue(v).trim();
    ctx.clearRect(0, 0, w, h);
    ctx.save(); ctx.translate(view.x, view.y); ctx.scale(view.k, view.k);
    const hl = this.hover || this.nodes.find(n => n.id === this.focus);
    const nb = new Set(); if (hl) { nb.add(hl); for (const [a, b] of this.edges) { if (a === hl) nb.add(b); if (b === hl) nb.add(a); } }
    ctx.lineWidth = 1 / view.k;
    for (const [a, b] of this.edges) {
      const on = hl && (a === hl || b === hl);
      ctx.strokeStyle = on ? col('--accent') : col('--border'); ctx.globalAlpha = hl && !on ? .35 : .9;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    for (const n of this.nodes) {
      ctx.globalAlpha = hl && !nb.has(n) ? .3 : 1;
      ctx.fillStyle = col(`--t-${TYPE_COLORS.includes(n.type) ? n.type : 'other'}`);
      ctx.beginPath(); ctx.arc(n.x, n.y, this.radius(n), 0, 7); ctx.fill();
      if (n.id === this.focus) { ctx.strokeStyle = col('--text'); ctx.lineWidth = 2 / view.k; ctx.stroke(); ctx.lineWidth = 1 / view.k; }
    }
    ctx.font = `${11 / view.k}px ${col('--font')}`; ctx.textAlign = 'center';
    for (const n of this.nodes) {
      const show = view.k > 1.1 || nb.has(n) || n.deg > 4 || this.nodes.length < 30;
      if (!show) continue;
      ctx.globalAlpha = hl && !nb.has(n) ? .3 : 1;
      ctx.fillStyle = col('--text');
      ctx.fillText(n.label, n.x, n.y + this.radius(n) + 12 / view.k);
    }
    ctx.restore();
  }
}

function graphData(filterPaths) {
  const nodes = V.pages.filter(p => !filterPaths || filterPaths.has(p.path)).map(p => ({ id: p.path, label: p.name, type: p.type }));
  const ids = new Set(nodes.map(n => n.id));
  const edges = [];
  for (const p of V.pages) for (const t of p.out || []) if (ids.has(p.path) && ids.has(t)) edges.push([p.path, t]);
  return { nodes, edges };
}

let globalGraph = null;
function renderGlobalGraph() {
  const viewer = $('#viewer');
  viewer.innerHTML = `<canvas id="graph-canvas"></canvas><div class="graph-legend">${TYPE_COLORS.concat('other').map(t => `<span><span class="dot" style="background:var(--t-${t})"></span>${t}</span>`).join('')}</div>`;
  globalGraph = new Graph($('#graph-canvas'), { onOpen: p => open(p) });
  const { nodes, edges } = graphData();
  globalGraph.setData(nodes, edges);
}

let localGraph = null;
function drawLocalGraph() {
  if (!localGraph) localGraph = new Graph($('#local-graph'), { onOpen: p => open(p) });
  const p = V.files.get(nav.path);
  if (!p?.out) return localGraph.setData([], []);
  const set = new Set([p.path, ...p.out, ...(V.backlinks.get(p.path) || [])]);
  const { nodes, edges } = graphData(set);
  localGraph.autoFit = true;
  localGraph.setData(nodes, edges, p.path);
}

// ============================================================ chat

// gen changes whenever another chat is shown, so a reply still streaming for the previous one stops drawing.
const chat = { sessionId: store.get('session', null), runId: null, busy: false, pending: [], gen: 0, sessions: [], knownOwn: new Set(store.get('ownSessions', [])) };
// The logged-in user ({ auth, user, name, users, lastSession, activeRun }); auth is false when the app runs locally.
let ME = { auth: false };
const TAB = Math.random().toString(36).slice(2); // tells this tab's own messages apart in the activity feed
const currentChat = () => chat.sessions.find(s => s.id === chat.sessionId);
const firstNameOf = id => (ME.users?.[id] || id || '').split(' ')[0];
const othersThan = members => Object.keys(ME.users || {}).filter(u => !(members || [ME.user]).includes(u));
const chatLabel = s => s.title || s.firstPrompt?.replace(/^\w+: /, '') || 'New chat';
const fmtWhen = t => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// Brainstorm pages name their chat in their frontmatter (chat: <session id>); a chat can have several.
const bsOpen = p => !['promoted', 'dropped'].includes(String(fieldOf(p, 'status')));
const draftsOf = id => id ? V.pages.filter(p => p.type === 'brainstorm' && fieldOf(p, 'chat') === id && bsOpen(p)).sort((a, b) => b.mtime - a.mtime) : [];

// Chats in groups, like Slack's sidebar: shared chats, your own, and the others'.
function chatGroups() {
  const all = chat.sessions;
  const shared = all.filter(s => s.members);
  const yours = all.filter(s => !s.members && (!ME.auth || s.owner === ME.user));
  const others = new Map();
  if (ME.auth) for (const s of all.filter(s => !s.members && s.owner !== ME.user)) {
    const who = s.owner ? ME.users[s.owner] || s.owner : 'Other sessions';
    others.set(who, [...(others.get(who) || []), s]);
  }
  return { shared, yours, others };
}

async function loadSessions() {
  try { chat.sessions = await (await fetch('/api/sessions')).json(); } catch { chat.sessions = []; }
  for (const s of chat.sessions) if (s.owner === ME.user) chat.knownOwn.add(s.id);
  const sel = $('#session-select');
  const opt = (s, dated) => `<option value="${s.id}">${s.unread ? '● ' : ''}${esc((dated ? fmtWhen(s.mtime) + ' · ' : '') + chatLabel(s)).slice(0, 90)}</option>`;
  const group = (label, list, dated) => list.length ? `<optgroup label="${esc(label)}">${list.map(s => opt(s, dated)).join('')}</optgroup>` : '';
  const g = chatGroups();
  sel.innerHTML = `<option value="">+ New chat</option>` + group('Shared', g.shared) +
    group(ME.auth ? 'Yours' : 'Sessions', g.yours, true) + [...g.others].map(([who, list]) => group(who, list, true)).join('');
  if (chat.sessionId && !chat.sessions.some(s => s.id === chat.sessionId)) sel.insertAdjacentHTML('beforeend', `<option value="${chat.sessionId}">Current session</option>`);
  sel.value = chat.sessionId || '';
  updateChatMeta();
  renderChats();
  const news = chat.sessions.filter(s => s.unread && s.id !== chat.sessionId).length, unread = news > 0;
  document.title = (unread ? '● ' : '') + 'Silicon Bridge';
  (news ? navigator.setAppBadge?.(news) : navigator.clearAppBadge?.())?.catch(() => {}); // the dot on the installed app's icon
  $('#mnav [data-pane=chats]').classList.toggle('badge', unread);
  renderCurrent();
  $('[data-ltab=chats]').classList.toggle('badge', unread);
}
let sessionsTimer = null;
const reloadSessionsSoon = () => { clearTimeout(sessionsTimer); sessionsTimer = setTimeout(loadSessions, 300); };

// The Chats tab in the left sidebar. Each chat lists the drafts it is working on under its name.
function renderChats() {
  const g = chatGroups();
  const draft = p => `<div class="chat-item chat-draft" data-note="${esc(p.path)}" title="Draft: ${esc(p.name)}"><span class="chat-icon">✎</span><span class="chat-name">${esc(p.name)}</span></div>`;
  const item = s => {
    const who = s.members ? s.members.map(firstNameOf).join(', ') : '';
    return `<div class="chat-item${s.id === chat.sessionId ? ' active' : ''}${s.unread ? ' unread' : ''}" data-id="${s.id}" title="${esc(chatLabel(s))}">
      <span class="chat-icon">${s.members ? '#' : '·'}</span><span class="chat-name">${esc(chatLabel(s))}</span>${s.running ? '<span class="chat-running" title="Claude is answering">…</span>' : ''}
      <span class="chat-sub">${esc([who, fmtWhen(s.mtime)].filter(Boolean).join(' · '))}</span></div>` + draftsOf(s.id).map(draft).join('');
  };
  // Drafts whose chat is not in the list (written by hand, or the chat was lost) get one on first click.
  const loose = V.pages.filter(p => p.type === 'brainstorm' && bsOpen(p) && !chat.sessions.some(s => s.id === fieldOf(p, 'chat')));
  const sec = (label, kind, body, extra = '') => `<div class="chat-sec"><div class="chat-sec-head"><span>${label}</span>${kind ? `<button data-new="${kind}" title="New ${kind === 'shared' ? 'shared chat' : 'chat'}">+</button>` : ''}</div>${body || `<div class="chat-empty">${extra}</div>`}</div>`;
  const yoursShown = chat.showAll ? g.yours : g.yours.slice(0, 12);
  $('#chats').innerHTML =
    (ME.auth ? sec('Shared', 'shared', g.shared.map(item).join(''), 'Chats with Claude that several people take part in.') : '') +
    sec(ME.auth ? 'Your chats' : 'Chats', 'chat', yoursShown.map(item).join('') + (g.yours.length > yoursShown.length ? `<div class="chat-more">Show all ${g.yours.length}</div>` : ''), 'No chats yet.') +
    (loose.length ? sec('Drafts without a chat', '', loose.map(draft).join('')) : '') +
    [...g.others].map(([who, list]) => `<details class="chat-others"><summary>${who === 'Other sessions' ? 'Older sessions' : esc(who) + "'s chats"}</summary>${list.slice(0, 30).map(item).join('')}</details>`).join('');
}
$('#chats').addEventListener('click', e => {
  if (e.target.closest('.chat-more')) { chat.showAll = true; return renderChats(); }
  const nb = e.target.closest('[data-new]');
  if (nb) return openNewChat(nb.dataset.new);
  const it = e.target.closest('.chat-item');
  if (!it) return;
  if (it.dataset.note) return openBrainstorm(it.dataset.note);
  openChat(it.dataset.id);
});

// Shows a chat in the right panel (the chat pane on a phone), and its latest draft unless one of them is open.
async function openChat(id) {
  $('#app').classList.remove('no-right');
  if (MOBILE.matches) setPane('chat'); else showRightTab('chat');
  if (id !== chat.sessionId) await selectSession(id);
  const drafts = draftsOf(id);
  if (drafts.length && !drafts.some(p => p.path === nav.path)) { autoOpening = MOBILE.matches; open(drafts[0].path); autoOpening = false; }
}

// A brainstorm page's chat, starting one (and linking it in the page's frontmatter) if it has none yet.
async function openBrainstorm(notePath) {
  const p = V.files.get(notePath);
  let id = p && fieldOf(p, 'chat');
  if (id && !chat.sessions.some(s => s.id === id)) await loadSessions(); // maybe created moments ago
  if (!id || !chat.sessions.some(s => s.id === id)) {
    const r = await (await fetch('/api/channels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: notePath }) })).json();
    if (r.error) return toast(r.error, 5000);
    id = r.id;
    await loadIndex(); renderTree(); await loadSessions();
  }
  if (nav.path !== notePath) open(notePath);
  await openChat(id);
}

function updateChatMeta() {
  const m = $('#chat-meta'), s = currentChat();
  const parts = [];
  if (s?.members) parts.push('Shared: ' + s.members.map(firstNameOf).join(', '));
  const drafts = draftsOf(chat.sessionId);
  if (drafts.length) parts.push((drafts.length > 1 ? 'Drafts: ' : 'Draft: ') + drafts.map(p => p.name).join(', '));
  if (!ME.auth) parts.push(chat.sessionId ? `claude --resume ${chat.sessionId}` : 'New Claude Code session in the vault (starts on first message)');
  m.textContent = parts.join(' · ') || (chat.sessionId ? (ME.auth ? 'Private chat' : '') : 'New chat (starts on your first message)');
  m.title = !ME.auth && chat.sessionId ? 'Click to copy the command that continues this session in a terminal' : '';
  $('#btn-terminal').disabled = !chat.sessionId;
  $('#btn-terminal').hidden = ME.auth; // on a server there is no terminal on the user's screen to open
  const invite = ME.auth && chat.sessionId ? othersThan(s?.members || [s?.owner || ME.user]) : [];
  $('#btn-share').hidden = !invite.length || (s && s.owner && s.owner !== ME.user && !s.members?.includes(ME.user));
  $('#btn-share').title = invite.length ? `Invite ${invite.map(u => ME.users[u]).join(', ')} to this chat` : '';
}
$('#chat-meta').onclick = () => { if (!ME.auth && chat.sessionId) { navigator.clipboard?.writeText(V.platform === 'win32' ? `cd "${V.root}"; claude --resume ${chat.sessionId}` : `cd '${V.root}' && claude --resume ${chat.sessionId}`); toast('Copied resume command'); } };

$('#btn-share').onclick = async () => {
  const s = currentChat(), invite = othersThan(s?.members || [s?.owner || ME.user]);
  if (!chat.sessionId || !invite.length) return;
  if (!confirm(`Invite ${invite.map(u => ME.users[u]).join(', ')} to this chat? They will see the whole conversation and can write in it. Messages start with each person's name, so Claude knows who said what.`)) return;
  const r = await (await fetch(`/api/channels/${chat.sessionId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ members: invite }) })).json();
  if (r.error) return toast(r.error, 5000);
  addMsg('system', `You invited ${invite.map(firstNameOf).join(', ')}.`);
  loadSessions();
};

function markSeen() {
  const id = chat.sessionId;
  if (!(ME.auth && id && document.visibilityState === 'visible')) return;
  fetch(`/api/channels/${id}/seen`, { method: 'POST' }).then(reloadSessionsSoon, () => {});
  // Reading a chat here takes its notification off this device's screen.
  navigator.serviceWorker?.getRegistration().then(r => r?.getNotifications?.({ tag: id })).then(ns => ns?.forEach(n => n.close())).catch(() => {});
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && currentChat()?.unread) markSeen(); });

async function selectSession(id) {
  chat.gen++; chat.busy = false; chat.runId = null; chat.pending = []; chat.followed = new Set();
  $('#btn-stop').hidden = true;
  chat.sessionId = id || null;
  store.set('session', chat.sessionId);
  $('#session-select').value = chat.sessionId || '';
  updateChatMeta();
  renderChats();
  renderCurrent();
  const log = $('#chat-log');
  log.innerHTML = '';
  if (!id) { log.innerHTML = '<div class="msg system">New chat. Claude Code runs in the vault with its CLAUDE.md, so it can answer questions and edit pages. New ideas start as a draft in Brainstorm/ and join the knowledge base when you ask. Use New for a shared chat.</div>'; return; }
  const gen = chat.gen;
  try {
    const hist = await (await fetch('/api/sessions/' + id)).json().catch(() => []);
    if (gen !== chat.gen) return;
    if (!Array.isArray(hist)) throw new Error(hist.error);
    const s = currentChat();
    // While a reply is running, it is replayed from its start, so drop what it already wrote to the history.
    let shown = hist;
    if (s?.run) { const last = hist.map(h => h.role).lastIndexOf('user'); if (last >= 0) shown = hist.slice(0, last + 1); }
    let turn = null;
    for (const h of shown) {
      if (h.role === 'user') { addUserMsg(h.text); turn = null; }
      else {
        if (!turn) turn = newTurn();
        if (h.role === 'assistant') { const el = turn.text(); el.dataset.md = h.text; renderChatMd(el); }
        else turn.tool({ name: h.name, input: h.input }).classList.add('ok');
      }
    }
    if (!hist.length) log.innerHTML = `<div class="msg system">No messages yet. Talk an idea through with Claude; it answers here or drafts a page in Brainstorm/.${s?.members ? ' Shared with ' + esc(s.members.map(firstNameOf).join(', ')) + '.' : ''}</div>`;
    for (const q of s?.queued || []) addUserMsg(q).forEach(b => b.classList.add('queued'));
    scrollChat(true);
    if (s?.run) followRun({ runId: s.run.runId, next: 0 });
    markSeen();
  } catch (e) { addMsg('error', 'Could not load session: ' + e.message); }
}

function addMsg(cls, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + cls;
  d.textContent = text;
  $('#chat-log').appendChild(d);
  scrollChat();
  return d;
}

// A user turn as one bubble per person: "Dan: …\n\nOhad: …" (several messages sent while Claude was
// answering arrive as one turn). Your own messages are on the right, the others' on the left with a name.
function addUserMsg(text) {
  const names = Object.keys(ME.users || {}).map(firstNameOf).filter(Boolean).map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = names.length ? text.split(new RegExp(`\\n\\n(?=(?:${names.join('|')}): )`)) : [text];
  return parts.map(part => {
    const m = names.length && new RegExp(`^(${names.join('|')}): ([\\s\\S]*)$`).exec(part);
    const who = m && Object.keys(ME.users).find(u => firstNameOf(u) === m[1]);
    const mine = !m || who === ME.user;
    const d = addMsg(mine ? 'user' : 'user other', m ? m[2] : part);
    if (m && ME.auth && chat.sessions.find(s => s.id === chat.sessionId)?.members) d.insertAdjacentHTML('afterbegin', `<div class="who">${esc(m[1])}</div>`);
    return d;
  });
}

// The chat stays at its newest text unless the reader has scrolled up; force = go there regardless.
let chatStick = true;
const scrollChat = force => { const l = $('#chat-log'); if (force) chatStick = true; if (chatStick) l.scrollTop = l.scrollHeight; };
$('#chat-log').addEventListener('scroll', e => { const l = e.target; if (l.clientHeight) chatStick = l.scrollHeight - l.scrollTop - l.clientHeight < 60; });
new ResizeObserver(() => scrollChat()).observe($('#chat-log')); // the input box grew, or the panel was resized or shown

// The input box grows with its text (up to the max-height in the stylesheet, then it scrolls).
function growInput() {
  const t = $('#chat-input');
  t.style.height = 'auto';
  if (t.value) t.style.height = t.scrollHeight + t.offsetHeight - t.clientHeight + 'px';
}
function setInput(text) { const t = $('#chat-input'); t.value = text; growInput(); }

// One assistant turn: a sequence of text blocks and tool chips. The chips (and the time and cost line
// after a reply) stay in the page but the stylesheet hides them: the chat shows only what was said.
function newTurn() {
  const log = $('#chat-log');
  const turn = {
    text() { const d = document.createElement('div'); d.className = 'msg assistant'; d.dataset.md = ''; log.appendChild(d); return d; },
    tool(t) { const d = document.createElement('div'); d.className = 'tool running'; log.appendChild(d); setToolLabel(d, t); return d; },
  };
  return turn;
}

function renderChatMd(el) {
  el.innerHTML = marked.parse(el.dataset.md || '');
  decorate(el, nav.path || '');
  scrollChat();
}

const relPath = p => stripRoot(p);
function setToolLabel(d, t) {
  const i = t.input || {};
  const fileLink = (p, extra = '') => { const r = relPath(p); const f = r && V.files.get(r); return f ? `<a class="internal" data-path="${esc(f.path)}" data-anchor="${esc(extra)}" href="${hrefFor(f.path, extra)}">${esc(f.path)}</a>` : esc(r || ''); };
  const lines = i.offset ? `L${i.offset}-L${i.offset + (i.limit || 50) - 1}` : '';
  const label = {
    Read: () => `Read ${fileLink(i.file_path, lines)}`,
    Edit: () => `Edit ${fileLink(i.file_path)}`, MultiEdit: () => `Edit ${fileLink(i.file_path)}`,
    Write: () => `Write ${fileLink(i.file_path)}`,
    Grep: () => `Grep “${esc(i.pattern || '')}”${i.path ? ' in ' + esc(relPath(i.path)) : ''}`,
    Glob: () => `Glob ${esc(i.pattern || '')}`,
    Bash: () => `$ ${esc((i.command || '').split('\n')[0].slice(0, 160))}`,
    WebSearch: () => `Web search “${esc(i.query || '')}”`, WebFetch: () => `Fetch ${esc(i.url || '')}`,
    Task: () => `Agent: ${esc(i.description || '')}`, Agent: () => `Agent: ${esc(i.description || '')}`,
    TodoWrite: () => 'Update todo list',
  }[t.name];
  d.innerHTML = label ? label() : esc(t.name);
  d.title = JSON.stringify(i, null, 1).slice(0, 800);
}

let autoOpening = false;
function autoOpen(path, target) {
  if (!$('#opt-autoopen').checked || !V.files.has(path)) return;
  if (nav.mode === 'edit') return; // never clobber the user's own editing
  autoOpening = true;
  try { open(path, target); } finally { autoOpening = false; }
}

// Sends a message. Claude answers right away, or, if it is still answering in this chat (someone else
// asked), after that reply; the message is then shown as waiting until its turn starts.
async function sendChat(text) {
  if (!text.trim()) return;
  // Resuming a private session that is not ours and was active recently may collide with an open terminal: fork it.
  let fork = false;
  const s = currentChat();
  if (s && !s.members && !chat.knownOwn.has(s.id) && Date.now() - s.mtime < 15 * 60e3 && !chat.busy)
    fork = !confirm(`This session was active in the last 15 minutes${s.owner && s.owner !== ME.user ? `, by ${ME.users[s.owner] || s.owner}` : ', maybe in a terminal'}. OK to continue it here anyway, or Cancel to fork it into a new session?`);
  if (!chat.sessionId) $('#chat-log').innerHTML = '';
  const bubbles = addUserMsg(ME.auth && ME.name ? `${firstNameOf(ME.user)}: ${text}` : text);
  scrollChat(true);
  const ctx = $('#opt-context').checked && nav.path && nav.path !== ':graph' ? nav.path.replace(/\.md$/, '') : null;
  const gen = chat.gen;
  try {
    const resp = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text, sessionId: chat.sessionId, mode: $('#opt-mode').value, model: $('#opt-model').value || undefined, context: ctx, fork, tab: TAB }) });
    if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || resp.statusText);
    const r = await resp.json();
    if (gen !== chat.gen) return;
    if (!chat.sessionId) { chat.sessionId = r.sessionId; store.set('session', chat.sessionId); chat.knownOwn.add(r.sessionId); store.set('ownSessions', [...chat.knownOwn].slice(-200)); }
    if (r.queued) { bubbles.forEach(b => b.classList.add('queued')); return; }
    followRun({ runId: r.runId, next: 0 });
  } catch (e) { addMsg('error', e.message); }
}

// Streams a reply into the chat: one this tab asked for, someone else's in a shared chat, or one still
// running when the chat was opened. Replies that start meanwhile wait in chat.pending.
async function followRun(run) {
  if (chat.busy) { if (run.runId !== chat.runId && !chat.pending.some(p => p.runId === run.runId)) chat.pending.push(run); return; }
  if (chat.followed?.has(run.runId)) return;
  (chat.followed ||= new Set()).add(run.runId);
  const gen = chat.gen;
  chat.busy = true; chat.runId = run.runId;
  $('#btn-stop').hidden = false;
  $$('#chat-log .msg.queued').forEach(b => b.classList.remove('queued')); // their turn has come
  const thinking = addMsg('thinking', 'Claude is working');
  thinking.className = 'thinking';
  const turn = newTurn();
  const blocks = new Map();     // stream index -> { el, kind, opened }
  const tools = new Map();      // tool_use id -> { el, name, input }
  let curText = null;

  // Open the first page a text block refers to, once that link has fully streamed in.
  // Code-span mentions only count once the block is complete and has no explicit link.
  const maybeOpenRef = (blk, final) => {
    if (blk.opened) return;
    const a = blk.el.querySelector('a.internal[data-path]:not([data-weak])') || (final && blk.el.querySelector('a.internal[data-path]'));
    if (a) { blk.opened = true; autoOpen(a.dataset.path, { anchor: a.dataset.anchor || '' }); }
  };
  let renderPending = null;
  const scheduleRender = blk => {
    if (renderPending) return;
    renderPending = requestAnimationFrame(() => { renderPending = null; renderChatMd(blk.el); maybeOpenRef(blk); });
  };

  const handle = ev => {
    if (ev.parent_tool_use_id) return; // subagent internals
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init' && ev.session_id) {
          if (chat.sessionId !== ev.session_id) { chat.sessionId = ev.session_id; store.set('session', chat.sessionId); }
          updateChatMeta();
        } else if (ev.subtype === 'permission_denied') {
          // A blocked tool call is a progress note like the others, so it is not shown; Claude says in its
          // reply what it could not do. Only in Read only mode, where every edit is blocked, one offer per reply.
          if ($('#opt-mode').value === 'read' && !handle.offered) {
            handle.offered = true;
            const w = addMsg('warn', 'Claude wanted to change something, and this chat is in Read only mode. ');
            const b = document.createElement('button'); b.textContent = 'Allow edits and retry';
            b.onclick = () => { $('#opt-mode').value = 'edit'; sendChat('Permission granted, please retry what was blocked.'); };
            w.appendChild(b);
          }
        }
        break;
      case 'stream_event': {
        const e = ev.event;
        if (e.type === 'content_block_start') {
          const cb = e.content_block;
          if (cb.type === 'text') { curText = { el: turn.text(), kind: 'text' }; blocks.set(e.index, curText); }
          else if (cb.type === 'tool_use') { const el = turn.tool({ name: cb.name }); tools.set(cb.id, { el, name: cb.name }); blocks.set(e.index, { kind: 'tool', id: cb.id }); }
          thinking.remove(); $('#chat-log').appendChild(thinking);
        } else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
          const blk = blocks.get(e.index);
          if (blk?.el) { blk.el.dataset.md += e.delta.text; scheduleRender(blk); }
        } else if (e.type === 'content_block_stop') {
          const blk = blocks.get(e.index);
          if (blk?.el) { renderChatMd(blk.el); maybeOpenRef(blk, true); }
        } else if (e.type === 'message_start') blocks.clear();
        break;
      }
      case 'assistant':
        for (const b of ev.message.content || []) if (b.type === 'tool_use') {
          let t = tools.get(b.id);
          if (!t) { t = { el: turn.tool(b), name: b.name }; tools.set(b.id, t); }
          t.input = b.input; setToolLabel(t.el, b);
        }
        break;
      case 'user':
        for (const b of ev.message?.content || []) if (b.type === 'tool_result') {
          const t = tools.get(b.tool_use_id); if (!t) continue;
          t.el.classList.remove('running'); t.el.classList.add(b.is_error ? 'err' : 'ok');
          if (!b.is_error && ['Edit', 'MultiEdit', 'Write'].includes(t.name)) {
            const p = relPath(t.input?.file_path);
            const snippet = t.name === 'Edit' ? t.input.new_string : t.name === 'MultiEdit' ? t.input.edits?.[0]?.new_string : null;
            loadIndex().then(() => { renderTree(); autoOpen(p, snippet ? { text: snippet } : {}); });
          }
        }
        break;
      case 'result': {
        const r = document.createElement('div'); r.className = 'result-meta';
        r.textContent = [ev.is_error ? 'error' : '', ev.duration_ms ? (ev.duration_ms / 1000).toFixed(1) + 's' : '', ev.total_cost_usd ? '$' + ev.total_cost_usd.toFixed(3) : ''].filter(Boolean).join(' · ');
        $('#chat-log').appendChild(r);
        if (ev.is_error && ev.result) addMsg('error', ev.result + (/api key|authentication|credit|billing/i.test(ev.result) ? '\n\nCheck ANTHROPIC_API_KEY in app/.env (or remove it to use this machine\'s Claude login), then restart the app.' : ''));
        break;
      }
      case 'error': addMsg('error', ev.message); break;
      case 'warning': addMsg('warn', ev.message); break;
    }
    scrollChat();
  };

  // Long-poll the run's events; a dropped connection is retried, since the run goes on on the server.
  let since = run.next || 0, failures = 0;
  for (;;) {
    if (gen !== chat.gen) return; // another chat is shown now
    try {
      const r = await fetch(`/api/chat/poll?runId=${run.runId}&since=${since}`);
      const j = await r.json();
      if (gen !== chat.gen) return;
      if (!r.ok) { addMsg('error', j.error || r.statusText); break; }
      failures = 0;
      for (const ev of j.events) { try { handle(ev); } catch (e) { console.warn(e, ev); } }
      since = j.next;
      if (j.done) break;
    } catch (e) {
      if (++failures > 20) { addMsg('error', 'Lost the connection to the app: ' + e.message); break; }
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  thinking.remove();
  chat.busy = false; chat.runId = null;
  $('#btn-stop').hidden = true;
  markSeen();
  loadSessions();
  const next = chat.pending.shift();
  if (next) followRun(next);
}

// Live activity from the server: other people's messages and replies in the open chat are shown as they
// happen; news in other chats marks them unread (and pops a note for messages from someone else).
async function listenForActivity() {
  let seq = null;
  for (;;) {
    try {
      const j = await (await fetch('/api/activity' + (seq === null ? '' : '?since=' + seq))).json();
      seq = j.seq;
      if (!j.events.length) continue;
      for (const ev of j.events) {
        const here = ev.sessionId === chat.sessionId;
        if (here && ev.kind === 'message' && ev.tab !== TAB) {
          if (chat.sessionId && $('#chat-log .msg.system') && !$('#chat-log .msg.user')) $('#chat-log').innerHTML = '';
          const b = addUserMsg(ev.text);
          if (chat.busy) b.forEach(x => x.classList.add('queued'));
        } else if (here && ev.kind === 'run') followRun({ runId: ev.runId, next: 0 });
        else if (!here && ev.kind === 'message' && ev.user !== ME.user) {
          const s = chat.sessions.find(x => x.id === ev.sessionId);
          if (s && (s.members?.includes(ME.user) || s.owner === ME.user)) toast(`${firstNameOf(ev.user)} in ${chatLabel(s)}: ${ev.text.replace(/^\w+: /, '').slice(0, 80)}`, 5000);
        } else if (ev.kind === 'channel' && ev.invited?.includes(ME.user)) toast(`${firstNameOf(ev.user)} invited you to a chat. It is in Chats, under Shared.`, 6000);
      }
      if (j.events.some(e => e.sessionId === chat.sessionId && e.kind !== 'run')) markSeen();
      reloadSessionsSoon();
    } catch { await new Promise(r => setTimeout(r, 3000)); }
  }
}

// ============================================================ phone app: install and notifications

// With logins, the app can be installed on a phone (manifest.webmanifest), and a device can ask for
// notifications: sw.js then shows what the server pushes (a message in a shared chat, an invitation, a
// reply from Claude), also when the app is closed. An iPhone allows this only for an app that was added
// to the home screen. A notification links to its chat as "#/?chat=<session id>".
const push = { sub: null, install: null, busy: false };
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const STANDALONE = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const postJson = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
const keyBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

const chatInHash = () => /^#\/\?chat=([0-9a-f-]{36})$/.exec(location.hash)?.[1] || null;
async function openChatLink(id) {
  await loadSessions();
  if (chat.sessions.some(s => s.id === id)) await openChat(id);
}

// Registers this browser with the server as one of the user's devices.
async function subscribePush() {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const key = keyBytes(ME.push.key);
  const old = sub?.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
  if (sub && old && (old.length !== key.length || old.some((b, i) => b !== key[i]))) { await sub.unsubscribe(); sub = null; } // the server has a new key
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const r = await postJson('/api/push/subscribe', { subscription: sub.toJSON() });
  if (r.error) throw new Error(r.error);
  push.sub = sub;
}

async function initPush() {
  if (!ME.push) return;
  if ('serviceWorker' in navigator) {
    try {
      await void 0 && navigator.serviceWorker.register('/sw.js');
      navigator.serviceWorker.addEventListener('message', e => { if (e.data?.openChat) openChatLink(e.data.openChat); });
      // A device that was allowed to notify stays registered (also for whoever logs in on it next).
      if (pushSupported() && Notification.permission === 'granted' && !store.get('pushOff', false)) await subscribePush();
    } catch (e) { console.warn('notifications:', e.message || e); }
  }
  renderPushBar();
}

// The note on top of the Chats tab: turn notifications on or off for this device, or how to get them.
function renderPushBar() {
  let html = '';
  if (!ME.push) html = '';
  else if (!pushSupported()) html = IOS && !STANDALONE ? 'To get notifications on this iPhone: tap Share, then <b>Add to Home Screen</b>, and open Silicon Bridge from the home screen.' : '';
  else if (push.sub) html = 'Notifications are on for this device.<br><button data-push="test">Send a test</button><button data-push="off">Turn off</button>';
  else if (Notification.permission === 'denied') html = 'Notifications are blocked for this site in the browser’s settings.';
  else html = 'Get a notification on this device when someone writes in a shared chat or invites you, or when Claude has replied.<br><button data-push="on" class="primary">Turn on notifications</button>';
  if (ME.push && push.install && !STANDALONE) html += `${html ? '' : 'Silicon Bridge can be installed as an app.<br>'}<button data-push="install">Install the app</button>`;
  $('#push-bar').innerHTML = html;
  $('#push-bar').hidden = !html;
}
$('#push-bar').addEventListener('click', async e => {
  const act = e.target.dataset.push;
  if (!act || push.busy) return;
  push.busy = true;
  try {
    if (act === 'on') {
      if (await Notification.requestPermission() === 'granted') { store.set('pushOff', false); await subscribePush(); toast('Notifications are on for this device.', 4000); }
    } else if (act === 'off') {
      store.set('pushOff', true);
      await postJson('/api/push/unsubscribe', { endpoint: push.sub.endpoint });
      await push.sub.unsubscribe();
      push.sub = null;
    } else if (act === 'test') {
      const r = await postJson('/api/push/test');
      toast(r.message || r.error, 6000);
    } else if (act === 'install') {
      push.install.prompt();
      await push.install.userChoice;
      push.install = null;
    }
  } catch (err) { toast('Notifications: ' + err.message, 6000); }
  push.busy = false;
  renderPushBar();
});
// Android and desktop browsers offer the installation through this event; on an iPhone it is Add to Home Screen.
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); push.install = e; renderPushBar(); });
window.addEventListener('appinstalled', () => { push.install = null; renderPushBar(); });

// New chat dialog: a title and whom to share it with.
function openNewChat(kind = 'chat') {
  const d = $('#newchat');
  $('#nc-title').value = '';
  $('#nc-people').innerHTML = ME.auth ? othersThan([ME.user]).map(u => `<label><input type="checkbox" value="${esc(u)}"${kind !== 'chat' ? ' checked' : ''}> Share with ${esc(ME.users[u])}</label>`).join('') : '';
  d.hidden = false;
  $('#nc-title').focus();
}
$('#newchat form').onsubmit = async e => {
  e.preventDefault();
  const title = $('#nc-title').value.trim();
  const members = $$('#nc-people input:checked').map(i => i.value);
  $('#newchat').hidden = true;
  if (!title && !members.length) { await selectSession(''); $('#chat-input').focus(); return; } // a plain new chat, as before
  const r = await (await fetch('/api/channels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, members: members.length ? members : undefined }) })).json();
  if (r.error) return toast(r.error, 5000);
  await loadSessions();
  await openChat(r.id);
  if (!MOBILE.matches) $('#chat-input').focus();
};
$('#nc-cancel').onclick = () => { $('#newchat').hidden = true; };
$('#newchat').onclick = e => { if (e.target.id === 'newchat') $('#newchat').hidden = true; };

// The bar on top of a brainstorm page: its chat, and the step that moves it into the knowledge base.
function brainstormBar(f) {
  const bar = document.createElement('div');
  bar.className = 'bs-bar';
  const st = String(fieldOf(f, 'status') || 'drafting');
  bar.innerHTML = `<span><b>Brainstorm</b> · ${esc(st)}</span><span class="spacer"></span><button data-act="chat">Open its chat</button>${['promoted', 'dropped'].includes(st) ? '' : '<button data-act="promote">Ready: add to the knowledge base</button>'}`;
  bar.onclick = async e => {
    const act = e.target.dataset.act;
    if (!act) return;
    await openBrainstorm(f.path);
    if (act === 'promote') {
      setInput(`This draft is ready. Please add it to the knowledge base following CLAUDE.md: create or update the right pages, link them, and mark the brainstorm page as promoted.`);
      $('#chat-input').focus();
    }
  };
  return bar;
}

$('#chat-form').addEventListener('submit', e => { e.preventDefault(); const t = $('#chat-input').value; $('#chat-input').value = ''; growInput(); sendChat(t); });
$('#chat-input').addEventListener('input', growInput);
$('#chat-input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#chat-form').requestSubmit(); } });
$('#btn-stop').onclick = () => chat.runId && fetch('/api/chat/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: chat.runId }) });
$('#session-select').onchange = e => e.target.value ? openChat(e.target.value) : openNewChat();
$('#btn-new-session').onclick = () => openNewChat();
$('#btn-terminal').onclick = async () => {
  if (!chat.sessionId) return;
  const r = await (await fetch('/api/terminal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: chat.sessionId }) })).json();
  if (r.error) toast(r.error); else { navigator.clipboard?.writeText(r.command); toast('Opening a terminal (command also copied)'); }
};

// ============================================================ chrome, keys, live reload

function toast(msg, ms = 2400) {
  const t = document.createElement('div');
  t.textContent = msg;
  Object.assign(t.style, { position: 'fixed', bottom: MOBILE.matches ? '76px' : '18px', maxWidth: '90vw', left: '50%', transform: 'translateX(-50%)', background: 'var(--bg-3)', border: '1px solid var(--border)', padding: '6px 14px', borderRadius: '6px', zIndex: 20 });
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

$$('[data-rtab]').forEach(b => b.onclick = () => showRightTab(b.dataset.rtab));
function showRightTab(t) {
  $$('[data-rtab]').forEach(x => x.classList.toggle('active', x.dataset.rtab === t));
  $$('.rtab').forEach(x => x.hidden = x.id !== 'rtab-' + t);
  if (t === 'links') requestAnimationFrame(drawLocalGraph);
  if (t === 'chat' && !MOBILE.matches) $('#chat-input').focus(); // on a phone that would pop up the keyboard
}

// Phone layout: one view at a time. The bottom bar has the lists (chats, files, search, links); the open
// chat and the open page are two more views, reached from the Chats and Files lists (their first row, or
// a second tap on the tab) and left with the back button.
const MOBILE = matchMedia('(max-width: 760px)');
const tabOfPane = p => p === 'chat' ? 'chats' : p === 'page' ? 'files' : p;
function setPane(p, { record = true } = {}) {
  if (!['chats', 'files', 'search', 'links', 'chat', 'page'].includes(p)) p = 'chats'; // e.g. a view saved by an older version
  const app = $('#app'), was = app.dataset.pane;
  app.dataset.pane = p;
  $$('#mnav button').forEach(b => b.classList.toggle('active', b.dataset.pane === tabOfPane(p)));
  if (p === 'page') $('#mnav [data-pane=files]').classList.remove('badge');
  if (['chats', 'files', 'search'].includes(p)) showLeftTab(p);
  if (p === 'chat' || p === 'links') showRightTab(p);
  store.set('pane', p);
  renderCurrent();
  if (record && MOBILE.matches && was && was !== p) recordHistory();
}
$$('#mnav button').forEach(b => b.onclick = () => {
  const p = b.dataset.pane, cur = $('#app').dataset.pane;
  setPane(p === cur && p === 'chats' ? 'chat' : p === cur && p === 'files' ? 'page' : p);
});

// The first row of the Chats and Files lists on a phone: the chat and the page that are open now.
function renderCurrent() {
  const s = currentChat();
  $('#cur-chat').innerHTML = `<span class="cur-what">Open chat</span><span class="cur-name">${esc(s ? chatLabel(s) : 'New chat')}</span><span>›</span>`;
  $('#cur-page').hidden = !nav.path;
  $('#cur-page').innerHTML = `<span class="cur-what">Open page</span><span class="cur-name">${esc(nav.path === ':graph' ? 'Graph' : (nav.path || '').split('/').pop().replace(/\.md$/, ''))}</span><span>›</span>`;
}
$('#cur-chat').onclick = () => setPane('chat');
$('#cur-page').onclick = () => setPane('page');
$$('#view-mode button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
$('#nav-back').onclick = goBack; $('#nav-fwd').onclick = goFwd;
$('#btn-graph').onclick = () => nav.path === ':graph' ? goBack() : open(':graph');
$('#btn-switcher').onclick = openSwitcher;
$('#btn-right').onclick = () => { $('#app').classList.toggle('no-right'); store.set('noRight', $('#app').classList.contains('no-right')); };
if (store.get('noRight', false)) $('#app').classList.add('no-right');

for (const r of $$('.resizer')) r.addEventListener('mousedown', e => {
  e.preventDefault();
  const side = r.dataset.for, app = $('#app');
  const move = ev => {
    const w = side === 'left' ? ev.clientX : ev.clientX - $('#right').getBoundingClientRect().left; // the chat panel starts after the sidebar
    app.style.setProperty(`--${side}-w`, Math.max(160, Math.min(900, w)) + 'px');
  };
  const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); store.set(side + 'W', getComputedStyle(app).getPropertyValue(`--${side}-w`)); };
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
});
for (const side of ['left', 'right']) { const w = store.get(side + 'W'); if (w) $('#app').style.setProperty(`--${side}-w`, w); }

document.addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && (e.key === 'k' || e.key === 'o' || e.key === 'p')) { e.preventDefault(); openSwitcher(); }
  else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); showLeftTab('search'); }
  else if (mod && e.key === 'g') { e.preventDefault(); $('#btn-graph').click(); }
  else if (mod && e.key === 'j') { e.preventDefault(); $('#btn-right').click(); }
  else if (mod && e.key === 'l') { e.preventDefault(); $('#app').classList.remove('no-right'); showRightTab('chat'); }
  else if (mod && e.key === 'e') { e.preventDefault(); setMode(nav.mode === 'edit' ? 'preview' : 'edit'); }
  else if (mod && e.key === 's' && nav.mode === 'edit') { e.preventDefault(); saveEditor(); }
  else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); }
  else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goFwd(); }
  else if (e.key === 'Escape' && !$('#switcher').hidden) $('#switcher').hidden = true;
  else if (e.key === 'Escape' && !$('#upload').hidden) $('#upload').hidden = true;
});

// Long polling: the server answers as soon as files change, or empty after ~25s.
async function listenForChanges() {
  let seq = null;
  for (;;) {
    try {
      const j = await (await fetch('/api/changes' + (seq === null ? '' : '?since=' + seq))).json();
      const first = seq === null;
      seq = j.seq;
      if (first || !(j.all || j.paths.length)) continue;
      await loadIndex();
      renderTree(); renderChats(); updateChatMeta();
      if (nav.path && (j.all || j.paths.includes(nav.path)) && nav.mode !== 'edit') renderPage({ keepScroll: true });
      if (nav.path === ':graph') renderGlobalGraph();
    } catch { await new Promise(r => setTimeout(r, 3000)); }
  }
}

$('#btn-sync').onclick = async () => {
  const b = $('#btn-sync');
  b.disabled = true; b.textContent = 'Syncing…';
  try {
    const r = await (await fetch('/api/sync', { method: 'POST' })).json();
    toast(r.message || r.error, 6000);
  } catch (e) { toast('Sync failed: ' + e.message, 6000); }
  b.disabled = false; b.textContent = 'Sync';
};

// Upload: the button or files dropped on the window open a dialog to pick the folder (Docs by default).
const UPLOAD_MAX = 50e6;
let uploadFiles = [];
const fmtSize = n => n < 1e6 ? Math.ceil(n / 1e3) + ' KB' : (n / 1e6).toFixed(1) + ' MB';
function openUpload(files) {
  uploadFiles = [...files];
  if (!uploadFiles.length) return;
  $('#upload-list').innerHTML = uploadFiles.map(f => `<li class="${f.size > UPLOAD_MAX ? 'too-big' : ''}">${esc(f.name)} <span class="size">${fmtSize(f.size)}${f.size > UPLOAD_MAX ? ', too large (max 50 MB)' : ''}</span></li>`).join('');
  const here = nav.path && nav.path !== ':graph' ? folderOf(nav.path) : '';
  const folders = [...new Set([...V.files.keys()].map(folderOf).filter(Boolean))].sort();
  for (const f of ['Docs', 'Private']) if (!folders.includes(f)) folders.push(f);
  const sel = $('#upload-folder');
  sel.innerHTML = ['Docs', 'Private', ...folders.filter(f => f !== 'Docs' && f !== 'Private')].map(f => `<option>${esc(f)}</option>`).join('');
  sel.value = store.get('uploadFolder', 'Docs');
  if (!sel.value) sel.value = 'Docs';
  $('#upload-go').disabled = uploadFiles.every(f => f.size > UPLOAD_MAX);
  $('#upload').hidden = false;
  $('#upload-go').focus();
}
$('#btn-upload').onclick = () => $('#upload-input').click();
$('#upload-input').onchange = e => { openUpload(e.target.files); e.target.value = ''; };
$('#upload-cancel').onclick = () => { $('#upload').hidden = true; };
$('#upload').onclick = e => { if (e.target.id === 'upload') $('#upload').hidden = true; };
$('#upload form').onsubmit = async e => {
  e.preventDefault();
  const folder = $('#upload-folder').value, go = $('#upload-go');
  store.set('uploadFolder', folder);
  const files = uploadFiles.filter(f => f.size <= UPLOAD_MAX), done = [], errors = [];
  go.disabled = true;
  for (const [i, f] of files.entries()) {
    go.textContent = `Uploading ${i + 1}/${files.length}…`;
    try {
      const r = await (await fetch(`/api/upload?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f })).json();
      if (r.ok) done.push(r); else errors.push(`${f.name}: ${r.error}`);
    } catch (err) { errors.push(`${f.name}: ${err.message}`); }
  }
  go.textContent = 'Upload'; go.disabled = false;
  $('#upload').hidden = true;
  if (done.length) {
    await loadIndex(); renderTree();
    open(done[0].path);
    // A suggested next step for Claude, left in the chat box for the person to edit or send.
    const inp = $('#chat-input');
    if (!inp.value.trim()) setInput(`I uploaded ${done.map(d => '`' + d.path + '`').join(', ')}. Read ${done.length > 1 ? 'them' : 'it'}, write a short summary page next to ${done.length > 1 ? 'each' : 'it'}, and link ${done.length > 1 ? 'them' : 'it'} from the relevant pages.`);
  }
  const msg = done.map(d => d.message).join(' ') + (done.length ? ' A suggested message for Claude is in the chat box.' : '');
  toast([msg, ...errors].filter(Boolean).join(' '), 7000);
};
let dragDepth = 0;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', e => { if (hasFiles(e)) { dragDepth++; document.body.classList.add('dropping'); } });
window.addEventListener('dragleave', e => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dropping'); } });
window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dropping');
  openUpload(e.dataTransfer.files);
});

// A request answered with 401 means the login expired (or the user was removed).
const _fetch = window.fetch;
window.fetch = async (...a) => { const r = await _fetch(...a); if (r.status === 401) location.href = '/login'; return r; };

// ginlab reader mode: browse and read only (no chat, editing, upload or sync).
const EMBED = new URLSearchParams(location.search).has('embed');
async function initReader() {
  $('#app').classList.add('reader');
  if (EMBED) $('#app').classList.add('embed');
  await loadIndex();
  renderTree();
  showLeftTab(store.get('ltab', 'files') === 'chats' ? 'files' : store.get('ltab', 'files'));
  showRightTab('links');
  const h = parseHash();
  const start = h?.path && (V.files.has(h.path) || h.path === ':graph') ? h : { path: V.files.has(store.get('last')) ? store.get('last') : 'Dashboard.md' };
  setPane(EMBED || (MOBILE.matches && h?.path) ? 'page' : MOBILE.matches ? 'files' : 'page');
  autoOpening = true; open(start.path, { anchor: start.anchor }); autoOpening = false;
  listenForChanges();
}

(async function init() {
  try { ME = await (await fetch('/api/me')).json(); } catch {}
  if (ME.fullAccess === false) $('#opt-mode option[value=full]').remove();
  if (ME.reader) return initReader();
  if (ME.auth) {
    const m = $('#me');
    m.hidden = false; m.textContent = (ME.name || ME.user).split(' ')[0];
    m.title = 'Logged in. Click to log out.';
    m.onclick = async () => {
      if (!confirm('Log out?')) return;
      // This device stops getting the user's notifications until someone logs in on it again.
      if (push.sub) await postJson('/api/push/unsubscribe', { endpoint: push.sub.endpoint }).catch(() => {});
      await fetch('/api/logout', { method: 'POST' });
      location.href = '/login';
    };
    // Each person continues their own last session, whichever browser they use.
    chat.sessionId = ME.lastSession;
  }
  const linkedChat = chatInHash(); // from a notification; read before the hash becomes the open page's
  await loadIndex();
  renderTree();
  showLeftTab(store.get('ltab', 'chats'));
  const h = parseHash();
  const start = h?.path && (V.files.has(h.path) || h.path === ':graph') ? h : { path: V.files.has(store.get('last')) ? store.get('last') : 'Home.md' };
  setPane(MOBILE.matches ? store.get('pane', 'chats') : 'chat');
  autoOpening = true; open(start.path, { anchor: start.anchor }); autoOpening = false;
  await loadSessions();
  await selectSession(chat.sessionId && chat.sessions.some(s => s.id === chat.sessionId) ? chat.sessionId : '');
  if (linkedChat) await openChatLink(linkedChat);
  listenForChanges();
  listenForActivity();
  initPush();
})();
