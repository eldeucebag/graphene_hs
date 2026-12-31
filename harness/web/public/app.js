/* Graphene webchat + explorers. No framework, no build. Views are thin
   clients over the receipted API: chat turns are ledgered lanes, projects
   and sessions are graph nodes, explorers read CAS. */
'use strict';
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n = 12) => (s && s.length > n ? s.slice(0, n) + '…' : (s ?? '–'));
const fmtBytes = (n) => n == null ? '–' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';

async function get(path) {
  const r = await fetch(path, { cache: 'no-store' });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
  return r.json();
}
async function send(method, path, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

/* ── state ── */
const S = { projects: [], project: null, session: null, messages: [], poll: null, skillSel: null, provs: [] };

/* ── layout & motion: desktop = wide side panels · phone = stacked + bottom sheets ── */
const MQ_COMPACT = matchMedia('(max-width: 47.99em)');
let layoutCheckT = null;
function applyLayout() {
  const want = MQ_COMPACT.matches ? 'compact' : 'wide';
  document.body.dataset.layout = want;
  // widening the window dismisses any open bottom sheet
  if (want === 'wide') $$('.sheeting').forEach((el) => el.classList.remove('sheeting', 'open'));
  // self-converging: engines can settle viewport metrics after the triggering
  // event, so re-read shortly after and re-apply if the state drifted
  clearTimeout(layoutCheckT);
  layoutCheckT = setTimeout(() => {
    const now = MQ_COMPACT.matches ? 'compact' : 'wide';
    if (now !== document.body.dataset.layout) applyLayout();
  }, 250);
}
if (MQ_COMPACT.addEventListener) MQ_COMPACT.addEventListener('change', applyLayout);
// resize + a delayed re-read: engines can settle viewport metrics after the event
window.addEventListener('resize', () => { applyLayout(); setTimeout(applyLayout, 150); });
// root-element observer: catches viewport changes some engines report nowhere else
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => applyLayout()).observe(document.documentElement);
// slow heartbeat: last-resort convergence for engines that fire no viewport events
setInterval(applyLayout, 2000);
// staggered card entrances inside bento/side grids
function stagger(scope) {
  (scope || document).querySelectorAll('.bento, .sidegrid').forEach((g) => {
    [...g.children].forEach((c, i) => c.style.setProperty('--i', i));
  });
}
// on phones, detail panels slide up as bottom sheets; on desktop they sit beside
function presentDetail(el) {
  if (!el) return;
  if (MQ_COMPACT.matches) {
    el.classList.add('sheeting');
    // next tick so the sheeted (off-screen) state paints first, then slides in
    setTimeout(() => el.classList.add('open'), 30);
    if (!el.querySelector('.sheet-close')) {
      const b = document.createElement('button');
      b.className = 'sheet-close'; b.textContent = '×'; b.title = 'close';
      b.addEventListener('click', () => el.classList.remove('open'));
      el.prepend(b);
    }
  } else {
    el.classList.remove('sheeting', 'open');
  }
}
// collapsible sections (delegated — works for JS-rendered markup too)
document.addEventListener('click', (e) => {
  const head = e.target.closest('.collapse-head');
  if (head) head.parentElement.classList.toggle('open');
});

/* ── SSE live tail: the server broadcasts ledger deltas; the polling
   intervals below stay only as a fallback while the stream is down ── */
let sseOk = false;
(function sseConnect() {
  try {
    const es = new EventSource('/api/events/stream');
    es.onopen = () => { sseOk = true; };
    es.onerror = () => { sseOk = false; };
    es.onmessage = (ev) => {
      let d; try { d = JSON.parse(ev.data); } catch { return; }
      if (d.hello) return;
      if (typeof d.event_count === 'number') $('#h-events').textContent = d.event_count;
      const kinds = new Set((d.events || []).map((e) => e.kind));
      if (kinds.has('message.appended') && $('#view-chat').classList.contains('active') && S.session) {
        get('/api/web/messages?session=' + encodeURIComponent(S.session))
          .then((j) => { S.messages = j.messages; renderMsgs(); }).catch(() => {});
      }
      if (['node.status', 'spec.issued', 'step.executed', 'acceptance.run', 'task.decomposed', 'claim.sent'].some((k) => kinds.has(k)) && $('#view-tasks').classList.contains('active')) {
        refreshTasks();
        if (S.task) taskOpen(S.task, true);
      }
      if ((kinds.has('proposal.created') || kinds.has('asset.registered')) && $('#view-skills').classList.contains('active')) skillsEnter();
    };
  } catch { /* SSE unavailable: polling fallback keeps the UI live */ }
})();

/* ── ghost splotches (debug view) ── */
function syncGhost(sharp) {
  const ghost = sharp.parentElement.querySelector('.ghost');
  if (ghost) ghost.replaceChildren(sharp.cloneNode(true));
}

