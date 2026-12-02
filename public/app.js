const $ = (s) => document.querySelector(s);
const app = $('#app');
let data = null;
let filter = 'all';           // channel chip filter on home
let query = '';

// ---------- utils ----------
const esc = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function ago(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  for (const [n, u] of [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']])
    if (s >= n) { const v = Math.floor(s / n); return `${v} ${u}${v > 1 ? 's' : ''} ago`; }
  return 'just now';
}
const views = (n) => !n ? '' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M views' : n >= 1e3 ? Math.round(n / 1e3) + 'K views' : n + ' views';
const hue = (s) => [...s].reduce((a, c) => a + c.charCodeAt(0) * 7, 0) % 360;
const avatar = (name) => `<div class="avatar" style="background:hsl(${hue(name)} 55% 40%)">${esc(name[0])}</div>`;
const allVideos = () => [...(data?.mustWatch || []), ...(data?.videos || [])];
const findVideo = (id) => allVideos().find((v) => v.id === id) || history.find((v) => v.id === id);

function card(v) {
  const sub = [v.channel, views(v.views), v.published && ago(v.published)].filter(Boolean).join(' · ');
  const h = history.find((x) => x.id === v.id);
  const pct = h?.duration ? Math.min(100, (h.position / h.duration) * 100) : 0;
  return `<a class="card" href="#/watch/${v.id}"><div class="thumb"><img loading="lazy" src="${v.thumb}" alt="">${pct ? `<div class="progress"><i style="width:${pct}%"></i></div>` : ''}</div>
    <div class="meta">${avatar(v.channel || '?')}<div><h3>${esc(v.title)}</h3><div class="sub">${esc(sub)}</div></div></div></a>`;
}

// ---------- views ----------
function home() {
  const names = (data.channels || []).map((c) => c.name);
  let vids = data.videos;
  if (filter !== 'all') vids = vids.filter((v) => v.channel === filter);
  return `<div class="chips">${['all', ...names].map((n) => `<button class="chip ${n === filter ? 'on' : ''}" data-chip="${esc(n)}">${n === 'all' ? 'All' : esc(n)}</button>`).join('')}</div>
    ${filter === 'all' && data.mustWatch.length ? `<div class="section-title">Picked for you</div><div class="grid">${data.mustWatch.map(card).join('')}</div><div class="section-title">Latest</div>` : ''}
    <div class="grid">${vids.map(card).join('') || '<div class="empty">No videos found.</div>'}</div>
    <div class="note">Updated ${data.updatedAt ? ago(data.updatedAt) : 'never'} · refreshes daily at 12:00</div>`;
}

function searchPage() {
  const q = query.toLowerCase();
  const vids = q ? [...allVideos()].filter((v) => (v.title + ' ' + v.channel).toLowerCase().includes(q)) : [];
  const bks = q && data.books ? data.books.books.map((b, i) => ({ ...b, i })).filter((b) => (b.title + b.author + (b.note || '')).toLowerCase().includes(q)) : [];
  return `<div class="searchbar"><input id="q" type="search" value="${esc(query)}" placeholder="Search videos, channels, books" enterkeyhint="search" autocomplete="off" autofocus></div>
    <div id="results">${resultsHtml(vids, bks, q)}</div>`;
}
function resultsHtml(vids, bks, q) {
  if (!q) return '<div class="empty">Search your videos, channels and books.</div>';
  return (bks.length ? `<div class="section-title">Books</div><div class="shelf">${bks.map((b) => bookTile(b, b.i)).join('')}</div>` : '')
    + (vids.length ? `<div class="section-title">Videos</div><div class="grid">${vids.map(card).join('')}</div>` : '')
    + (!vids.length && !bks.length ? '<div class="empty">Nothing found.</div>' : '');
}

let history = [];
function library() {
  return `<div class="hero"><h1>Library</h1><p>Videos you've watched${history.length ? ` · ${history.length}` : ''}</p></div>
    ${history.length ? `<div class="grid">${history.map((v) => card({ ...v, published: v.watchedAt }).replace(/ago<\/div>/, 'ago</div>').replace(/(<div class="sub">)/, '$1Watched · ')).join('')}</div>
    <div class="actions" style="padding:16px"><button class="btn" id="clearhist">Clear history</button></div>` : '<div class="empty">Nothing watched yet. Play a video and it shows up here.</div>'}`;
}
// ---------- history & resume ----------
let saving = Promise.resolve();   // saves run one at a time, in order
async function loadHistory() {
  await saving;
  try { const r = await fetch('/api/history'); if (r.ok) history = await r.json(); } catch {}
}
function saveHistory(entry) {
  const old = history.find((h) => h.id === entry.id);
  history = [{ ...old, ...entry, watchedAt: new Date().toISOString() }, ...history.filter((h) => h.id !== entry.id)];
  // keepalive lets the request finish even if the app is being closed or backgrounded
  saving = saving.then(() => fetch('/api/history', { method: 'POST', body: JSON.stringify(entry), keepalive: true })).catch(() => {});
}
// Where to restart a video. Finished (or barely started) videos start from the beginning.
function resumeAt(id) {
  const h = history.find((x) => x.id === id);
  if (!h?.position || h.position < 5 || (h.duration && h.position > h.duration - 15)) return 0;
  return h.position;
}

const ytApi = new Promise((ok) => {
  window.onYouTubeIframeAPIReady = ok;
  document.head.append(Object.assign(document.createElement('script'), { src: 'https://www.youtube.com/iframe_api' }));
});
let session = null;   // the video currently on screen
async function startTracking(id) {
  const v = findVideo(id) || { title: '', channel: '' };
  const s = (session = { id, title: v.title, channel: v.channel });
  saveHistory({ id, title: s.title, channel: s.channel });
  await ytApi;
  const frame = $('.player iframe');
  if (session !== s || !frame) return;
  s.player = new YT.Player(frame, { events: { onStateChange: (e) => {
    s.started ||= e.data === YT.PlayerState.PLAYING;
    if (e.data === YT.PlayerState.PAUSED) saveProgress();
    if (e.data === YT.PlayerState.ENDED) saveProgress(true);
  } } });
  s.timer = setInterval(() => { if (s.player.getPlayerState?.() === YT.PlayerState.PLAYING) saveProgress(); }, 5000);
}
function saveProgress(ended = false) {
  const s = session;
  if (!s?.started) return;     // never played: keep the previously saved spot
  const duration = Math.floor(s.player.getDuration?.() || 0);
  const position = ended ? duration : Math.floor(s.player.getCurrentTime?.() || 0);
  if (!duration || position === s.saved) return;
  s.saved = position;
  saveHistory({ id: s.id, title: s.title, channel: s.channel, position, duration });
}
function stopTracking() {
  if (!session) return;
  saveProgress();
  clearInterval(session.timer);
  session = null;
}

function watch(id) {
  const v = findVideo(id) || { id, title: 'Video', channel: '' };
  const next = allVideos().filter((x) => x.id !== id).slice(0, 24);
  return `<div class="player"><iframe src="https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0&modestbranding=1&iv_load_policy=3&enablejsapi=1&start=${resumeAt(id)}&origin=${encodeURIComponent(location.origin)}"
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>
    <div class="watch-info"><h1>${esc(v.title)}</h1><div class="sub">${esc([v.channel, views(v.views), v.published && ago(v.published)].filter(Boolean).join(' · '))}</div>
      <div class="actions"><a class="btn" href="https://www.youtube.com/watch?v=${id}" target="_blank" rel="noopener">Open in YouTube ↗</a><button class="btn" onclick="history.back()">← Back</button></div></div>
    <div class="section-title">Up next</div><div class="upnext">${next.map(card).join('')}</div>`;
}

function cover(b, extra = '') {
  const h = hue(b.title);
  const gen = `<div class="gen" style="background:linear-gradient(160deg,hsl(${h} 45% 30%),hsl(${(h + 40) % 360} 50% 14%))"><span>${esc(b.author.split(',')[0])}</span><b>${esc(b.title)}</b></div>`;
  return `<div class="cover">${gen}${b.cover ? `<img loading="lazy" src="${esc(b.cover)}" alt="${esc(b.title)}" onerror="this.remove()">` : ''}
    ${b.recommended ? '<span class="star">⭐</span>' : ''}${extra}</div>`;
}
function bookTile(b, i) {
  return `<button class="book" data-book="${i}">${cover(b, `<span class="tier">${b.tier}</span>`)}<h4>${esc(b.title)}</h4><div class="sub">${esc(b.author)}</div></button>`;
}
let bookFilter = 'all';
function books() {
  const B = data.books; if (!B) return '<div class="empty">Loading library…</div>';
  const list = B.books.map((b, i) => ({ ...b, i }));
  const q = '';
  const shown = list.filter((b) => (bookFilter === 'all' || (bookFilter === 'rec' ? b.recommended : b.tier === bookFilter)) && (!q || (b.title + b.author).toLowerCase().includes(q)));
  const order = B.order.map((t) => list.find((b) => b.title.toLowerCase() === t.toLowerCase() || (b.search || '').toLowerCase() === t.toLowerCase())).filter(Boolean);
  const chips = [['all', 'All'], ['rec', '⭐ Recommended'], ...Object.keys(B.tiers).map((t) => [t, `${t} tier`])];
  return `<div class="hero"><h1>Books</h1><p>${list.length} books · ranked by how engaging and useful for building.</p></div>
    ${bookFilter === 'all' && !q ? `<div class="section-title">Read in this order</div><div class="order">${order.map((b, n) => `<button class="book" data-book="${b.i}">${cover(b, `<span class="n">${n + 1}</span>`)}</button>`).join('')}</div>` : ''}
    <div class="chips">${chips.map(([k, l]) => `<button class="chip ${k === bookFilter ? 'on' : ''}" data-bchip="${k}">${l}</button>`).join('')}</div>
    ${bookFilter === 'all' && !q
      ? Object.entries(B.tiers).map(([t, label]) => `<div class="section-title">${t} tier · ${esc(label)}</div><div class="shelf">${list.filter((b) => b.tier === t).map((b) => bookTile(b, b.i)).join('')}</div>`).join('')
      : `<div class="shelf">${shown.map((b) => bookTile(b, b.i)).join('') || '<div class="empty">No books.</div>'}</div>`}`;
}
function openBook(i) {
  const b = data.books.books[i];
  const q = encodeURIComponent(`${b.title} ${b.author.split(',')[0]}`);
  const el = document.createElement('div');
  el.className = 'sheet-bg';
  el.innerHTML = `<div class="sheet">${cover(b)}<div><h2>${esc(b.title)}</h2><div class="sub">${esc(b.author)}</div>
    <p><b>${b.tier} tier</b> · ${esc(data.books.tiers[b.tier])}${b.recommended ? ' · ⭐ recommended' : ''}</p><p>${esc(b.note || '')}</p></div>
    <div class="actions">${b.url ? `<a class="btn" href="${esc(b.url)}" target="_blank" rel="noopener">Read free ↗</a>` : ''}
    <a class="btn" href="https://www.goodreads.com/search?q=${q}" target="_blank" rel="noopener">Goodreads ↗</a>
    <a class="btn" href="https://www.google.com/search?q=${q}+book" target="_blank" rel="noopener">Find it ↗</a></div></div>`;
  el.addEventListener('click', (e) => e.target === el && el.remove());
  document.body.append(el);
}

// ---------- router ----------
let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  stopTracking();
  const [, route = '', arg] = location.hash.slice(1).split('/');
  const tab = { '': 'home', search: 'search', books: 'books', library: 'library' }[route];
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  if (!data) { app.innerHTML = '<div class="empty">Loading…</div>'; return; }
  const y = route === 'watch' ? 0 : null;
  await loadHistory();
  if (seq !== renderSeq) return;   // user navigated again while we were loading
  app.innerHTML = { '': home, search: searchPage, books, library }[route]?.() ?? (route === 'watch' ? watch(arg) : home());
  if (route === 'watch') startTracking(arg);
  if (route === 'search') { const q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  if (y !== null) window.scrollTo(0, y);
}

// ---------- events ----------
document.addEventListener('click', async (e) => {
  if (e.target.id === 'clearhist') { await fetch('/api/history', { method: 'DELETE' }); history = []; return render(); }
  const t = e.target.closest('[data-chip],[data-bchip],[data-book]');
  if (!t) return;
  if (t.dataset.chip) { filter = t.dataset.chip; const x = $('.chips')?.scrollLeft; render(); if ($('.chips')) $('.chips').scrollLeft = x; }
  if (t.dataset.bchip) { bookFilter = t.dataset.bchip; render(); }
  if (t.dataset.book) openBook(Number(t.dataset.book));
});
document.addEventListener('input', (e) => {
  if (e.target.id !== 'q') return;
  query = e.target.value.trim();
  const q = query.toLowerCase();
  const vids = q ? allVideos().filter((v) => (v.title + ' ' + v.channel).toLowerCase().includes(q)) : [];
  const bks = q && data.books ? data.books.books.map((b, i) => ({ ...b, i })).filter((b) => (b.title + b.author + (b.note || '')).toLowerCase().includes(q)) : [];
  $('#results').innerHTML = resultsHtml(vids, bks, q);
});
$('#refresh').addEventListener('click', async () => {
  $('#refresh').classList.add('spin');
  try { await fetch('/api/refresh', { method: 'POST' }); await load(); } finally { $('#refresh').classList.remove('spin'); }
});
window.addEventListener('hashchange', render);

async function load() {
  try { const r = await fetch('/api/data'); if (r.status === 401) return (location.href = '/login'); data = await r.json(); } catch { app.innerHTML = '<div class="empty">Can’t reach the MeTube server on your Mac.</div>'; return; }
  if (!data.updatedAt) { render(); setTimeout(load, 3000); return; }  // server still doing first fetch
  if (!session) render();
}
render();
load();
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveProgress();
  else if (data && Date.now() - new Date(data.updatedAt) > 3600e3) load();
});
window.addEventListener('pagehide', () => saveProgress());
