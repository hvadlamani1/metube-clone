// MeTube server: serves the PWA and aggregates YouTube channel feeds + book covers.
// Zero dependencies. Nothing is downloaded or written to disk; all caches live in memory.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8'));

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Cookie: 'CONSENT=YES+1; SOCS=CAI',
};


// ---------- Persistence: Firestore on Cloud Run, local files otherwise ----------
const ON_VERCEL = !!process.env.VERCEL;
const ON_CLOUD = !!process.env.K_SERVICE;
// Vercel has no disk or Firestore: use an Upstash Redis database (Vercel Marketplace sets these env vars).
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const redis = async (...cmd) => {
  const r = await fetch(REDIS_URL, { method: 'POST', headers: { Authorization: `Bearer ${REDIS_TOKEN}` }, body: JSON.stringify(cmd) });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).result;
};
const metaGet = async (p) => (await fetch('http://metadata.google.internal/computeMetadata/v1/' + p, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) })).text();
let fsCtx = null;
async function fsAuth() {
  if (!fsCtx || fsCtx.exp < Date.now()) {
    const project = fsCtx?.project || await metaGet('project/project-id');
    const t = JSON.parse(await metaGet('instance/service-accounts/default/token'));
    fsCtx = { project, token: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 };
  }
  return { base: `https://firestore.googleapis.com/v1/projects/${fsCtx.project}/databases/${process.env.FIRESTORE_DB || "(default)"}/documents/metube`, token: fsCtx.token };
}
const store = {
  async get(name) {
    if (REDIS_URL) return redis('GET', 'metube:' + name);
    if (!ON_CLOUD) { try { return fs.readFileSync(path.join(__dirname, `.local-${name}.json`), 'utf8'); } catch { return null; } }
    const { base, token } = await fsAuth();
    const r = await fetch(`${base}/${name}`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('firestore get ' + r.status);
    return (await r.json()).fields?.data?.stringValue ?? null;
  },
  async set(name, str) {
    if (REDIS_URL) return void (await redis('SET', 'metube:' + name, str));
    if (!ON_CLOUD) return fs.writeFileSync(path.join(__dirname, `.local-${name}.json`), str);
    const { base, token } = await fsAuth();
    const r = await fetch(`${base}/${name}?updateMask.fieldPaths=data`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { data: { stringValue: str } } }),
    });
    if (!r.ok) throw new Error('firestore set ' + r.status + ' ' + await r.text());
  },
};
const readHistory = async () => { try { return JSON.parse((await store.get('history')) || '[]'); } catch { return []; } };


const state = { updatedAt: null, refreshing: false, channels: [], videos: [], mustWatch: [], books: null, error: null };
const channelIdCache = new Map(); // query -> channelId

async function get(url, opts = {}) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000), ...opts });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res;
}

const decode = (s = '') =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

// ---------- YouTube helpers ----------
async function searchYouTube(query, filter) {
  const html = await (await get(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=${filter}`)).text();
  return html;
}
async function resolveChannelId(ch) {
  if (ch.channelId) return ch.channelId;
  if (channelIdCache.has(ch.query)) return channelIdCache.get(ch.query);
  const html = await searchYouTube(ch.query, 'EgIQAg%253D%253D'); // channels only
  const m = html.match(/"channelId":"(UC[\w-]{22})"/);
  if (!m) throw new Error(`no channel found for ${ch.query}`);
  channelIdCache.set(ch.query, m[1]);
  return m[1];
}
async function resolveVideoId(query) {
  const html = await searchYouTube(query, 'EgIQAQ%253D%253D'); // videos only
  const m = html.match(/"videoId":"([\w-]{11})"/);
  if (!m) throw new Error(`no video found for ${query}`);
  return m[1];
}

function parseFeed(xml, channelName) {
  const entries = xml.split('<entry>').slice(1);
  return entries.map((e) => {
    const pick = (re) => (e.match(re) || [])[1];
    const id = pick(/<yt:videoId>([^<]+)</);
    return {
      id,
      title: decode(pick(/<title>([^<]*)</)),
      channel: channelName,
      published: pick(/<published>([^<]+)</),
      views: Number(pick(/<media:statistics views="(\d+)"/) || 0),
      thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }).filter((v) => v.id);
}

async function fetchChannel(ch) {
  // "UULF" + channel id (minus "UC") is YouTube's auto-playlist of long-form videos (no Shorts).
  const feed = async (id) => {
    try { return await (await get(`https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${id.slice(2)}`)).text(); }
    catch { return await (await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`)).text(); }
  };
  let id = await resolveChannelId(ch);
  let xml;
  try { xml = await feed(id); }
  catch (err) {
    if (!ch.channelId) throw err;
    // pinned id was wrong — fall back to search
    id = await resolveChannelId({ ...ch, channelId: undefined });
    xml = await feed(id);
  }
  const channel = decode((xml.match(/<author>\s*<name>([^<]+)</) || [])[1] || ch.name);
  return { channel: { id, name: ch.name, title: channel }, videos: parseFeed(xml, ch.name) };
}