/* ── router + drawer ── */
const TITLES = { chat: 'chat', projects: 'projects', 'graph-debug': 'graph · debug', 'graph-nodes': 'graph · nodes', 'graph-context': 'graph · context tree', skills: 'skills · souls', artifacts: 'artifacts', settings: 'settings · api providers', ops: 'operations', tasks: 'tasks · agent mode', compare: 'compare · side-by-side' };
const ENTER = { 'graph-debug': () => debugEnter(), 'graph-nodes': () => nodesEnter(), 'graph-context': () => contextEnter(), skills: () => skillsEnter(), artifacts: () => artifactsEnter(), settings: () => providersEnter(), projects: () => projectsEnter(), chat: () => chatEnter(), ops: () => opsEnter(), tasks: () => tasksEnter(), compare: () => compareEnter() };
function nav(hash) {
  const parts = (hash || '#/chat').replace(/^#\//, '').split('/');
  const view = parts[0] || 'chat';
  if (view === 'chat' && parts[1]) S.session = parts[1]; // deep link: #/chat/<session>
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
  $$('.navitem').forEach((n) => n.classList.toggle('active', n.dataset.nav === view));
  $('#viewtitle').textContent = TITLES[view] ?? view;
  closeDrawer();
  stagger($('#main'));
  if (ENTER[view]) ENTER[view]();
}
function closeDrawer() { $('#drawer').classList.remove('open'); $('#scrim').classList.remove('open'); }
$('#burger').addEventListener('click', () => { $('#drawer').classList.toggle('open'); $('#scrim').classList.toggle('open'); });
$('#scrim').addEventListener('click', closeDrawer);
$$('.navitem').forEach((n) => n.addEventListener('click', () => { location.hash = '#/' + n.dataset.nav; }));
window.addEventListener('hashchange', () => nav((location.hash.replace(/^#\//, '') || 'chat')));
window.addEventListener('DOMContentLoaded', () => {
  applyLayout();
  $$('#drawer .navitem').forEach((n, i) => n.style.setProperty('--i', i));
  nav(location.hash.replace(/^#\//, '') || 'chat');
});

/* ── context menus ── */
function popup(x, y, items) {
  const old = $('.menu'); if (old) old.remove();
  const m = document.createElement('div'); m.className = 'menu';
  for (const it of items) {
    const d = document.createElement('div');
    d.className = 'mi' + (it.danger ? ' danger' : '');
    d.textContent = it.label;
    d.addEventListener('click', () => { m.remove(); it.fn(); });
    m.appendChild(d);
  }
  document.body.appendChild(m);
  // clamp by the menu's measured size, not an assumed width
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + 'px';
  setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
}
function copyText(t) { navigator.clipboard.writeText(t).catch(() => {}); }
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name; a.click(); URL.revokeObjectURL(a.href);
}

/* ══ CHAT ══ */
async function chatEnter() {
  await renderWorkspaces();
  if (S.session) await openSession(S.session);
  else { S.messages = []; renderMsgs(); }
  startPoll();
}
// the drawer's workspaces tree: projects group their sessions; a click opens
// the session in the chat view (and closes the drawer — clean chat surface).
async function renderWorkspaces() {
  let projects = [];
  try { projects = (await get('/api/web/projects')).projects; } catch { /* offline */ }
  S.projects = projects;
  const el = $('#wstree');
  el.innerHTML = projects.length ? '' : '<div class="empty">no projects yet — + new session creates one</div>';
  for (const p of projects) {
    const grp = document.createElement('div'); grp.className = 'wsproj';
    const name = document.createElement('div'); name.className = 'pname'; name.textContent = p.name;
    grp.appendChild(name);
    for (const s of p.session_list ?? []) {
      const it = document.createElement('div');
      it.className = 'wssess' + (s.id === S.session ? ' active' : '');
      it.innerHTML = `<span class="dot"></span><span class="t">${esc(s.title)}</span>`;
      it.addEventListener('click', () => { location.hash = '#/chat/' + s.id; });
      grp.appendChild(it);
    }
    if (!(p.session_list ?? []).length) {
      const none = document.createElement('div'); none.className = 'wssess';
      none.style.opacity = '.45'; none.textContent = '(no sessions)';
      grp.appendChild(none);
    }
    el.appendChild(grp);
  }
}
$('#wsnew').addEventListener('click', newSession);
async function newSession() {
  if (!S.projects.length) {
    const name = prompt('project name for the new session?', 'default');
    if (!name) return;
    const p = await send('POST', '/api/web/projects', { name });
    S.projects.push({ id: p.id, name: p.name });
  }
  S.project = S.project ?? S.projects[0].id;
  const title = prompt('session title?', new Date().toISOString().slice(0, 16).replace('T', ' '));
  if (!title) return;
  const s = await send('POST', '/api/web/projects/' + encodeURIComponent(S.project) + '/sessions', { title });
  S.session = s.id;
  await renderWorkspaces();
  location.hash = '#/chat/' + s.id;
}

async function openSession(id) {
  S.session = id; stopPoll();
  try { S.messages = (await get('/api/web/messages?session=' + encodeURIComponent(id))).messages; }
  catch { S.messages = []; }
  renderMsgs(); startPoll();
}
function renderMsgs() {
  const el = $('#msgs');
  el.innerHTML = S.messages.length ? '' : '<div class="empty">no messages yet — say something below</div>';
  for (const m of S.messages) el.appendChild(msgEl(m));
  el.scrollTop = el.scrollHeight;
}
function msgEl(m) {
  const d = document.createElement('div');
  d.className = 'msg ' + (m.role === 'assistant' ? 'assistant' + (m.error ? ' err' : '') : 'user');
  const who = m.role === 'assistant' ? 'graphene · assistant' : 'you';
  d.innerHTML = `<div class="who">${who} · seq ${m.seq}</div>`;
  d.appendChild(renderContent(m.content, m.role));
  const act = document.createElement('div'); act.className = 'mactions';
  const c = document.createElement('button'); c.className = 'btn mini'; c.textContent = 'copy';
  c.addEventListener('click', () => copyText(m.content)); act.appendChild(c);
  if (m.role === 'assistant') {
    const dl = document.createElement('button'); dl.className = 'btn mini'; dl.textContent = 'download';
    dl.addEventListener('click', () => download(`assistant-${m.seq}.md`, m.content)); act.appendChild(dl);
    const rt = document.createElement('button'); rt.className = 'btn mini'; rt.textContent = 'retry';
    rt.addEventListener('click', () => retryTurn(m)); act.appendChild(rt);
  }
  d.appendChild(act);
  return d;
}
async function retryTurn(assistantMsg) {
  // re-send the user turn that preceded this assistant message (a new,
  // ledgered turn — retries are honest, not edits)
  const idx = S.messages.findIndex((m) => m.id === assistantMsg.id);
  for (let i = idx - 1; i >= 0; i--) {
    if (S.messages[i].role === 'user') { $('#chatin').value = S.messages[i].content; await chatSend(true); return; }
  }
}
async function chatSend(isRetry) {
  const input = $('#chatin');
  const content = input.value.trim();
  if (!content) return;
  if (!S.session) await newSession();
  if (!S.session) return;
  input.value = '';
  const pend = document.createElement('div');
  pend.className = 'msg assistant'; pend.innerHTML = '<div class="who">graphene · assistant</div><div class="spin">thinking…</div>';
  $('#msgs').appendChild(pend); $('#msgs').scrollTop = $('#msgs').scrollHeight;
  try {
    const r = await send('POST', '/api/web/chat', { session: S.session, content });
    const msgs = (await get('/api/web/messages?session=' + encodeURIComponent(S.session))).messages;
    S.messages = msgs; renderMsgs();
  } catch (e) {
    pend.remove();
    const d = document.createElement('div'); d.className = 'err'; d.textContent = 'send failed: ' + e.message;
    $('#msgs').appendChild(d);
  }
}
$('#chatsend').addEventListener('click', () => chatSend());
$('#chatin').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) chatSend(); });
function startPoll() { stopPoll(); S.poll = setInterval(async () => {
  if (sseOk) return; // live tail covers this while the stream is up
  if (!S.session || !$('#view-chat').classList.contains('active')) return;
  try {
    const msgs = (await get('/api/web/messages?session=' + encodeURIComponent(S.session))).messages;
    if (msgs.length !== S.messages.length) { S.messages = msgs; renderMsgs(); }
  } catch { /* poll best-effort */ }
}, 4000); }
function stopPoll() { if (S.poll) { clearInterval(S.poll); S.poll = null; } }

/* ── content rendering: markdown + code + terminal, with per-artifact actions ── */
const KEYWORDS = {
  js: 'const let var function return if else for while class new await async import export from try catch finally throw typeof instanceof default switch case break continue extends this null undefined true false',
  py: 'def class return if elif else for while import from as try except finally raise with lambda None True False and or not in is pass yield global assert async await',
  bash: 'if then else fi for while do done case esac function echo export cd ls cat grep sed awk sudo apt return local set',
  sql: 'select from where group by order insert into values update set delete create table alter drop join left right inner on as and or not null',
  json: 'true false null',
};
function hlCode(text, lang) {
  const kw = new Set((KEYWORDS[lang === 'sh' ? 'bash' : lang] ?? KEYWORDS.js).split(' '));
  let out = '', i = 0;
  const push = (cls, s) => { out += cls ? `<span class="${cls}">${esc(s)}</span>` : esc(s); };
  while (i < text.length) {
    const rest = text.slice(i);
    let m;
    if ((m = rest.match(/^(\/\/[^\n]*|#[^\n]*|--[^\n]*)/))) { push('cm', m[0]); i += m[0].length; continue; }       // comments
    if ((m = rest.match(/^\/\*[\s\S]*?\*\//))) { push('cm', m[0]); i += m[0].length; continue; }
    if ((m = rest.match(/^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/))) { push('str', m[0]); i += m[0].length; continue; } // strings
    if ((m = rest.match(/^\b\d+(?:\.\d+)?\b/))) { push('num', m[0]); i += m[0].length; continue; }
    if ((m = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/))) {
      push(kw.has(m[0]) ? 'kw' : '', m[0]); i += m[0].length; continue;
    }
    push('', text[i]); i += 1;
  }
  return out;
}
function hlTerm(text) {
  return text.split('\n').map((line) => {
    if (/^\s*\$/.test(line)) { // shell prompt line: $-prefix amber, rest highlighted
      const body = line.replace(/^\s*\$\s?/, '');
      return `<span class="pmt">$ </span>` + hlCode(body, 'bash');
    }
    if (/^#/.test(line)) return `<span class="cm">${esc(line)}</span>`;
    if (/^(ok|done|passed|active)\b/i.test(line)) return `<span class="str">${esc(line)}</span>`;
    return esc(line);
  }).join('\n');
}
function codeBlock(lang, text) {
  const term = /^(bash|sh|shell|terminal|console|zsh)$/i.test(lang);
  const wrap = document.createElement('div'); wrap.className = 'codewrap';
  const head = document.createElement('div'); head.className = 'codehead';
  head.innerHTML = `<span>${esc(term ? 'terminal' : lang || 'code')}</span><span class="sp"></span>`;
  for (const [label, fn] of [['copy', () => copyText(text)], ['download', () => download('snippet.' + (term ? 'sh' : (lang || 'txt')), text)]]) {
    const b = document.createElement('button'); b.className = 'btn mini'; b.textContent = label;
    b.addEventListener('click', fn); head.appendChild(b);
  }
  const pre = document.createElement('pre');
  pre.className = term ? 'term' : 'code';
  pre.innerHTML = term ? hlTerm(text) : hlCode(text, (lang || '').toLowerCase());
  wrap.appendChild(head); wrap.appendChild(pre);
  return wrap;
}
function renderContent(text, role) {
  const root = document.createElement('div'); root.className = 'md';
  const FENCE = /```([a-zA-Z0-9+#-]*)\n([\s\S]*?)```/g;
  let last = 0, m;
  const emitMd = (md) => { const d = document.createElement('div'); d.innerHTML = mdToHtml(md); root.appendChild(d); };
  while ((m = FENCE.exec(text))) {
    if (m.index > last) emitMd(text.slice(last, m.index));
    root.appendChild(codeBlock(m[1].trim(), m[2].replace(/\n$/, '')));
    last = m.index + m[0].length;
  }
  if (last < text.length) emitMd(text.slice(last));
  return root;
}
function mdToHtml(md) {
  const lines = esc(md).split('\n');
  let html = '', inUl = false, inCode = false;
  const inline = (s) => s
    .replace(/`([^`]+)`/g, '<code class="inl">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\*([^*]+)\*/g, '<i>$1</i>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  for (const line of lines) {
    if (/^```/.test(line)) { html += inCode ? '' : ''; inCode = !inCode; continue; }
    if (inCode) { html += esc(line) + '\n'; continue; }
    const h = line.match(/^(#{1,4})\s+(.*)/);
    if (h) { html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; continue; }
    if (/^\s*[-*]\s+/.test(line)) { if (!inUl) { html += '<ul>'; inUl = true; } html += `<li>${inline(line.replace(/^\s*[-*]\s+/, ''))}</li>`; continue; }
    if (inUl) { html += '</ul>'; inUl = false; }
    if (/^---+$/.test(line)) { html += '<hr>'; continue; }
    if (/^\s*$/.test(line)) continue;
    html += `<p>${inline(line)}</p>`;
  }
  if (inUl) html += '</ul>';
  return html;
}

/* ══ PROJECTS ══ */
async function projectsEnter() {
  const { projects } = await get('/api/web/projects');
  const tb = $('#t-proj tbody');
  tb.innerHTML = projects.length ? projects.map((p) => `<tr>
    <td class="i">${esc(p.name)}</td><td class="i d">${esc(p.id)}</td>
    <td class="v d num">${p.sessions}</td><td class="v d num">${p.created_seq}</td>
    <td><button class="btn mini" data-menu="${esc(p.id)}" data-x="${esc(p.name)}">…</button></td></tr>`).join('')
    : '<tr><td colspan="5" class="empty">no projects — create one</td></tr>';
  $$('#t-proj [data-menu]').forEach((b) => b.addEventListener('click', (e) => {
    const id = b.dataset.menu, name = b.dataset.x;
    popup(e.clientX, e.clientY, [
      { label: 'open sessions', fn: () => {
        const p = S.projects.find((x) => x.id === id);
        const first = p?.session_list?.[0]?.id;
        location.hash = first ? '#/chat/' + first : '#/chat';
      } },
      { label: 'rename', fn: async () => { const n = prompt('new name?', name); if (!n) return; await send('PATCH', '/api/web/projects/' + id, { name }); projectsEnter(); } },
      { label: 'delete', danger: true, fn: async () => { if (!confirm('delete project "' + name + '"? (soft — the ledger keeps everything)')) return; await send('DELETE', '/api/web/projects/' + id); projectsEnter(); } },
    ]);
  }));
}
$('#projnew').addEventListener('click', async () => {
  const name = prompt('project name?'); if (!name) return;
  await send('POST', '/api/web/projects', { name }); projectsEnter();
});

/* ══ GRAPH DEBUG (the original inspector) ══ */
const ST_HOT = new Set(['running', 'held', 'failed', 'blocked', 'admitted', 'verifying', 'waiting_tool', 'interrupted']);
const ST_COLD = new Set(['queued', 'done', 'released', 'cancelled', 'completed']);
const stCls = (s) => ST_HOT.has(s) ? 'v b' : ST_COLD.has(s) ? 'v d' : 'v';
function rows(tbodySel, data, cols, emptyText) {
  const tb = $(tbodySel);
  tb.innerHTML = (!data || !data.length)
    ? `<tr><td colspan="${cols.length}" class="i empty">${esc(emptyText)}</td></tr>`
    : data.map(cols).join('');
  syncGhost(tb.closest('table'));
}
const eventSummary = (e) => {
  const p = e.payload || {};
  for (const k of ['id', 'goal', 'resource', 'hash', 'receipt_id', 'status', 'why', 'truncated_bytes', 'kind']) {
    if (p[k] !== undefined) return short(String(p[k]), 48);
  }
  return short(JSON.stringify(p), 48);
};
let debugTimer = null;
function debugEnter() {
  debugRefresh();
  if (!debugTimer) debugTimer = setInterval(() => { if ($('#view-graph-debug').classList.contains('active')) debugRefresh(); }, 2500);
}
async function debugRefresh() {
  const [health, graph, events, art, leases, inv, tests] = await Promise.allSettled([
    get('/api/health'), get('/api/graph'), get('/api/events?limit=120'),
    get('/api/artifacts'), get('/api/leases'), get('/api/inventory'), get('/api/tests'),
  ]);
  const live = $('#h-live');
  if (health.status === 'fulfilled') {
    live.className = 'pill ok'; live.textContent = 'live';
    $('#h-events').textContent = health.value.event_count;
    $('#h-seq').textContent = health.value.mirror_seq;
    $('#f-proj').textContent = health.value.project;
  } else { live.className = 'pill err'; live.textContent = 'offline'; }
  if (graph.status === 'fulfilled') {
    const g = graph.value;
    $('#n-count').textContent = Object.entries(g.counts).map(([k, v]) => `${k}:${v}`).join('  ') || 'empty';
    rows('#t-nodes tbody', g.nodes, (n) => `<tr>
      <td class="i">${esc(short(n.id, 20))}</td><td class="i">${esc(n.kind)}</td><td class="${stCls(n.status)}">${esc(n.status)}</td>
      <td class="i d">${esc(short(n.parent, 16))}</td><td class="i d">${esc(short(n.backend_ref, 16))}</td>
      <td class="i d">${esc(short(n.binding_ref, 16))}</td><td class="v d num">${n.snapshot_seq}</td></tr>`, 'no nodes yet — graph is empty');
    $('#edge-count').textContent = g.edges.length + ' edges';
    rows('#t-edges tbody', g.edges, (e) => `<tr>
      <td class="i">${esc(short(e.src, 18))}</td><td class="i">${esc(e.kind)}</td>
      <td class="i">${esc(short(e.dst, 18))}</td><td class="v d num">${e.event_seq}</td></tr>`, 'no edges yet');
  }
  if (events.status === 'fulfilled') {
    const evs = events.value.events.slice().reverse();
    $('#e-note').innerHTML = events.value.total + ' total' + (events.value.torn ? ' · <b>TORN TAIL REPAIRED</b>' : '');
    rows('#t-events tbody', evs, (e) => `<tr>
      <td class="v d num">${e.seq}</td><td class="i">${esc(e.kind)}</td>
      <td class="i d">${esc(short(e.node_id, 14))}</td><td class="v d"><code>${esc(eventSummary(e))}</code></td></tr>`, 'no events yet');
  }
  if (art.status === 'fulfilled') {
    $('#a-count').textContent = art.value.artifacts.length + ' blobs';
    rows('#t-art tbody', art.value.artifacts, (a) => `<tr>
      <td class="i d hash">${esc(short(a.hash, 16))}</td><td class="i">${esc(short(a.schema, 20))}</td>
      <td class="i d">${esc(short(a.producer, 18))}</td><td class="v d num">${fmtBytes(a.bytes)}</td></tr>`, 'no artifacts yet');
  }
  if (leases.status === 'fulfilled') {
    rows('#t-leases tbody', leases.value.leases, (l) => `<tr>
      <td class="i">${esc(short(l.id, 18))}</td><td class="i">${esc(l.resource)}</td><td class="i d">${esc(short(l.holder, 18))}</td>
      <td class="${l.released_seq == null ? 'v b' : 'v d'}">${l.released_seq == null ? 'held' : 'released'}</td></tr>`, 'no leases');
  }
  if (inv.status === 'fulfilled') {
    const r = inv.value;
    $('#inv').innerHTML = [
      ['receipt', `<span class="i">${esc(r.receipt_id)}</span>`],
      ['host', `<span class="i d">${esc(r.host.hostname)} · ${esc(r.host.arch)}</span>`],
      ['disk /', `<span class="v">${fmtBytes(r.host.disk?.bytes_free ?? r.disk?.free_bytes)} free</span>`],
      ['kvm', r.kvm ? '<span class="i">available</span>' : '<span class="i d">absent</span>'],
      ['config_hash', `<span class="hash v d">${esc(r.config_hash || '–')}</span>`],
    ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
    syncGhost($('#inv'));
  }
  if (tests.status === 'fulfilled') {
    const t = tests.value;
    const pass = (t.results || []).filter((r) => r.pass).length;
    $('#test-note').textContent = `${t.run_id || ''} · ${pass}/${(t.results || []).length} passed`;
    rows('#t-tests tbody', t.results, (r) => `<tr>
      <td class="i">${esc(r.id)}</td><td class="i d">${esc(r.name)}</td>
      <td class="${r.pass ? 'v' : 'v b'}">${r.pass ? 'pass' : 'FAIL'}</td>
      <td class="v d num">${r.duration_ms ?? '–'}</td><td class="v d"><code>${esc(short(r.error || '', 60))}</code></td></tr>`, 'no runs recorded');
  }
}

/* ══ GRAPH NODES ══ */
async function nodesEnter() {
  const g = await get('/api/graph');
  const kinds = [...new Set(g.nodes.map((n) => n.kind))];
  // everything derives from the canvas's live width + the root font unit —
  // no magic constants; the layout rescales with the frame and the type.
  const W = Math.max(320, $('#gcanvas').clientWidth);
  const u = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const colW = W / Math.max(1, kinds.length);
  const nw = Math.min(colW * 0.62, 9.5 * u), nh = 2.3 * u, rowH = nh + 3.1 * u;
  const H = 2 * u + Math.max(1, ...g.nodes.map((n) => byIndex(g, kinds, n))) * rowH + 2 * u;
  const byKind = Object.fromEntries(kinds.map((k) => [k, g.nodes.filter((n) => n.kind === k)]));
  const pos = {};
  kinds.forEach((k, ci) => byKind[k].forEach((n, ri) => {
    pos[n.id] = { x: ci * colW + colW / 2 - nw / 2, y: 1.8 * u + ri * rowH };
  }));
  let svg = `<svg id="gsvg" width="100%" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMin meet">`;
  for (const e of g.edges) {
    const a = pos[e.src], b = pos[e.dst];
    if (!a || !b) continue;
    const mx = (a.x + b.x) / 2;
    svg += `<path class="edge" d="M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}"/>`;
  }
  for (const n of g.nodes) {
    const p = pos[n.id];
    svg += `<g class="nd" data-id="${esc(n.id)}" transform="translate(${p.x},${p.y})">
      <rect width="${nw}" height="${nh}" rx="${0.45 * u}"/><text x="${0.5 * u}" y="${1.05 * u}">${esc(short(n.id, Math.floor(nw / (0.62 * u))))}</text>
      <text x="${0.5 * u}" y="${1.85 * u}" fill="${n.kind === 'Root' ? '#ffb300' : '#00a4ba'}">${esc(n.kind)} · ${esc(short(n.status, 9))}</text></g>`;
  }
  svg += '</svg>';
  $('#gcanvas').innerHTML = svg;
  $$('#gcanvas .nd').forEach((el) => el.addEventListener('click', () => nodeDetail(el.dataset.id, el)));
  if (!g.nodes.length) $('#gcanvas').innerHTML = '<div class="empty">graph is empty</div>';
}
function byIndex(g, kinds, n) { return kinds.indexOf(n.kind) >= 0 ? g.nodes.filter((x) => x.kind === n.kind).indexOf(n) + 1 : 1; }
async function nodeDetail(id, el) {
  $$('#gcanvas .nd').forEach((n) => n.classList.remove('sel'));
  el.classList.add('sel');
  const g = await get('/api/graph');
  const n = g.nodes.find((x) => x.id === id);
  const edges = g.edges.filter((e) => e.src === id || e.dst === id);
  const { events } = await get('/api/events?limit=400');
  const evs = events.filter((e) => e.node_id === id).slice(-12).reverse();
  $('#gdetail').innerHTML = `
    <h2 class="vt">${esc(id)}</h2>
    <div>${['kind:' + n.kind, 'status:' + n.status, 'project:' + (n.project ?? '–')].map((x) => `<span class="kchip">${esc(x)}</span>`).join('')}</div>
    <h2 class="vt" style="margin-top:var(--sp-3)">edges (${edges.length})</h2>
    ${edges.map((e) => `<div class="s">${esc(e.kind)}: ${esc(short(e.src, 14))} → ${esc(short(e.dst, 14))}</div>`).join('') || '<div class="empty">none</div>'}
    <h2 class="vt" style="margin-top:var(--sp-3)">recent events (${evs.length})</h2>
    ${evs.map((e) => `<div class="s" style="margin-bottom:var(--sp-2)"><span class="kchip">${e.seq}</span> <b>${esc(e.kind)}</b><br><span style="color:var(--cyan-d)">${esc(JSON.stringify(e.payload ?? {}).slice(0, 220))}</span></div>`).join('') || '<div class="empty">none</div>'}`;
  presentDetail($('#gdetail'));
}

/* ══ SKILLS + SOULS ══ */
async function skillsEnter() {
  const [{ skills }, souls] = await Promise.all([get('/api/skills'), get('/api/souls')]);
  const el = $('#skillsitems');
  el.innerHTML = skills.length ? skills.map((s) => `<div class="sk" data-id="${esc(s.id)}">
    <div class="t">${esc(s.id)}</div><div class="s">seq ${s.seq} · ${esc(short(s.version_hash ?? s.manifest?.version_hash ?? '', 14))}</div></div>`).join('')
    : '<div class="empty">no skills registered yet</div>';
  $$('#skillsitems .sk').forEach((sEl) => sEl.addEventListener('click', () => skillOpen(sEl.dataset.id, sEl)));
  // souls: root + per-tier directives, view-only (they compile into views)
  const sl = $('#soulslist');
  sl.innerHTML = `<div class="sk" data-soul="root"><div class="t">soul://root</div><div class="s">the constitution every tier inherits</div></div>`
    + souls.tiers.map((t) => `<div class="sk" data-soul="${esc(t.tier)}"><div class="t">soul://${esc(t.tier)}</div><div class="s">${esc(short(t.hash, 16))}</div></div>`).join('');
  $$('#soulslist .sk').forEach((sEl) => sEl.addEventListener('click', () => soulOpen(sEl.dataset.soul, souls, sEl)));
  // pending learning proposals: publish/reject curation (evidence-bound gate)
  try {
    const { proposals } = await get('/api/proposals');
    const pending = proposals.filter((p) => p.status === 'proposed' || p.status === 'proposed_unverified');
    const el = $('#proposals');
    el.innerHTML = pending.length ? pending.map((p) => `<div class="art">
      <div class="t">${esc(p.proposal_id)} · ${esc(p.kind)}${p.verified ? '' : ' · unverified'}</div>
      <div class="s">${esc(p.goal || '')} · ${(p.evidence_refs ?? []).length} evidence ref(s)</div>
      <div style="margin-top:var(--sp-1);display:flex;gap:var(--sp-2)">
        <button class="btn mini" data-curate="publish" data-id="${esc(p.proposal_id)}">publish</button>
        <button class="btn mini warn" data-curate="reject" data-id="${esc(p.proposal_id)}">reject</button>
      </div></div>`).join('')
      : '<div class="empty">no pending proposals</div>';
    $$('#proposals [data-curate]').forEach((b) => b.addEventListener('click', async () => {
      try { await send('POST', '/api/proposals/' + encodeURIComponent(b.dataset.id) + '/curate', { decision: b.dataset.curate }); skillsEnter(); }
      catch (e) { alert('curation failed: ' + e.message); }
    }));
  } catch { /* offline */ }
}
function soulOpen(tier, souls, el) {
  $$('#soulslist .sk').forEach((x) => x.classList.remove('active')); el.classList.add('active');
  const text = tier === 'root' ? souls.root.text : souls.tiers.find((t) => t.tier === tier)?.text ?? '';
  $('#skilledit').innerHTML = `
    <h2 class="vt">soul://${esc(tier)} <span class="note">read-only — passed down into views and baked into goldens</span></h2>
    <pre class="code" style="white-space:pre-wrap">${esc(text)}</pre>
    <div style="margin-top:var(--sp-3);display:flex;gap:var(--sp-2)">
      <button class="btn" id="soul-copy">copy</button>
      <button class="btn" id="soul-dl">download</button>
    </div>`;
  $('#soul-copy').addEventListener('click', () => copyText(text));
  $('#soul-dl').addEventListener('click', () => download('SOUL.' + tier + '.md', text));
}
async function skillOpen(id, el) {
  $$('#skillslist .sk').forEach((x) => x.classList.remove('active')); el.classList.add('active');
  S.skillSel = { id, manifest: null, body: '', supersedes: null };
  try {
    const s = await get('/api/skills/' + encodeURIComponent(id));
    S.skillSel.manifest = s.manifest; S.skillSel.body = s.body ?? '';
    S.skillSel.supersedes = s.manifest?.version_hash ?? null;
  } catch (e) { $('#skilledit').innerHTML = `<div class="err">${esc(e.message)}</div>`; return; }
  $('#skilledit').innerHTML = `
    <h2 class="vt">${esc(id)} <span class="note">edit → registers a new version (supersedes ${esc(short(S.skillSel.supersedes ?? '', 12))})</span></h2>
    <div class="collapse open">
      <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">manifest (version_hash is computed at register)</span></div>
      <div class="collapse-inner"><textarea class="txt" id="sk-manifest" style="height:11em">${esc(JSON.stringify(S.skillSel.manifest, null, 2))}</textarea></div>
    </div>
    <div class="collapse open" style="margin-top:var(--sp-3)">
      <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">body</span></div>
      <div class="collapse-inner"><textarea class="txt" id="sk-body" style="height:16em">${esc(S.skillSel.body)}</textarea></div>
    </div>`;
  const acts = document.createElement('div'); acts.style.cssText = 'margin-top:var(--sp-3);display:flex;gap:var(--sp-2)';
  const save = document.createElement('button'); save.className = 'btn primary'; save.textContent = 'save new version';
  save.addEventListener('click', async () => {
    try {
      const manifest = JSON.parse($('#sk-manifest').value);
      const r = await send('PUT', '/api/skills/' + encodeURIComponent(id), { manifest, body: $('#sk-body').value, supersedes: S.skillSel.supersedes });
      alert('registered: ' + (r.result ?? 'ok')); skillsEnter();
    } catch (e) { alert('register failed: ' + e.message); }
  });
  const hist = document.createElement('button'); hist.className = 'btn'; hist.textContent = 'history';
  hist.addEventListener('click', () => skillHistory(id));
  const cp = document.createElement('button'); cp.className = 'btn'; cp.textContent = 'copy body';
  cp.addEventListener('click', () => copyText($('#sk-body').value));
  const dl = document.createElement('button'); dl.className = 'btn'; dl.textContent = 'download';
  dl.addEventListener('click', () => download(id.replace(/^skill:\/\//, '') + '.md', $('#sk-body').value));
  acts.append(save, hist, cp, dl);
  $('#skilledit').appendChild(acts);
  presentDetail($('#skilledit'));
}
async function skillHistory(id) {
  const { history } = await get('/api/skills/' + encodeURIComponent(id) + '/history');
  $('#skilledit').innerHTML = `
    <h2 class="vt">${esc(id)} — versions <span class="note">restore registers the old content as a new version (supersedes current)</span></h2>
    ${history.slice().reverse().map((h) => `<div class="art" style="cursor:default">
      <div class="t">seq ${h.seq} · ${esc(short(h.version_hash, 18))}</div>
      <div class="s">author: ${esc(h.author ?? '–')} · supersedes: ${esc(short(h.supersedes, 12) ?? '–')}</div>
      <div style="margin-top:var(--sp-1)"><button class="btn mini" data-vh="${esc(h.version_hash)}">restore this version</button></div>
    </div>`).join('') || '<div class="empty">no versions</div>'}
    <div style="margin-top:var(--sp-3)"><button class="btn" id="hist-back">← back to editor</button></div>`;
  $('#hist-back').addEventListener('click', () => skillsEnter());
  $$('#skilledit [data-vh]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await send('POST', '/api/skills/' + encodeURIComponent(id) + '/rollback', { version_hash: b.dataset.vh });
      alert('restored as new version: ' + short(r.new_version, 14)); skillsEnter();
    } catch (e) { alert('rollback failed: ' + e.message); }
  }));
}

/* ══ ARTIFACTS ══ */
async function artifactsEnter() {
  const { artifacts } = await get('/api/artifacts');
  const el = $('#artlist');
  el.innerHTML = artifacts.length ? artifacts.slice().reverse().map((a) => `<div class="art" data-h="${esc(a.hash)}">
    <div class="t">${esc(short(a.hash, 18))}</div>
    <div class="s">${esc(short(a.schema ?? a.producer ?? '', 24))} · ${fmtBytes(a.bytes)}</div></div>`).join('')
    : '<div class="empty">no artifacts yet</div>';
  $$('#artlist .art').forEach((aEl) => aEl.addEventListener('click', () => artifactOpen(aEl.dataset.h, aEl)));
}
async function artifactOpen(hash, el) {
  $$('#artlist .art').forEach((x) => x.classList.remove('active')); el.classList.add('active');
  const { text } = await get('/api/cas/' + hash);
  $('#artview').innerHTML = `
    <h2 class="vt">drop ${esc(short(hash, 16))} <span class="note">save → new drop (CAS is immutable)</span></h2>
    <textarea class="txt" id="art-text">${esc(text)}</textarea>
    <div style="margin-top:var(--sp-3);display:flex;gap:var(--sp-2)">
      <button class="btn primary" id="art-save">save as new drop</button>
      <button class="btn" id="art-copy">copy</button>
      <button class="btn" id="art-dl">download</button>
      <span class="s" id="art-hash" style="align-self:center;font-family:var(--mono);font-size:.68rem">${esc(hash)}</span>
    </div>`;
  $('#art-save').addEventListener('click', async () => {
    const r = await send('POST', '/api/cas', { text: $('#art-text').value });
    $('#art-hash').textContent = 'new: ' + r.hash;
  });
  $('#art-copy').addEventListener('click', () => copyText($('#art-text').value));
  $('#art-dl').addEventListener('click', () => download('drop-' + hash.slice(0, 10) + '.txt', $('#art-text').value));
  presentDetail($('#artview'));
}

/* ══ GRAPH CONTEXT — session context tree + run oversight ══ */
async function contextEnter() {
  const sel = $('#ctxsel');
  if (sel.dataset.loaded !== '1') {
    try {
      const { roots } = await get('/api/context-tree');
      sel.innerHTML = '<option value="">— pick a session —</option>' +
        roots.map((r) => `<option value="${esc(r.id)}">${esc(r.title)} · ${esc(r.id)}</option>`).join('');
      sel.dataset.loaded = '1';
    } catch { /* offline */ }
  }
  if (S.ctxRoot) { sel.value = S.ctxRoot; await ctxOpen(S.ctxRoot); }
}
$('#ctxsel').addEventListener('change', () => {
  S.ctxRoot = $('#ctxsel').value || null;
  if (S.ctxRoot) ctxOpen(S.ctxRoot);
  else $('#ctxdetail').innerHTML = '<div class="empty">pick a session…</div>';
});
async function ctxOpen(rootId) {
  const t = await get('/api/context-tree?root=' + encodeURIComponent(rootId));
  S.ctxTree = t;
  const u = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const W = Math.max(320, $('#ctxcanvas').clientWidth);
  const cols = Math.max(1, t.tasks.length);
  const colW = W / cols;
  const nw = Math.min(colW * 0.72, 11 * u), nh = 2.2 * u, rowH = nh + 2.4 * u;
  const pos = { [t.root.id]: { x: W / 2 - nw / 2, y: u, k: 'root', label: t.root.title } };
  const edges = [];
  t.tasks.forEach((task, ci) => {
    const x = ci * colW + colW / 2 - nw / 2;
    const y = 2.4 * u;
    pos[task.id] = { x, y, k: 'task', label: task.id + ' · ' + task.status };
    edges.push([t.root.id, task.id]);
    let ry = y + rowH;
    for (const r of task.runners) { pos[r] = { x, y: ry, k: 'runner', label: 'runner' }; edges.push([task.id, r]); ry += rowH; }
    for (const a of task.assets) { pos['asset:' + a.ref] = { x, y: ry, k: 'asset', label: a.ref.split('@')[0].replace('skill://', '') }; edges.push([task.id, 'asset:' + a.ref]); ry += rowH; }
  });
  const depth = Math.max(...Object.values(pos).map((p) => p.y), 0) + nh + u;
  let svg = `<svg width="100%" height="${depth}" viewBox="0 0 ${W} ${depth}">`;
  for (const [a, b] of edges) {
    const pa = pos[a], pb = pos[b];
    if (!pa || !pb) continue;
    const mx = (pa.x + pb.x) / 2 + nw / 2;
    svg += `<path class="edge" d="M${pa.x + nw / 2},${pa.y + nh} C${mx},${pa.y + nh} ${mx},${pb.y} ${pb.x + nw / 2},${pb.y}"/>`;
  }
  for (const [id, p] of Object.entries(pos)) {
    const cls = p.k === 'root' ? ' Root' : p.k === 'runner' ? ' Runner' : p.k === 'asset' ? ' Asset' : '';
    svg += `<g class="nd${cls}" data-id="${esc(id)}" transform="translate(${p.x},${p.y})">
      <rect width="${nw}" height="${nh}" rx="${0.45 * u}"/><text x="${0.5 * u}" y="${1.4 * u}">${esc(short(p.label, Math.floor(nw / (0.62 * u))))}</text></g>`;
  }
  svg += '</svg>';
  $('#ctxcanvas').innerHTML = svg;
  $$('#ctxcanvas .nd').forEach((el) => el.addEventListener('click', () => ctxDetail(el.dataset.id)));
  if (!t.tasks.length) $('#ctxcanvas').innerHTML = '<div class="empty">this session owns no tasks yet — launch one from Tasks</div>';
  ctxDetail(t.root.id);
}
function ctxDetail(id) {
  const t = S.ctxTree;
  if (!t) return;
  const el = $('#ctxdetail');
  $$('#ctxcanvas .nd').forEach((n) => n.classList.toggle('sel', n.dataset.id === id));
  if (id === t.root.id) {
    el.innerHTML = `<h2 class="vt">${esc(t.root.title)}</h2>
      <div class="s">session root · ${esc(t.root.id)} · ledger seq ${t.root.seq ?? '–'}</div>
      <div class="s" style="margin-top:var(--sp-2)">${t.tasks.length} task(s) owned</div>`;
    return;
  }
  const task = t.tasks.find((x) => x.id === id);
  if (task) {
    const sp = task.spend ?? {};
    el.innerHTML = `
      <h2 class="vt">${esc(task.id)} <span class="kchip ${task.status === 'done' ? 'Runner' : ''}">${esc(task.status)}</span></h2>
      <div class="s" style="margin-bottom:var(--sp-2)">${esc(task.goal)}</div>
      <div class="s">soul directive: <b>${esc(task.soul.tier)}</b> · ${esc(short(task.soul.hash, 16))}</div>
      <div class="s">budget: ${sp.tokens ?? '–'} tokens · ${sp.tool_calls ?? '–'} calls · ${sp.wall_ms ?? '–'} ms</div>
      <h2 class="ph" style="margin-top:var(--sp-3)">acceptance</h2>
      ${task.acceptance.map((a) => `<div class="s">${esc(a.id)}: ${esc(a.runner_ref)} → ${esc(a.expected)}</div>`).join('') || '<div class="empty">none</div>'}
      <div class="collapse open" style="margin-top:var(--sp-3)">
        <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">steps (${task.steps.length})</span></div>
        <div class="collapse-inner">${task.steps.map((s) => `<div class="s"><span class="kchip">${s.seq}</span> ${esc(s.name)} ${s.ok === null ? '' : s.ok ? '✓' : '✗'}</div>`).join('') || '<div class="empty">none yet</div>'}</div>
      </div>
      <div class="collapse open" style="margin-top:var(--sp-3)">
        <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">receipts (${task.receipts.length})</span></div>
        <div class="collapse-inner">${task.receipts.map((r) => `<div class="s"><span class="kchip">${r.seq}</span> ${esc(r.result)} by ${esc(r.by ?? '–')}</div>`).join('') || '<div class="empty">none yet</div>'}</div>
      </div>
      <h2 class="ph" style="margin-top:var(--sp-3)">attached assets</h2>
      ${task.assets.map((a) => `<div class="s" style="cursor:pointer" data-asset="${esc(a.ref.split('@')[0])}">${esc(a.ref.split('@')[0])} · ${esc(short(a.version, 12))} · ${esc(a.author ?? '–')}</div>`).join('') || '<div class="empty">none</div>'}`;
    $$('#ctxdetail [data-asset]').forEach((d) => d.addEventListener('click', () => { location.hash = '#/skills'; }));
    return;
  }
  if (id.startsWith('asset:')) {
    const a = t.tasks.flatMap((x) => x.assets).find((x) => 'asset:' + x.ref === id);
    el.innerHTML = `<h2 class="vt">${esc(id.slice(6).split('@')[0])}</h2>
      <div class="s">version ${esc(a?.version ?? '–')}</div>
      <div class="s">author ${esc(a?.author ?? '–')}</div>
      <div class="s" style="margin-top:var(--sp-2)">${esc(a?.purpose ?? '')}</div>
      <div class="s" id="ctx-open-skills" style="margin-top:var(--sp-3);cursor:pointer;color:var(--amber)">open in skills explorer →</div>`;
    $('#ctx-open-skills').addEventListener('click', () => { location.hash = '#/skills'; });
    return;
  }
  el.innerHTML = `<h2 class="vt">${esc(id)}</h2><div class="s">acceptance runner node — executes verification commands outside the worker</div>`;
}

/* ── per-turn context audit: split the compiled view into governing
   directives ("think") and working context ("body"), render with chat
   highlighting so a run's prompts can be read and adjusted ── */
function splitView(view) {
  const lines = String(view ?? '').split('\n');
  const first = lines.findIndex((l) => /^(Goal: |Constraints:|Acceptance|Tools:|Recent steps)/.test(l));
  const cut = first < 0 ? lines.length : first;
  const soul = lines.slice(0, cut).join('\n').trim();
  const sec = { goal: [], constraints: [], acceptance: [], tools: [], recent: [] };
  let cur = 'goal';
  for (let i = cut; i < lines.length; i++) {
    const l = lines[i];
    if (/^Goal: /.test(l)) cur = 'goal';
    else if (/^Constraints:/.test(l)) cur = 'constraints';
    else if (/^Acceptance/.test(l)) cur = 'acceptance';
    else if (/^Tools:/.test(l)) cur = 'tools';
    else if (/^Recent steps/.test(l)) cur = 'recent';
    sec[cur].push(l);
  }
  const pick = (k) => sec[k].join('\n').trim();
  return {
    think: [soul, pick('constraints'), pick('acceptance'), pick('tools')].filter(Boolean).join('\n\n'),
    body: [pick('goal'), pick('recent')].filter(Boolean).join('\n\n'),
  };
}
function renderTurnsInto(host, views) {
  if (!host) return;
  host.innerHTML = '';
  if (!views?.length) { host.innerHTML = '<div class="empty">context not persisted for this run (pre-audit)</div>'; return; }
  for (const v of views) {
    const s = splitView(v.view ?? '');
    const turn = document.createElement('div');
    turn.style.cssText = 'margin-bottom:var(--sp-3)';
    turn.innerHTML = `
      <div class="collapse open">
        <div class="collapse-head"><span class="chev">▸</span><span class="s">turn ${v.step ?? '?'} · ${esc(short(v.view_hash ?? '', 14))}</span></div>
        <div class="collapse-inner">
          <div class="collapse open" style="margin-top:var(--sp-2)">
            <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">think — directives the model was given</span></div>
            <div class="collapse-inner think-body"></div>
          </div>
          <div class="collapse open" style="margin-top:var(--sp-2)">
            <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">body — working context it saw</span></div>
            <div class="collapse-inner body-md"></div>
          </div>
        </div>
      </div>`;
    turn.querySelector('.think-body').appendChild(renderContent(s.think, 'assistant'));
    turn.querySelector('.body-md').appendChild(renderContent(s.body, 'assistant'));
    host.appendChild(turn);
  }
}

/* ══ TASKS — agent mode: loops launched, watched, receipted ══ */
let tasksTimer = null;
async function tasksEnter() {
  try {
    const { roots } = await get('/api/context-tree');
    const sel = $('#tk-session');
    if (sel && sel.options.length <= 1) {
      sel.innerHTML = '<option value="">— none (ledger only) —</option>' +
        roots.map((r) => `<option value="${esc(r.id)}">${esc(r.title)} · ${esc(r.id)}</option>`).join('');
    }
  } catch { /* offline */ }
  await refreshTasks();
  if (S.task) await taskOpen(S.task);
  if (!tasksTimer) tasksTimer = setInterval(() => {
    if (sseOk) return; // live tail covers this while the stream is up
    if (!$('#view-tasks').classList.contains('active')) return;
    refreshTasks();
    if (S.task) taskOpen(S.task, true);
  }, 4000);
}
async function refreshTasks() {
  let tasks = [];
  try { tasks = (await get('/api/tasks')).tasks; } catch { return; }
  const el = $('#tasklist');
  el.innerHTML = tasks.length ? tasks.map((t) => `<div class="art ${t.id === S.task ? 'active' : ''}" data-id="${esc(t.id)}">
    <div class="t">${esc(t.id)} <span class="kchip ${t.status === 'done' ? 'Runner' : ''}">${esc(t.status)}</span></div>
    <div class="s">${esc(short(t.goal, 60))}</div></div>`).join('')
    : '<div class="empty">no tasks yet — launch one</div>';
  $$('#tasklist .art').forEach((el) => el.addEventListener('click', () => taskOpen(el.dataset.id)));
}
async function taskOpen(id, quiet) {
  S.task = id;
  const t = await get('/api/tasks/' + encodeURIComponent(id));
  const el = $('#taskdetail');
  const running = ['running', 'admitted', 'waiting_tool', 'verifying', 'queued'].includes(t.status);
  el.innerHTML = `
    <h2 class="vt">${esc(t.id)} <span class="kchip ${t.status === 'done' ? 'Runner' : ''}">${esc(t.status)}</span></h2>
    <div class="s" style="margin-bottom:var(--sp-2)">${esc(t.goal)}</div>
    <div class="s" style="margin-bottom:var(--sp-3)">workspace: ${esc(t.workspace)}</div>
    <div class="collapse open" style="margin-top:var(--sp-3)">
      <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">steps (${t.steps.length})</span></div>
      <div class="collapse-inner">${t.steps.map((s) => `<div class="s" style="margin-bottom:var(--sp-1)"><span class="kchip">${s.seq}</span> ${esc(s.kind)} ${esc(JSON.stringify(s.payload ?? {}).slice(0, 160))}</div>`).join('') || '<div class="empty">none yet</div>'}</div>
    </div>
    <div class="collapse open" style="margin-top:var(--sp-3)">
      <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">acceptance receipts (${t.receipts.length})</span></div>
      <div class="collapse-inner">${t.receipts.map((r) => `<div class="s" style="margin-bottom:var(--sp-1)"><span class="kchip">${r.seq}</span> ${esc(JSON.stringify(r.payload ?? {}).slice(0, 220))}</div>`).join('') || `<div class="empty">none yet${running ? ' — loop running' : ''}</div>`}</div>
    </div>
    <div class="collapse open" style="margin-top:var(--sp-3)">
      <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">context per turn (${(t.views || []).length})</span></div>
      <div class="collapse-inner" id="tk-views"></div>
    </div>
    <div class="collapse open" style="margin-top:var(--sp-3)">
      <div class="collapse-head"><span class="chev">▸</span><span class="ph" style="margin:0">steering (${(t.steering || []).length})</span></div>
      <div class="collapse-inner">
        ${(t.steering || []).map((sv) => `<div class="s" style="margin-bottom:var(--sp-1)"><span class="kchip">${sv.seq}</span> ${esc(sv.text)}</div>`).join('') || '<div class="empty">none yet — steer below, or reply in the linked chat</div>'}
        <div style="display:flex;gap:var(--sp-2);margin-top:var(--sp-2)">
          <input class="txt" id="tk-steer-in" placeholder="steer this run…">
          <button class="btn" id="tk-steer-btn">steer</button>
        </div>
        ${t.session ? `<div class="s" style="margin-top:var(--sp-2)">reports post to the linked session — <a href="#/chat/${esc(t.session)}">open chat</a></div>` : ''}
      </div>
    </div>
    ${running ? '<div class="spin">loop running — refreshing…</div>' : ''}`;
  renderTurnsInto($('#tk-views'), t.views);
  const steerBtn = $('#tk-steer-btn');
  if (steerBtn) steerBtn.addEventListener('click', async () => {
    const inp = $('#tk-steer-in'); const text = inp.value.trim(); if (!text) return;
    inp.value = '';
    try { await send('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/steer', { text }); taskOpen(t.id, true); }
    catch (e) { alert('steer failed: ' + e.message); }
  });
  if (t.status === 'done') {
    const b = document.createElement('button'); b.className = 'btn'; b.textContent = '✎ author skill from this run';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { const r = await send('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/author-skill', {}); alert('skill published: ' + r.skill); }
      catch (e) { alert('author-skill failed: ' + e.message); }
      b.disabled = false;
    });
    el.appendChild(b);
  }
  if (!quiet) $$('#tasklist .art').forEach((x) => x.classList.toggle('active', x.dataset.id === id));
  presentDetail($('#taskdetail'));
}
$('#tk-tier').addEventListener('change', () => {
  const on = $('#tk-tier').value === 'container';
  $('#tk-image').hidden = !on;
  $('#tk-image-label').hidden = !on;
});
$('#tk-launch').addEventListener('click', async () => {
  const goal = $('#tk-goal').value.trim();
  const acc = $('#tk-acc').value.trim();
  if (!goal || !acc) { alert('goal and acceptance command are both required'); return; }
  try {
    const r = await send('POST', '/api/tasks', {
      goal, acceptance_cmd: acc,
      max_steps: Number($('#tk-steps').value || 8),
      session: $('#tk-session').value || undefined,
      tier: $('#tk-tier').value || 'host-proc',
      image: $('#tk-image').value.trim() || undefined,
    });
    S.task = r.task;
    $('#tk-goal').value = ''; $('#tk-acc').value = '';
    await refreshTasks(); await taskOpen(r.task);
  } catch (e) { alert('launch failed: ' + e.message); }
});

/* ══ COMPARE — multi-model side-by-side probe ══ */
async function compareEnter() {
  try {
    const { providers, active } = await get('/api/providers');
    const opts = providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} · ${esc(p.model)}</option>`).join('');
    $('#cmp-a').innerHTML = opts;
    $('#cmp-b').innerHTML = opts;
    const other = providers.find((p) => p.id !== active);
    if (other) $('#cmp-b').value = other.id;
  } catch { /* offline */ }
}
$('#cmp-run').addEventListener('click', async () => {
  const content = $('#cmp-in').value.trim();
  if (!content) return;
  const btn = $('#cmp-run'); btn.disabled = true; btn.textContent = 'running…';
  try {
    const r = await send('POST', '/api/compare', { content, a: $('#cmp-a').value, b: $('#cmp-b').value });
    for (const [key, el] of [['a', $('#cmp-out-a')], ['b', $('#cmp-out-b')]]) {
      const side = r[key];
      el.innerHTML = `<h2 class="ph">${esc(side.provider)}</h2>` +
        (side.error ? `<div class="err">${esc(side.error)}</div>` : '') +
        `<div class="md"></div><div class="s" style="margin-top:var(--sp-2)">${side.ms} ms</div>`;
      el.querySelector('.md').appendChild(renderContent(side.text || '', 'assistant'));
    }
  } catch (e) { alert('compare failed: ' + e.message); }
  btn.disabled = false; btn.textContent = 'run side-by-side';
});

/* ══ OPS — the CLI, through the web ══ */
let jobsTimer = null;
function opsEnter() {
  refreshJobs();
  if (!jobsTimer) jobsTimer = setInterval(() => { if (!sseOk && $('#view-ops').classList.contains('active')) refreshJobs(); }, 3000);
}
async function refreshJobs() {
  try {
    const { jobs } = await get('/api/jobs');
    const el = $('#jobslist');
    el.innerHTML = jobs.length ? jobs.map((j) => `<div class="art ${j.id === S.job ? 'active' : ''}" data-id="${esc(j.id)}">
      <div class="t">${esc(j.label)} <span class="kchip ${j.status === 'done' ? 'Runner' : ''}">${esc(j.status)}</span></div>
      <div class="s">${esc(j.id)} · ${esc(j.cmd)}</div></div>`).join('')
      : '<div class="empty">no jobs yet — run one</div>';
    $$('#jobslist .art').forEach((el) => el.addEventListener('click', () => jobLog(el.dataset.id)));
    if (S.job) await jobLog(S.job);
  } catch { /* offline */ }
}
async function jobLog(id) {
  S.job = id;
  const j = await get('/api/jobs/' + encodeURIComponent(id));
  const el = $('#joblog');
  el.textContent = j.log || '(no output yet)';
  el.scrollTop = el.scrollHeight;
  refreshJobsMeta(id);
}
function refreshJobsMeta(id) {
  const j = $(`#jobslist [data-id="${id}"]`);
  if (j) { $$('#jobslist .art').forEach((x) => x.classList.toggle('active', x.dataset.id === id)); }
}
function runOp(path, body) {
  return send('POST', path, body ?? {}).then((j) => { S.job = j.id; refreshJobs(); }).catch((e) => alert(e.message));
}
$('#op-suite').addEventListener('click', () => runOp('/api/ops/suite'));
$('#op-snapshot').addEventListener('click', () => runOp('/api/ops/snapshot'));
$('#op-replay').addEventListener('click', () => runOp('/api/ops/replay'));
$('#op-discover').addEventListener('click', () => runOp('/api/ops/vm/discover'));
$('#op-golden').addEventListener('click', () => runOp('/api/ops/vm/golden', { cls: $('#op-class').value }));
$('#op-bringup').addEventListener('click', () => runOp('/api/ops/vm/bringup', { cls: $('#op-class').value, gpu: $('#op-gpu').checked ? '0000:03:00.0' : 'none' }));
$('#op-probe').addEventListener('click', () => runOp('/api/ops/probe', { binding: $('#op-binding').value.trim() || undefined, full: $('#op-full').checked }));

/* ══ SQL console (graph debug) ══ */
async function sqlRun() {
  const out = $('#sqlout');
  out.innerHTML = '<div class="spin">running…</div>';
  try {
    const { rows } = await send('POST', '/api/query', { sql: $('#sqlin').value });
    if (!rows.length) { out.innerHTML = '<div class="empty">0 rows</div>'; return; }
    const cols = Object.keys(rows[0]);
    out.innerHTML = '<table class="sharp"><thead><tr>' + cols.map((c) => `<th class="i">${esc(c)}</th>`).join('') +
      '</tr></thead><tbody>' + rows.map((r) => '<tr>' + cols.map((c) => `<td class="i d">${esc(String(r[c] ?? ''))}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
  } catch (e) { out.innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
$('#sqlrun').addEventListener('click', sqlRun);
$('#sqlin').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sqlRun(); });

/* ══ PROVIDERS (settings) ══ */
async function providersEnter() {
  S.provs = (await get('/api/providers'));
  const el = $('#provlist');
  el.innerHTML = `<h2 class="ph">providers</h2><table class="sharp" style="width:100%"><thead><tr>
      <th class="i">name</th><th class="i">model</th><th class="i">base_url</th><th class="i">key</th><th></th></tr></thead><tbody>
    ${(S.provs.providers ?? []).map((p) => `<tr>
      <td class="${S.provs.active === p.id ? 'active-p' : 'i'}">${esc(p.name)}${S.provs.active === p.id ? ' · active' : ''}</td>
      <td class="i d">${esc(short(p.model, 22))}</td><td class="i d">${esc(short(p.base_url, 30))}</td>
      <td class="v d">${p.api_key_set ? 'set' : '–'}</td>
      <td><button class="btn mini" data-act="${esc(p.id)}" data-name="${esc(p.name)}">…</button></td></tr>`).join('')
      || '<tr><td colspan="5" class="empty">no providers — the chat falls back to the config default binding</td></tr>'}
    </tbody></table>`;
  $$('#provlist [data-act]').forEach((b) => b.addEventListener('click', (e) => {
    const id = b.dataset.act;
    popup(e.clientX, e.clientY, [
      { label: 'activate for chat', fn: async () => { await send('POST', '/api/providers/activate', { id }); providersEnter(); } },
      { label: 'delete', danger: true, fn: async () => { if (!confirm('delete provider?')) return; await send('DELETE', '/api/providers/' + id); providersEnter(); } },
    ]);
  }));
}
$('#pv-add').addEventListener('click', async () => {
  try {
    await send('POST', '/api/providers', {
      name: $('#pv-name').value, base_url: $('#pv-url').value, model: $('#pv-model').value,
      api_key: $('#pv-key').value, timeout_ms: Number($('#pv-timeout').value || 0) || undefined,
    });
    $('#pv-name').value = $('#pv-url').value = $('#pv-model').value = $('#pv-key').value = $('#pv-timeout').value = '';
    providersEnter();
  } catch (e) { alert('add failed: ' + e.message); }
});