async function fetchMustWatch(item) {
  const id = item.videoId || (await resolveVideoId(item.title));
  let meta = {};
  try {
    meta = await (await get(`https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}&format=json`)).json();
  } catch {}
  return {
    id, title: meta.title || item.title, channel: meta.author_name || '', group: item.group,
    thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, wanted: item.title,
  };
}

// ---------- Books ----------
async function fetchCover(b) {
  const title = b.search || b.title;
  const author = b.author.split(',')[0];
  try {
    const q = new URLSearchParams({ title, author, limit: '1', fields: 'cover_i' });
    const j = await (await get(`https://openlibrary.org/search.json?${q}`)).json();
    const c = j.docs?.[0]?.cover_i;
    if (c) return `https://covers.openlibrary.org/b/id/${c}-L.jpg`;
  } catch {}
  try {
    const q = encodeURIComponent(`intitle:"${title}" inauthor:"${author}"`);
    const j = await (await get(`https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=1`)).json();
    const t = j.items?.[0]?.volumeInfo?.imageLinks?.thumbnail;
    if (t) return t.replace('http://', 'https://').replace('zoom=1', 'zoom=2').replace('&edge=curl', '');
  } catch {}
  return null;
}
async function loadBooks() {
  const data = readJson('books.json');
  const prev = new Map((state.books?.books || []).map((b) => [b.title, b.cover]));
  for (const b of data.books) {           // sequential: the free cover APIs rate-limit bursts
    b.cover = (await fetchCover(b)) || prev.get(b.title) || null;
  }
  return data;
}

// ---------- Refresh ----------
async function settle(items, fn) {
  const out = await Promise.allSettled(items.map(fn));
  out.forEach((r, i) => r.status === 'rejected' && console.warn('  ! failed:', items[i].name || items[i].title, '-', r.reason.message));
  return out.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

let inflight = null;
const refresh = () => (inflight ||= doRefresh().finally(() => { inflight = null; }));
async function doRefresh() {
  state.refreshing = true;
  console.log(`[${new Date().toLocaleString()}] refreshing…`);
  try {
    const cfg = readJson('config.json');
    const [chans, must, books] = await Promise.all([
      settle(cfg.channels, fetchChannel),
      settle(cfg.mustWatch, fetchMustWatch),
      loadBooks().catch((e) => { console.warn('books failed', e.message); return state.books; }),
    ]);
    if (chans.length) {
      state.channels = chans.map((c) => c.channel);
      state.videos = chans.flatMap((c) => c.videos).sort((a, b) => new Date(b.published) - new Date(a.published));
    }
    if (must.length) state.mustWatch = must;
    if (books) state.books = books;
    state.updatedAt = new Date().toISOString();
    state.error = null;
    try { const { refreshing, ...snap } = state; await store.set('state', JSON.stringify(snap)); } catch (e) { console.warn('snapshot save failed', e.message); }
    console.log(`  ok: ${state.videos.length} videos, ${state.mustWatch.length} picks, ${state.books?.books.length ?? 0} books`);
  } catch (e) {
    state.error = e.message;
    console.error('refresh failed', e);
  } finally {
    state.refreshing = false;
  }
}

function scheduleDaily() {
  const hour = readJson('config.json').refreshHourLocal ?? 12;
  const next = new Date();
  next.setHours(hour, 0, 0, 0);
  if (next <= new Date()) next.setDate(next.getDate() + 1);
  console.log(`next daily refresh: ${next.toLocaleString()}`);
  setTimeout(async () => { await refresh(); scheduleDaily(); }, next - new Date());
}


// ---------- Auth (password login + long-lived signed cookie) ----------
const PIN = process.env.METUBE_PIN || '';
const SECRET = process.env.SESSION_SECRET || '';
const REFRESH_KEY = process.env.REFRESH_KEY || '';
const CRON_SECRET = process.env.CRON_SECRET || ''; // Vercel Cron sends this as 'Authorization: Bearer ...'
const AUTH_ON = !!PIN;
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const makeToken = () => { const exp = Date.now() + 365 * 864e5; return `${exp}.${sign(String(exp))}`; };
const validToken = (t) => { if (!t) return false; const [exp, sig] = t.split('.'); return !!sig && Number(exp) > Date.now() && safeEq(sig, sign(exp)); };
const parseCookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
const isAuthed = (req) => !AUTH_ON || validToken(parseCookies(req).mt);
const ipOf = (req) => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
const WINDOW = 15 * 60e3;
const failsByIp = new Map(); let failsAll = [];
function locked(ip) {
  const now = Date.now();
  failsAll = failsAll.filter((t) => now - t < WINDOW);
  const f = (failsByIp.get(ip) || []).filter((t) => now - t < WINDOW); failsByIp.set(ip, f);
  return f.length >= 5 || failsAll.length >= 30;
}
const loginPage = (msg = '') => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="theme-color" content="#0f0f0f"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><title>MeTube</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f0f0f;color:#f1f1f1;font:16px -apple-system,sans-serif}form{width:min(320px,86vw);text-align:center}
svg{margin-bottom:8px}h1{margin:0 0 24px;letter-spacing:-1px}input,button{width:100%;height:46px;border-radius:23px;border:1px solid #303030;font-size:17px;padding:0 18px;box-sizing:border-box;margin-bottom:12px;text-align:center}
input{background:#121212;color:#fff}button{background:#f1f1f1;color:#0f0f0f;font-weight:600;border:0}p{color:#f66;min-height:20px;margin:0 0 8px;font-size:14px}</style></head><body>
<form method="post" action="/login"><svg viewBox="0 0 28 20" width="56" height="40"><rect width="28" height="20" rx="5" fill="#f03"/><path d="M11 5.5v9l8-4.5z" fill="#fff"/></svg><h1>MeTube</h1>
<p>${msg}</p><input type="password" name="pw" placeholder="Password" autocomplete="current-password" autofocus required><button>Enter</button></form></body></html>`;

// ---------- Watch history ----------
// Writes are queued so quick successive saves can't overwrite each other.
let historyQueue = Promise.resolve();
function updateHistory(body) {
  const job = historyQueue.then(async () => {
    const history = await readHistory();
    let v; try { v = JSON.parse(body); } catch { return history; }
    if (!/^[\w-]{11}$/.test(v?.id)) return history;
    const old = history.find((h) => h.id === v.id);
    const secs = (n, fallback = 0) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback);
    const next = [{
      id: v.id,
      title: String(v.title || old?.title || '').slice(0, 200),
      channel: String(v.channel || old?.channel || '').slice(0, 100),
      thumb: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
      watchedAt: new Date().toISOString(),
      position: secs(v.position, old?.position),   // where playback stopped, in seconds
      duration: secs(v.duration, old?.duration),
    }, ...history.filter((h) => h.id !== v.id)].slice(0, 300);
    await store.set('history', JSON.stringify(next));
    return next;
  });
  historyQueue = job.catch(() => {});
  return job;
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
};
const PUBLIC = new Set(['/login', '/healthz', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png']);
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const readBody = (req, max = 4096) => new Promise((ok) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > max) req.destroy(); }); req.on('end', () => ok(b)); req.on('error', () => ok('')); });

let ready = (async () => {            // load last snapshot so cold starts are instant
  try { const snap = JSON.parse((await store.get('state')) || 'null'); if (snap) Object.assign(state, snap); } catch (e) { console.warn('no snapshot', e.message); }
})();
const stale = () => !state.updatedAt || Date.now() - new Date(state.updatedAt) > 30 * 3600e3;
let lastManualRefresh = 0;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/healthz') return json(res, 200, { ok: true });

    // scheduler / manual refresh
    if (p === '/api/refresh' && (req.method === 'POST' || req.method === 'GET')) {
      const keyOk = (REFRESH_KEY && safeEq(req.headers['x-refresh-key'] || '', REFRESH_KEY))
        || (CRON_SECRET && safeEq(req.headers.authorization || '', `Bearer ${CRON_SECRET}`));
      if (req.method === 'GET' && !keyOk) return json(res, 401, { error: 'auth' });
      if (!keyOk) {
        if (!isAuthed(req)) return json(res, 401, { error: 'auth' });
        if (Date.now() - lastManualRefresh < 60000) return json(res, 429, { error: 'too soon' });
        lastManualRefresh = Date.now();
      }
      await ready; await refresh();
      return json(res, 200, { ok: true, updatedAt: state.updatedAt });
    }

    if (p === '/login') {
      if (!AUTH_ON) { res.writeHead(302, { Location: '/' }); return res.end(); }
      if (req.method === 'POST') {
        const ip = ipOf(req);
        if (locked(ip)) { res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(loginPage('Too many attempts. Try again in 15 minutes.')); }
        const pw = new URLSearchParams(await readBody(req)).get('pw') || '';
        if (safeEq(pw, PIN)) {
          const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
          res.writeHead(303, { Location: '/', 'Set-Cookie': `mt=${makeToken()}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}` });
          return res.end();
        }
        failsAll.push(Date.now()); failsByIp.set(ip, [...(failsByIp.get(ip) || []), Date.now()]);
        await new Promise((r) => setTimeout(r, 1000));
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(loginPage('Wrong password.'));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(loginPage());
    }

    if (!PUBLIC.has(p) && !isAuthed(req)) {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'auth' });
      res.writeHead(302, { Location: '/login' }); return res.end();
    }

    if (p === '/api/history') {
      if (req.method === 'POST') return json(res, 200, await updateHistory(await readBody(req)));
      if (req.method === 'DELETE') { await store.set('history', '[]'); return json(res, 200, []); }
      return json(res, 200, await readHistory());
    }
    if (p === '/api/data') {
      await ready;
      if (stale()) await refresh();
      return json(res, 200, state);
    }

    const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    const file = path.join(__dirname, 'public', rel);
    if (!file.startsWith(path.join(__dirname, 'public') + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    console.error('request failed', e);
    if (!res.headersSent) json(res, 500, { error: 'server error' });
  }
});

if (!ON_VERCEL) server.listen(PORT, '0.0.0.0', async () => {
  console.log('\nMeTube is running' + (AUTH_ON ? ' (password protected)' : '') + ':');
  console.log(`  Mac:    http://localhost:${PORT}`);
  if (!ON_CLOUD && !ON_VERCEL) for (const addrs of Object.values(os.networkInterfaces()))
    for (const a of addrs) if (a.family === 'IPv4' && !a.internal) console.log(`  iPhone: http://${a.address}:${PORT}   (same Wi-Fi)`);
  console.log('');
  if (!ON_CLOUD && !REDIS_URL) { await ready; if (stale()) refresh(); scheduleDaily(); }  // on Cloud Run, Cloud Scheduler triggers refreshes
});

export default (req, res) => server.emit('request', req, res);  // entry point for Vercel (api/index.js)
