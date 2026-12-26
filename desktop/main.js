const { app, BrowserWindow, ipcMain, protocol, net, shell, dialog, Menu, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { resolveKodik, isAdUrl, ensureHttpsUrl, UA } = require('./kodik');

const APP_SCHEME = 'app';
const APP_HOST = 'aniverse';
const APP_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;
const APP_ROOT = path.join(__dirname, 'app');
const VIDEO_EXT = new Set(['.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.ts']);

let mainWindow = null;
let localServer = null;
let localPort = 0;
const mediaToken = crypto.randomBytes(12).toString('hex');
const ftorPending = new Map();
let ftorCleanStats = { cleaned: 0, removedVast: 0, removedReserve: 0, removedScript: 0, failed: 0, blocked: 0 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitDrain(stream) {
  return new Promise((resolve, reject) => {
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const cleanup = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
]);

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.platform === 'win32') app.setAppUserModelId('ru.aniverse.desktop');

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}
function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
function writeConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(config, null, 2));
  } catch {}
}
let config = {};

function defaultLibraryDir() {
  return path.join(app.getPath('documents'), 'Aniverse', 'downloads');
}
function libraryDir() {
  return path.resolve(config.libraryDir || defaultLibraryDir());
}
async function ensureLibraryDir() {
  const dir = libraryDir();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

function mimeFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.avi') return 'video/x-msvideo';
  if (ext === '.ts') return 'video/mp2t';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.json') return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

// Content-Security-Policy for the desktop shell (app://). Inline script/style is
// still needed because the core is a single self-contained HTML file; everything
// else is locked to the app itself, the catalogue/player/kinobox hosts and HTTPS.
// object-src/base-uri/form-action are 'none' so injected markup cannot load plugins
// or redirect forms, and frame-ancestors blocks the shell from being embedded.
const APP_CSP = [
  "default-src 'self' app:",
  "script-src 'self' app: 'unsafe-inline' blob: https://gimobrimo.cfd https://gimobrimo.lol",
  "worker-src 'self' app: blob:",
  "style-src 'self' app: 'unsafe-inline' https://gimobrimo.cfd https://gimobrimo.lol",
  "img-src 'self' app: data: blob: https:",
  "media-src 'self' app: data: blob: https: http://127.0.0.1:* http://localhost:*",
  "font-src 'self' app: data: https:",
  "connect-src 'self' app: https: http://127.0.0.1:* http://localhost:* ws: wss:",
  "frame-src https: http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ');

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== APP_HOST) return new Response('Not Found', { status: 404 });
      let rel = decodeURIComponent(url.pathname || '/');
      if (rel === '/' || rel === '') rel = '/index.html';
      const target = path.normalize(path.join(APP_ROOT, rel));
      if (target !== APP_ROOT && !target.startsWith(APP_ROOT + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const res = await net.fetch(pathToFileURL(target).toString());
      const headers = new Headers(res.headers);
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Referrer-Policy', 'no-referrer');
      if (/\.html?$/i.test(target)) headers.set('Content-Security-Policy', APP_CSP);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    } catch {
      return new Response('Error', { status: 500 });
    }
  });
}

function corsHeaders(origin, reqHeaders) {
  const requested = reqHeaders && (reqHeaders['access-control-request-headers'] || reqHeaders['Access-Control-Request-Headers']);
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': requested || 'x-requested-with, content-type, accept, origin, referer, user-agent',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
    'Access-Control-Allow-Private-Network': 'true',
    'Vary': 'Origin'
  };
}

async function cleanKodikFtor(job, requestHeaders) {
  const resp = await fetch(job.url, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Origin': 'https://kodikplayer.com',
      'Referer': job.referer || 'https://kodikplayer.com/'
    },
    body: job.body
  });
  const text = await resp.text();
  let out = text;
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object') {
      if (data.vast) { ftorCleanStats.removedVast++; delete data.vast; }
      if (data.reserve_vast) { ftorCleanStats.removedReserve++; delete data.reserve_vast; }
      if (data.advert_script) { ftorCleanStats.removedScript++; delete data.advert_script; }
      ftorCleanStats.cleaned++;
      out = JSON.stringify(data);
    }
  } catch {}
  return { status: resp.status, body: out };
}

function startLocalServer() {
  return new Promise((resolve) => {
    localServer = http.createServer(async (req, res) => {
      try {
        const hostHeader = String(req.headers.host || '');
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        const origin = req.headers.origin || '*';
        const cors = corsHeaders(origin, req.headers);
        if (process.env.ANIVERSE_SMOKE === '1') console.log('SRV ' + req.method + ' ' + reqUrl.pathname.slice(0, 46) + ' origin=' + String(req.headers.origin || '') + ' acrh=' + String(req.headers['access-control-request-headers'] || '') + ' pna=' + String(req.headers['access-control-request-private-network'] || '') + ' mode=' + String(req.headers['sec-fetch-mode'] || ''));
        if (req.method === 'OPTIONS') {
          res.writeHead(204, cors);
          res.end();
          return;
        }
        if (reqUrl.pathname.startsWith('/ftor/')) {
          const id = reqUrl.pathname.slice('/ftor/'.length);
          const job = ftorPending.get(id);
          ftorPending.delete(id);
          const headers = { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
          if (!job) {
            res.writeHead(410, headers);
            res.end(JSON.stringify({ error: 'ftor_job_expired' }));
            return;
          }
          try {
            const cleaned = await cleanKodikFtor(job, req.headers);
            if (process.env.ANIVERSE_SMOKE === '1') console.log('SRV_FTOR job=' + !!job + ' status=' + cleaned.status + ' len=' + cleaned.body.length + ' prefix=' + cleaned.body.slice(0, 90).replace(/\s+/g, ' '));
            res.writeHead(cleaned.status, headers);
            res.end(cleaned.body);
          } catch (e) {
            ftorCleanStats.failed++;
            if (process.env.ANIVERSE_SMOKE === '1') console.log('SRV_FTOR_ERR ' + (e && e.message ? e.message : e));
            res.writeHead(502, headers);
            res.end(JSON.stringify({ error: 'ftor_proxy_failed' }));
          }
          return;
        }
        if (reqUrl.pathname.startsWith(`/media/${mediaToken}/`)) {
          const encoded = reqUrl.pathname.slice(`/media/${mediaToken}/`.length);
          const rel = encoded.split('/').map(decodeURIComponent).join(path.sep);
          const root = await ensureLibraryDir();
          const target = path.normalize(path.join(root, rel));
          if (!target.startsWith(root + path.sep)) {
            res.writeHead(403);
            res.end('Forbidden');
            return;
          }
          let stat;
          try { stat = await fsp.stat(target); } catch { res.writeHead(404); res.end('Not Found'); return; }
          if (!stat.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
          const baseHeaders = {
            'Content-Type': mimeFor(target),
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          };
          const range = req.headers.range;
          if (range) {
            const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
            if (m) {
              let start = m[1] === '' ? null : Number(m[1]);
              let end = m[2] === '' ? null : Number(m[2]);
              if (start === null && end !== null) { start = Math.max(0, stat.size - end); end = stat.size - 1; }
              if (start === null) start = 0;
              if (end === null || end >= stat.size) end = stat.size - 1;
              if (start > end || start >= stat.size) {
                res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
                res.end();
                return;
              }
              res.writeHead(206, {
                ...baseHeaders,
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Content-Length': String(end - start + 1)
              });
              if (req.method === 'HEAD') { res.end(); return; }
              const stream = fs.createReadStream(target, { start, end });
              stream.on('error', () => { try { res.destroy(); } catch {} });
              stream.pipe(res);
              return;
            }
          }
          res.writeHead(200, { ...baseHeaders, 'Content-Length': String(stat.size) });
          if (req.method === 'HEAD') { res.end(); return; }
          if (process.env.ANIVERSE_SMOKE === '1') console.log('SRV_MEDIA_SEND ' + rel + ' size=' + stat.size);
          const stream = fs.createReadStream(target);
          stream.on('error', (e) => { if (process.env.ANIVERSE_SMOKE === '1') console.log('SRV_MEDIA_ERR ' + rel + ' ' + (e && e.message)); try { res.destroy(); } catch {} });
          stream.pipe(res);
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
      } catch (e) {
        try { res.writeHead(500); res.end('Error'); } catch {}
      }
    });
    localServer.on('error', () => resolve(0));
    localServer.listen(0, '127.0.0.1', () => {
      try { localPort = localServer.address().port; } catch { localPort = 0; }
      resolve(localPort);
    });
  });
}

function parseVersionParts(value) {
  return String(value || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => {
    const num = parseInt(n, 10);
    return Number.isFinite(num) ? num : 0;
  });
}
function compareVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function localChangelogNotes(version) {
  try {
    const dir = app.isPackaged ? process.resourcesPath : __dirname;
    const candidates = [
      path.join(dir, 'CHANGELOG.md'),
      path.join(dir, 'app.asar', 'CHANGELOG.md'),
      path.join(dir, 'app', 'CHANGELOG.md'),
      path.join(dir, '..', 'CHANGELOG.md'),
      path.join(__dirname, 'CHANGELOG.md')
    ];
    let raw = '';
    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
        if (/^#\s+/m.test(text)) { raw = text; break; }
      } catch {}
    }
    if (!raw) return '';
    // Split the changelog into "# Aniverse X.Y.Z" sections so we can show exactly
    // the notes for a requested version, or every newer section when the app
    // skipped a few releases.
    const sections = [];
    let cur = null;
    for (const line of raw.split('\n')) {
      const m = /^#\s+(.+)$/.exec(line);
      if (m) {
        const title = m[1].trim();
        cur = { ver: (/(\d+\.\d+\.\d+)/.exec(title) || [])[1] || '', lines: [] };
        sections.push(cur);
      } else if (cur) {
        cur.lines.push(line);
      }
    }
    const clean = (sec) => sec.lines.join('\n').replace(/^([-*])\s+/gm, '• ').trim();
    if (!sections.length) return '';
    const want = String(version || '').trim().replace(/^v/i, '');
    if (want) {
      const exact = sections.find((s) => s.ver === want);
      if (exact) return clean(exact);
      const newer = sections.filter((s) => s.ver && compareVersions(s.ver, want) > 0);
      if (newer.length) return newer.map(clean).filter(Boolean).join('\n\n');
    }
    return clean(sections[0]);
  } catch {}
  return '';
}

async function fetchLatestReleaseViaRedirect() {
  // GitHub's anonymous REST API allows only 60 requests per hour per IP, and shared
  // connections (CGNAT, VPN, WARP) hit that limit quickly with HTTP 403/429.
  // The regular releases/latest page is not rate-limited: it answers with a 302 to
  // /releases/tag/<tag>, from which the asset URLs can be built deterministically.
  const latestUrl = 'https://github.com/NAME-studio/aniverse/releases/latest';
  const ua = 'Aniverse/' + app.getVersion();
  let location = '';
  try {
    location = await new Promise((resolve, reject) => {
      const https = require('https');
      const req = https.get(latestUrl, {
        headers: { 'User-Agent': ua, 'Accept': 'text/html', 'Connection': 'close' },
        timeout: 8000
      }, (r) => {
        const loc = r.headers && r.headers.location ? String(r.headers.location) : '';
        r.resume();
        resolve(loc);
      });
      req.on('timeout', () => { req.destroy(new Error('timeout')); });
      req.on('error', reject);
    });
  } catch {}
  if (!location) {
    try {
      const res = await fetch(latestUrl, { redirect: 'manual', headers: { 'User-Agent': ua, 'Accept': 'text/html' } });
      location = (res.headers && res.headers.get('location')) || '';
    } catch {}
  }
  if (!location) return { ok: false, error: 'redirect_unavailable' };
  let abs = location;
  try { abs = new URL(location, latestUrl).href; } catch {}
  const m = /\/releases\/tag\/([^/?#]+)/i.exec(abs);
  const tag = m ? decodeURIComponent(m[1]) : '';
  const version = tag.replace(/^v/i, '');
  if (!tag || !/^\d+(?:\.\d+)+/.test(version)) return { ok: false, error: 'redirect_no_tag' };
  const base = 'https://github.com/NAME-studio/aniverse/releases/download/' + encodeURIComponent(tag) + '/';
  const assets = [
    { name: 'Aniverse-Setup-' + version + '.exe', url: base + 'Aniverse-Setup-' + version + '.exe', size: 0, contentType: 'application/octet-stream' },
    { name: 'Aniverse-Portable-' + version + '.exe', url: base + 'Aniverse-Portable-' + version + '.exe', size: 0, contentType: 'application/octet-stream' }
  ];
  const notes = localChangelogNotes(version) || localChangelogNotes(app.getVersion());
  return {
    ok: true,
    version,
    tag,
    name: 'Aniverse ' + version,
    notes,
    publishedAt: '',
    htmlUrl: 'https://github.com/NAME-studio/aniverse/releases/tag/' + encodeURIComponent(tag),
    assets,
    viaRedirect: true
  };
}

async function fetchLatestRelease() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let failError = '';
  try {
    const res = await fetch('https://api.github.com/repos/NAME-studio/aniverse/releases/latest', {
      headers: {
        'User-Agent': 'Aniverse/' + app.getVersion(),
        'Accept': 'application/vnd.github+json'
      },
      signal: ctrl.signal
    }).catch(async () => {
      const https = require('https');
      return await new Promise((resolve, reject) => {
        const req = https.get('https://api.github.com/repos/NAME-studio/aniverse/releases/latest', {
          headers: { 'User-Agent': 'Aniverse/' + app.getVersion(), 'Accept': 'application/vnd.github+json', 'Connection': 'close' },
          timeout: 8000
        }, (r) => {
          const chunks = [];
          r.on('data', (d) => chunks.push(d));
          r.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: r.statusCode,
              ok: r.statusCode >= 200 && r.statusCode < 300,
              json: async () => JSON.parse(body)
            });
          });
          r.on('error', reject);
        });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', reject);
        ctrl.signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
      });
    });
    if (res.status === 404) {
      const localNotes = localChangelogNotes(app.getVersion());
      return { ok: true, version: app.getVersion(), tag: '', name: '', notes: localNotes, publishedAt: '', htmlUrl: 'https://github.com/NAME-studio/aniverse/releases', assets: [], local: true };
    }
    if (!res.ok) {
      failError = 'http_' + res.status;
    } else {
      try {
        const j = await res.json();
        const tag = String(j.tag_name || '').trim();
        const version = tag.replace(/^v/i, '');
        const assets = Array.isArray(j.assets) ? j.assets.map((a) => ({
          name: String(a.name || ''),
          url: String(a.browser_download_url || ''),
          size: Number(a.size) || 0,
          contentType: String(a.content_type || '')
        })).filter((a) => a.url) : [];
        let notes = String(j.body || '');
        if (!notes.trim()) notes = localChangelogNotes(version || app.getVersion());
        return {
          ok: true,
          version: version || app.getVersion(),
          tag,
          name: String(j.name || ('Aniverse ' + version)),
          notes,
          publishedAt: String(j.published_at || ''),
          htmlUrl: String(j.html_url || ''),
          assets
        };
      } catch (e) {
        failError = 'bad_response';
      }
    }
  } catch (e) {
    failError = e && (e.name === 'AbortError' || /timeout|aborted/i.test(String(e.message || ''))) ? 'timeout' : 'network';
  } finally {
    clearTimeout(timer);
  }
  // API failed (403/429 rate limit, 5xx, timeout, bad JSON): fall back to the redirect.
  const viaRedirect = await fetchLatestReleaseViaRedirect();
  if (viaRedirect.ok) return viaRedirect;
  return { ok: false, error: failError || viaRedirect.error || 'network' };
}

const smokeNet = [];
function setupWebRequest() {
  const ses = session.defaultSession;
  // Security baseline for store distribution: the renderer never needs camera,
  // microphone, geolocation, notifications, MIDI, USB/serial or HID access.
  try {
    const allowed = new Set(['fullscreen', 'clipboard-sanitized-write']);
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  } catch {}
  if (process.env.ANIVERSE_SMOKE === '1') {
    ses.webRequest.onCompleted({ urls: ['<all_urls>'] }, (details) => {
      const u = String(details.url || '');
      if (/^https?:/i.test(u) && !/\/(thumb|sprite)|\/favicon|\.(png|jpe?g|webp|svg|ico|woff2?|css)(\?|$)/i.test(u) && smokeNet.length < 250) smokeNet.push(`${details.statusCode} ${details.method} ${u.slice(0, 170)}`);
    });
  }
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    let done = false;
    const finish = (arg) => { if (done) return; done = true; callback(arg); };
    try {
      const url = details.url || '';
      if (!/^https?:/i.test(url)) { finish({}); return; }
      if (isAdUrl(url)) { ftorCleanStats.blocked++; finish({ cancel: true }); return; }
      if (details.method === 'POST' && /^https?:\/\/([^/]+\.)?kodikplayer\.com\/ftor(\?|$)/i.test(url)) {
        let body = '';
        try {
          const chunks = details.uploadData || [];
          const parts = [];
          for (const chunk of chunks) {
            if (chunk && chunk.bytes) parts.push(Buffer.from(chunk.bytes));
          }
          body = Buffer.concat(parts).toString('utf8');
        } catch {}
        if (!body) { finish({}); return; }
        const id = crypto.randomBytes(10).toString('hex');
        ftorPending.set(id, {
          url,
          body,
          origin: 'https://kodikplayer.com',
          referer: (details.frame && details.frame.url) || 'https://kodikplayer.com/',
          at: Date.now()
        });
        if (ftorPending.size > 60) {
          const oldest = [...ftorPending.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, ftorPending.size - 40);
          for (const [k] of oldest) ftorPending.delete(k);
        }
        if (localPort) finish({ redirectURL: `http://127.0.0.1:${localPort}/ftor/${id}` });
        else finish({});
        return;
      }
      finish({});
    } catch {
      finish({});
    }
  });
}

function safeName(input, max = 90) {
  let s = String(input || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/[. ]+$/g, '');
  if (!s) s = 'Без названия';
  if (s.length > max) s = s.slice(0, max).trim();
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = '_' + s;
  return s;
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const parts = h.split('.').map((n) => Number(n));
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
  }
  return false;
}
function isPublicHttpUrl(value, httpsOnly = true) {
  try {
    const u = new URL(String(value || ''));
    if (!/^https?:$/.test(u.protocol)) return false;
    if (httpsOnly && u.protocol !== 'https:') return false;
    if (isPrivateHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function readMeta(metaPath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await fsp.readFile(metaPath, 'utf8');
      const m = JSON.parse(raw);
      if (m && typeof m === 'object') return m;
      return { items: [] };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { items: [] };
      await sleep(120);
    }
  }
  return { items: [] };
}

const metaLocks = new Map();
function withMetaLock(key, fn) {
  const prev = metaLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const next = run.catch(() => {});
  metaLocks.set(key, next);
  next.then(() => { if (metaLocks.get(key) === next) metaLocks.delete(key); });
  return run;
}

async function writeMetaAtomic(metaPath, meta) {
  const tmp = metaPath + '.tmp-' + process.pid + '-' + Date.now().toString(36);
  await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), 'utf8');
  try { if (fs.existsSync(metaPath)) await fsp.unlink(metaPath); } catch {}
  await fsp.rename(tmp, metaPath);
}
async function writeMeta(metaPath, meta) {
  await writeMetaAtomic(metaPath, meta);
}

function isValidImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 500 || buf.length > 15 * 1024 * 1024) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return buf.lastIndexOf(Buffer.from([0xff, 0xd9])) > buf.length - 64;
  }
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return buf.slice(-12).includes(Buffer.from('IEND'));
  }
  if (buf.length > 6 && buf.slice(0, 6).toString('ascii') === 'GIF89a') return buf[buf.length - 1] === 0x3b;
  if (buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return buf.readUInt32LE(4) <= buf.length - 8;
  }
  return false;
}

function coverFilePath(url, target) {
  if (url) return target;
  return '';
}

async function ensureValidCover(url, target, force) {
  try {
    if (!force && fs.existsSync(target)) {
      const buf = await fsp.readFile(target);
      if (isValidImageBuffer(buf)) return true;
    }
  } catch {}
  return downloadCover(url, target, force);
}

async function downloadCover(url, target, force, media) {
  const meta = media && typeof media === 'object' ? media : null;
  const rawUrl = String(url || '').trim();
  const idMal = meta ? (Number(meta.idMal) || (meta.isShikimori ? Number(meta.id) : 0) || 0) : 0;
  if (!rawUrl && !idMal) return false;
  if (!force && await ensureValidCoverExists(target) === 'ok') return true;
  const candidates = [];
  const add = (u) => { if (u && !candidates.includes(u)) candidates.push(u); };
  if (rawUrl && isPublicHttpUrl(rawUrl, false)) {
    try {
      const u = new URL(rawUrl);
      const direct = rawUrl.replace(/^http:\/\//i, 'https://');
      const proxy = /weserv\.nl$/i.test(u.hostname) ? '' : 'https://images.weserv.nl/?url=' + encodeURIComponent('https://' + u.hostname + u.pathname + u.search);
      if (/shikimori\./i.test(u.hostname) && proxy) {
        add(proxy); add(direct);
      } else {
        add(direct);
        if (proxy && !/anilistcdn\.media|s4\.anilist\.co/i.test(u.hostname)) add(proxy);
      }
    } catch {
      add(rawUrl.replace(/^http:\/\//i, 'https://'));
    }
  } else if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    add(rawUrl.replace(/^http:\/\//i, 'https://'));
  }
  if (idMal > 0) {
    add('https://images.weserv.nl/?url=' + encodeURIComponent('shikimori.one/system/animes/original/' + idMal + '.jpg'));
  }
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 7000);
        let res;
        try {
          res = await fetch(candidate + (attempt ? (candidate.includes('?') ? '&' : '?') + 'r=' + attempt : ''), {
            headers: { 'User-Agent': UA, 'Accept': 'image/*', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' },
            signal: ctrl.signal,
            redirect: 'follow'
          });
        } finally {
          clearTimeout(timer);
        }
        if (res.status >= 500 || res.status === 429) { if (attempt === 0) { await sleep(350); continue; } continue; }
        if (!res.ok) break;
        const ct = String(res.headers.get('content-type') || '');
        if (ct && !/^image\//i.test(ct)) break;
        const expected = Number(res.headers.get('content-length')) || 0;
        if (expected > 15 * 1024 * 1024) break;
        const buf = Buffer.from(await res.arrayBuffer());
        if (expected > 0 && buf.length < expected) { if (attempt === 0) continue; break; }
        if (!isValidImageBuffer(buf)) break;
        const part = target + '.part-' + process.pid + '-' + Date.now().toString(36);
        await fsp.writeFile(part, buf);
        try {
          for (let renameTry = 0; renameTry < 4; renameTry++) {
            try { if (fs.existsSync(target)) await fsp.unlink(target); } catch {}
            try { await fsp.rename(part, target); break; } catch (e) {
              if (renameTry === 3) { await fsp.unlink(part).catch(() => {}); throw e; }
              await sleep(150);
            }
          }
        } catch {}
        return true;
      } catch (e) {
        if (attempt === 0 && !(e && e.name === 'AbortError')) { await sleep(250); continue; }
      }
    }
  }
  return false;
}

async function ensureValidCoverExists(target) {
  try {
    if (!fs.existsSync(target)) return 'missing';
    const buf = await fsp.readFile(target);
    return isValidImageBuffer(buf) ? 'ok' : 'bad';
  } catch {
    return 'missing';
  }
}

async function downloadUrlToFile(url, target, opts = {}) {
  const smokeLocal = process.env.ANIVERSE_SMOKE === '1' && process.env.ANIVERSE_FAKE_MP4 && url === process.env.ANIVERSE_FAKE_MP4;
  if (smokeLocal) { await fsp.mkdir(path.dirname(target), { recursive: true }); const partPath = target + '.part'; await fsp.copyFile(new URL(url).pathname.replace(/^\/([A-Za-z]:)/, ''), partPath); const sz = (await fsp.stat(partPath)).size; try { if (fs.existsSync(target)) await fsp.unlink(target); } catch {} await fsp.rename(partPath, target); if (opts.onProgress) opts.onProgress(sz, sz); return sz; }
  if (!smokeLocal && !isPublicHttpUrl(url, false)) throw new Error('bad_url');
  const ctrl = opts.ctrl;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://kodikplayer.com/' },
    signal: ctrl ? ctrl.signal : undefined,
    redirect: 'follow'
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const total = Number(res.headers.get('content-length')) || 0;
  const part = target + '.part';
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const out = fs.createWriteStream(part);
  let streamError = null;
  out.on('error', (e) => { streamError = e; });
  let loaded = 0;
  let lastEmit = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      let idleTimer = null;
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise((_, reject) => { idleTimer = setTimeout(() => reject(new Error('stalled')), 30000); })
      ]).finally(() => { if (idleTimer) clearTimeout(idleTimer); });
      if (done) break;
      if (streamError) throw streamError;
      loaded += value.byteLength;
      if (!out.write(Buffer.from(value))) await waitDrain(out);
      if (opts.onProgress) {
        const now = Date.now();
        if (now - lastEmit >= 250) { lastEmit = now; opts.onProgress(loaded, total || opts.expectedSize || 0); }
      }
    }
  } catch (e) {
    try { out.destroy(); } catch {}
    try { await reader.cancel(); } catch {}
    try { await fsp.unlink(part); } catch {}
    throw e;
  }
  if (streamError) { try { out.destroy(); } catch {} try { await fsp.unlink(part); } catch {} throw streamError; }
  if (total > 0 && loaded !== total) {
    try { out.destroy(); } catch {}
    try { await fsp.unlink(part); } catch {}
    throw new Error('incomplete');
  }
  await new Promise((resolve, reject) => {
    if (streamError) { reject(streamError); return; }
    out.once('error', reject);
    out.end(() => resolve());
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    try { if (fs.existsSync(target)) await fsp.unlink(target); } catch {}
    try { await fsp.rename(part, target); break; } catch (e) {
      if (attempt === 3) throw e;
      await sleep(200);
    }
  }
  if (opts.onProgress) opts.onProgress(loaded, total || loaded);
  return loaded;
}

function absoluteUrl(base, rel) {
  try { return new URL(rel, base).toString(); } catch { return rel; }
}

function hlsIsEncrypted(lines) {
  return (lines || []).some((l) => /^#EXT-X-KEY:/.test(l) && /METHOD=(?!NONE\b)/.test(l));
}

function pickHlsVariant(lines, baseUrl) {
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number((/(?:^|[:,])BANDWIDTH=(\d+)/.exec(lines[i]) || [])[1]) || 0;
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].startsWith('#')) continue;
      uri = lines[j];
      break;
    }
    if (uri) variants.push({ bw, url: absoluteUrl(baseUrl, uri) });
  }
  if (!variants.length) return null;
  variants.sort((a, b) => a.bw - b.bw);
  return variants[Math.floor((variants.length - 1) / 2)] || variants[0];
}

async function downloadHlsToFile(hlsUrl, target, opts = {}) {
  if (!isPublicHttpUrl(hlsUrl, false)) throw new Error('bad_url');
  const ctrl = opts.ctrl;
  const headers = { 'User-Agent': UA, 'Referer': 'https://kodikplayer.com/' };
  const playlistRes = await fetch(hlsUrl, { headers, signal: ctrl ? ctrl.signal : undefined, redirect: 'follow' });
  if (!playlistRes.ok) throw new Error('HLS HTTP ' + playlistRes.status);
  const finalPlaylistUrl = playlistRes.url || hlsUrl;
  const playlistText = await playlistRes.text();
  const lines = playlistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (hlsIsEncrypted(lines)) throw new Error('HLS stream is encrypted');
  let mediaLines = lines;
  let baseUrl = finalPlaylistUrl;
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const picked = pickHlsVariant(lines, finalPlaylistUrl);
    if (!picked) throw new Error('HLS master playlist without variants');
    const vr = await fetch(picked.url, { headers, signal: ctrl ? ctrl.signal : undefined, redirect: 'follow' });
    if (!vr.ok) throw new Error('HLS HTTP ' + vr.status);
    baseUrl = vr.url || picked.url;
    mediaLines = (await vr.text()).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (hlsIsEncrypted(mediaLines)) throw new Error('HLS stream is encrypted');
  }
  if (mediaLines.some((l) => l.startsWith('#EXT-X-MAP:'))) throw new Error('fmp4_hls_unsupported');
  const segs = mediaLines.filter((l) => !l.startsWith('#'));
  if (!segs.length) throw new Error('HLS playlist has no segments');
  return downloadSegments(segs, baseUrl, target, opts);
}

async function downloadSegments(segments, baseUrl, target, opts = {}) {
  const ctrl = opts.ctrl;
  const headers = { 'User-Agent': UA, 'Referer': 'https://kodikplayer.com/' };
  const part = target + '.' + process.pid + '.' + Date.now().toString(36) + '.part';
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const out = fs.createWriteStream(part);
  let streamError = null;
  out.on('error', (e) => { streamError = e; });
  let loaded = 0;
  try {
    for (let i = 0; i < segments.length; i++) {
      if (ctrl && ctrl.signal.aborted) throw new Error('cancelled');
      if (streamError) throw streamError;
      const url = absoluteUrl(baseUrl, segments[i]);
      if (!isPublicHttpUrl(url, false)) throw new Error('bad_url');
      let ok = false;
      let lastErr = null;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          const r = await fetch(url, { headers, signal: ctrl ? ctrl.signal : undefined, redirect: 'follow' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer());
          loaded += buf.length;
          if (!out.write(buf)) await waitDrain(out);
          ok = true;
        } catch (e) {
          lastErr = e;
          if (e && e.name === 'AbortError') throw e;
          await sleep(350 * (attempt + 1));
        }
      }
      if (!ok) throw lastErr || new Error('segment failed');
      if (opts.onProgress) opts.onProgress(Math.round(((i + 1) / segments.length) * 100), 100, 'percent');
    }
  } catch (e) {
    try { out.destroy(); } catch {}
    try { await reader.cancel(); } catch {}
    try { await fsp.unlink(part); } catch {}
    throw e;
  }
  await new Promise((resolve, reject) => {
    if (streamError) { reject(streamError); return; }
    out.once('error', reject);
    out.end(() => resolve());
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    try { if (fs.existsSync(target)) await fsp.unlink(target); } catch {}
    try { await fsp.rename(part, target); break; } catch (e) {
      if (attempt === 3) throw e;
      await sleep(200);
    }
  }
  return loaded;
}

const downloads = new Map();
let activeDownloadCount = 0;
const dlTasks = new Map();
let lastUpdateFilePath = '';

function parseEpisodesInput(task) {
  if (task.isMovie) return [0];
  let list = task.episodes;
  if (typeof list === 'string') {
    const out = [];
    for (const part of list.split(',')) {
      const s = part.trim();
      if (!s) continue;
      const m = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(s);
      if (m) {
        let a = Number(m[1]);
        let b = Number(m[2]);
        if (a > b) [a, b] = [b, a];
        for (let i = a; i <= b && out.length < 300; i++) out.push(i);
      } else if (/^\d+$/.test(s)) out.push(Number(s));
    }
    list = out;
  }
  if (!Array.isArray(list)) return [1];
  const cleaned = [...new Set(list.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b);
  return cleaned.length ? cleaned.slice(0, 300) : [1];
}

function batchSignature(task) {
  const titleName = String(task.titleName || task.title || 'Аниме').trim() || 'Аниме';
  const isMovie = !!task.isMovie;
  const season = isMovie ? 0 : Math.max(1, Number(task.season) || 1);
  const episodes = parseEpisodesInput(task);
  return [safeName(titleName, 60).toLowerCase(), isMovie ? 'm' : 's' + season, episodes.join(',')].join('|');
}

function scheduleTaskCleanup(taskKey) {
  const timer = setTimeout(() => {
    const t = dlTasks.get(taskKey);
    if (t && !t.active) dlTasks.delete(taskKey);
  }, 15 * 60 * 1000);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

async function runDownloadBatch(task, send, log) {
  const trace = log || (() => {});
  trace('start');
  const episodes = parseEpisodesInput(task);
  const season = Math.max(1, Number(task.season) || 1);
  const titleName = String(task.titleName || task.title || 'Аниме').trim() || 'Аниме';
  const originalTitle = String(task.originalTitle || '').trim();
  const isMovie = !!task.isMovie;
  const total = isMovie ? 1 : episodes.length;
  const taskKey = `t${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const batchBase = { taskKey, titleName, total, season, isMovie };
  const taskState = { titleName, title: task.title || '', season, isMovie, total, done: 0, failed: 0, cancelled: false, startedAt: Date.now(), active: true, errors: [] };
  taskState.sig = task.sig || batchSignature(task);
  dlTasks.set(taskKey, taskState);
  send({ type: 'batch', state: 'registered', ...batchBase });
  send({ type: 'batch', state: 'start', ...batchBase });

  const allowed = Array.isArray(task.allowedSeasons) ? task.allowedSeasons.map((n) => Number(n)).filter((n) => n > 0) : [];
  let validationError = '';
  if (!isMovie && allowed.length && !allowed.includes(season)) validationError = 'season_not_found';
  const epsBySeason = task.episodesBySeason && typeof task.episodesBySeason === 'object' ? task.episodesBySeason : {};
  const maxEp = !isMovie ? Number(epsBySeason[season] || epsBySeason[String(season)] || 0) : 0;
  if (!validationError && !isMovie && maxEp && episodes.some((e) => e > maxEp)) validationError = 'episode_not_found';
  if (validationError) {
    taskState.failed = total;
    taskState.errors.push(validationError);
    taskState.active = false;
    send({ type: 'batch', state: 'finish', ...batchBase, done: 0, failed: total, cancelled: false, errors: [validationError] });
    scheduleTaskCleanup(taskKey);
    return;
  }

  const root = await ensureLibraryDir();
  const folderTitle = safeName(titleName, 60);
  const fileTitle = safeName(titleName, 40);
  const titleDir = path.join(root, folderTitle);
  const seasonDir = path.join(titleDir, isMovie ? 'Фильм' : `Сезон ${season}`);
  const metaPath = path.join(titleDir, 'aniverse.json');
  let coverAttempted = false;
  let coverPromise = null;
  try {
    if (task.coverUrl || (task.media && (Number(task.media.idMal) || Number(task.media.id)))) {
      coverAttempted = true;
      coverPromise = downloadCover(String(task.coverUrl || ''), path.join(titleDir, 'cover.jpg'), false, task.media || {}).catch(() => false);
    }
  } catch {}

  for (const ep of episodes) {
    if (taskState.cancelled) break;
    const jobKey = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const ctrl = new AbortController();
    const jobRef = { ctrl, titleName, season, episode: ep, isMovie, taskKey, startedAt: Date.now(), target: '' };
    downloads.set(jobKey, jobRef);
    const base = { jobId: jobKey, taskKey, titleName, season, episode: ep, isMovie };
    const episodeLabel = isMovie ? titleName : `Сезон ${season} · серия ${ep}`;
    let target = '';
    try {
      send({ ...base, type: 'stage', stage: 'resolve', message: `Поиск потока: ${episodeLabel}` });
      trace('resolve-start ep=' + ep);

      let resolveFn = resolveKodik;
      try {
        if (process.env.ANIVERSE_SMOKE === '1' && process.env.ANIVERSE_FAKE_MP4) {
          resolveFn = async () => ({ ok: true, kind: 'mp4', downloadUrl: process.env.ANIVERSE_FAKE_MP4, translation: 'Тест', quality: 240 });
        }
      } catch {}
      const resolved = await resolveFn({
        shikimoriId: task.shikimoriId,
        title: task.searchTitle || titleName,
        wantType: task.wantType,
        preferTranslation: task.preferTranslation,
        pickIndex: task.pickIndex,
        season,
        episode: ep,
        maxQuality: task.maxQuality
      });
      trace('resolve-done ok=' + resolved.ok + ' kind=' + (resolved.kind || '') + ' q=' + (resolved.quality || '') + ' err=' + (resolved.error || ''));
      if (!resolved.ok) {
        taskState.failed++;
        taskState.errors.push(resolved.error || 'stream_not_found');
        send({ ...base, type: 'error', error: resolved.error || 'stream_not_found' });
        downloads.delete(jobKey);
        continue;
      }
      if (!isMovie && resolved.season && String(resolved.season) !== String(season)) {
        throw new Error('season_not_found');
      }
      if (ctrl.signal.aborted) { taskState.failed++; taskState.errors.push('cancelled'); downloads.delete(jobKey); send({ ...base, type: 'error', error: 'cancelled' }); continue; }
      const ext = resolved.kind === 'mp4' ? '.mp4' : '.ts';
      const fileName = isMovie
        ? `${fileTitle}${ext}`
        : `${fileTitle} - Сезон ${season} - Серия ${ep}${ext}`;
      target = path.join(seasonDir, fileName);
      for (const [otherId, otherJob] of downloads) {
        if (otherId !== jobKey && otherJob && otherJob.target && path.resolve(otherJob.target).toLowerCase() === path.resolve(target).toLowerCase()) {
          throw new Error('already_downloading');
        }
      }
      jobRef.target = target;
      await fsp.mkdir(seasonDir, { recursive: true });
      const rel = path.relative(root, target).split(path.sep).join('/');
      send({ ...base, type: 'stage', stage: 'download', message: `Скачивание: ${episodeLabel}`, file: rel, kind: resolved.kind, quality: resolved.quality });
      let size = 0;
      const progressBytes = (loaded, totalBytes) => send({ ...base, type: 'progress', loaded, total: totalBytes, file: rel });
      const progressPct = (percent) => send({ ...base, type: 'progress', unit: 'percent', loaded: percent, total: 100, file: rel });
      let mp4Failed = false;
      let actualTarget = target;
      let actualRel = rel;
      if (resolved.kind === 'mp4' && resolved.downloadUrl) {
        try {
          trace('mp4-start ' + resolved.downloadUrl.slice(0, 90));
          size = await downloadUrlToFile(resolved.downloadUrl, target, { ctrl, expectedSize: 0, onProgress: progressBytes });
          trace('mp4-done size=' + size);
        } catch (e) {
          trace('mp4-fail ' + (e && e.message ? e.message : e));
          if (ctrl.signal.aborted || (e && e.name === 'AbortError') || !resolved.hlsUrl) throw e;
          mp4Failed = true;
        }
      }
      if (!size && (resolved.hlsUrl || mp4Failed)) {
        actualTarget = path.join(seasonDir, isMovie ? `${fileTitle}.ts` : `${fileTitle} - Сезон ${season} - Серия ${ep}.ts`);
        actualRel = path.relative(root, actualTarget).split(path.sep).join('/');
        try {
          trace('hls-start');
          size = await downloadHlsToFile(resolved.hlsUrl, actualTarget, { ctrl, onProgress: (loaded, totalBytes, unit) => unit === 'percent' ? progressPct(loaded) : progressBytes(loaded, totalBytes) });
          trace('hls-done size=' + size);
        } catch (e) {
          trace('hls-fail ' + (e && e.message ? e.message : e));
          const code = e && e.message ? e.message : String(e);
          if (code === 'fmp4_hls_unsupported') throw new Error('fmp4');
          throw e;
        }
      }
      if (!size) throw new Error('no_download_url');
      await fsp.mkdir(titleDir, { recursive: true });
      if (!coverAttempted) {
        coverAttempted = true;
        coverPromise = downloadCover(String(task.coverUrl || ''), path.join(titleDir, 'cover.jpg'), false, task.media || { idMal: task.shikimoriId, isShikimori: true }).catch(() => false);
      }
      if (coverPromise) { try { await coverPromise; } catch {} }
      const item = {
        key: isMovie ? 'movie' : `s${season}e${ep}`,
        season: isMovie ? 0 : season,
        episode: isMovie ? 0 : ep,
        file: actualRel,
        title: titleName,
        translation: resolved.translation || '',
        quality: resolved.quality || 0,
        size,
        downloadedAt: Date.now()
      };
      await withMetaLock(metaPath, async () => {
        const freshMeta = await readMeta(metaPath);
        freshMeta.title = titleName;
        freshMeta.originalTitle = originalTitle || freshMeta.originalTitle || '';
        if (task.media && typeof task.media === 'object') freshMeta.media = task.media;
        else if (!freshMeta.media) freshMeta.media = null;
        if (!freshMeta.cover || fs.existsSync(path.join(titleDir, 'cover.jpg'))) freshMeta.cover = 'cover.jpg';
        freshMeta.items = Array.isArray(freshMeta.items) ? freshMeta.items : [];
        const old = freshMeta.items.find((x) => x && x.key === item.key);
        if (old && old.file && old.file !== item.file) {
          const oldAbs = path.join(root, old.file.split('/').join(path.sep));
          try { if (fs.existsSync(oldAbs)) await fsp.unlink(oldAbs); } catch {}
        }
        const idx = freshMeta.items.findIndex((x) => x && x.key === item.key);
        if (idx >= 0) freshMeta.items[idx] = item; else freshMeta.items.push(item);
        freshMeta.items.sort((a, b) => ((a.season || 0) - (b.season || 0)) || ((a.episode || 0) - (b.episode || 0)));
        freshMeta.updatedAt = Date.now();
        await writeMetaAtomic(metaPath, freshMeta);
      });
      downloads.delete(jobKey);
      taskState.done++;
      send({ ...base, type: 'done', file: actualRel, size, relativePath: `/${actualRel}` });
    } catch (e) {
      downloads.delete(jobKey);
      const aborted = ctrl.signal.aborted || (e && e.name === 'AbortError');
      if (aborted) taskState.cancelled = true;
      taskState.failed++;
      const code = aborted ? 'cancelled' : (e && e.message ? e.message : String(e));
      taskState.errors.push(code);
      send({ ...base, type: 'error', error: code });
      try {
        if (target) {
          const dir = path.dirname(target);
          const prefix = path.basename(target);
          const entries = await fsp.readdir(dir).catch(() => []);
          for (const name of entries) {
            if ((name === prefix + '.part' || (name.startsWith(prefix + '.') && name.endsWith('.part'))) && name.includes(String(process.pid))) {
              await fsp.unlink(path.join(dir, name)).catch(() => {});
            }
          }
          const left = await fsp.readdir(dir).catch(() => ['x']);
          if (!left.length) await fsp.rmdir(dir).catch(() => {});
          const titleLeft = await fsp.readdir(titleDir).catch(() => ['x']);
          if (!titleLeft.length) await fsp.rmdir(titleDir).catch(() => {});
        }
      } catch {}
    }
  }

  taskState.active = false;
  send({ type: 'batch', state: 'finish', ...batchBase, done: taskState.done, failed: taskState.failed, cancelled: taskState.cancelled, errors: taskState.errors.slice(-8) });
  scheduleTaskCleanup(taskKey);
}
function dlJobIdsOf(taskKey) {
  const ids = [];
  for (const [jobId, job] of downloads) if (job.taskKey === taskKey) ids.push(jobId);
  return ids;
}

async function scanLibrary() {
  const root = await ensureLibraryDir();
  const files = [];
  const titleMap = new Map();
  let dirs = 0;
  async function loadMeta(titleKey, titleDir) {
    if (titleMap.has(titleKey)) return titleMap.get(titleKey);
    const metaPath = path.join(root, titleKey, 'aniverse.json');
    const meta = await readMeta(metaPath);
    const coverPath = path.join(root, titleKey, 'cover.jpg');
    let coverState = await ensureValidCoverExists(coverPath);
    let coverOk = coverState === 'ok';
    if (coverState !== 'ok') {
      const media = meta.media && typeof meta.media === 'object' ? meta.media : {};
      try { coverOk = await downloadCover(String(media.coverUrl || '').trim(), coverPath, true, media); } catch {}
      if (!coverOk) { try { await fsp.unlink(coverPath); } catch {} }
    }
    if (!coverOk && !titleMap.has(titleKey)) {
      const staleCover = meta.cover && !fs.existsSync(coverPath);
      if (staleCover) { meta.cover = ''; try { await writeMetaAtomic(metaPath, meta); } catch {} }
    }
    let mergedMedia = meta.media && typeof meta.media === 'object' ? { ...meta.media } : null;
    if (coverOk && mergedMedia && !mergedMedia.coverUrl && meta.coverUrl) mergedMedia.coverUrl = meta.coverUrl;
    const entry = {
      key: titleKey,
      title: meta.title || titleKey,
      originalTitle: meta.originalTitle || '',
      cover: coverOk ? `/${titleKey}/cover.jpg` : '',
      media: mergedMedia,
      items: []
    };
    titleMap.set(titleKey, entry);
    return entry;
  }
  async function walk(dir, depth) {
    if (depth > 6 || files.length >= 5000) return;
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= 5000) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs++;
        await walk(full, depth + 1);
      } else if (entry.isFile() && VIDEO_EXT.has(path.extname(entry.name).toLowerCase())) {
        try {
          const st = await fsp.stat(full);
          const rel = path.relative(root, full).split(path.sep).join('/');
          files.push({ name: entry.name, rel, path: full, size: st.size, ext: path.extname(entry.name).toLowerCase() });
        } catch {}
      }
    }
  }
  await walk(root, 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel, 'ru'));
  for (const f of files) {
    const segs = f.rel.split('/');
    if (segs.length < 2) continue;
    const titleKey = segs[0];
    const entry = await loadMeta(titleKey, path.join(root, titleKey));
    const meta = await readMeta(path.join(root, titleKey, 'aniverse.json'));
    const known = (meta.items || []).find((x) => x && x.file === f.rel);
    const folder = segs.length >= 3 ? segs[segs.length - 2] : '';
    let season = 0;
    let episode = 0;
    const sMatch = /Сезон\s+(\d+)/i.exec(folder);
    if (sMatch) season = Number(sMatch[1]);
    const eMatch = /Серия\s+(\d+)/i.exec(f.name);
    if (eMatch) episode = Number(eMatch[1]);
    if (known) {
      if (known.season) season = known.season;
      if (known.episode) episode = known.episode;
    }
    entry.items.push({
      rel: f.rel,
      url: `http://127.0.0.1:${localPort}/media/${mediaToken}/${f.rel.split('/').map(encodeURIComponent).join('/')}`,
      name: f.name,
      size: f.size,
      season,
      episode,
      translation: (known && known.translation) || '',
      downloadedAt: (known && known.downloadedAt) || 0
    });
  }
  const titles = [...titleMap.values()]
    .map((t) => ({
      ...t,
      coverUrl: t.cover ? `http://127.0.0.1:${localPort}/media/${mediaToken}/${t.cover.split('/').filter(Boolean).map(encodeURIComponent).join('/')}` : '',
      externalCoverUrl: (!t.cover && t.media && String(t.media.coverUrl || '').trim()) || '',
      items: t.items.sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || a.name.localeCompare(b.name, 'ru'))
    }))
    .filter((t) => t.items.length > 0)
    .sort((a, b) => String(a.title).localeCompare(String(b.title), 'ru'));
  await enrichTitles(titles);
  return { root, files, dirs, titles };
}

let enrichRunning = null;
async function enrichTitles(titles) {
  const need = titles.filter((t) => {
    const m = t.media || {};
    if (!t.coverUrl && !t.externalCoverUrl) return true;
    if (!t.media) return true;
    if (!String(m.description || '').trim()) return true;
    if (!Array.isArray(m.genres) || !m.genres.length) return true;
    if (!m.studio) return true;
    return false;
  });
  if (!need.length) return;
  if (enrichRunning) { try { await enrichRunning; } catch {} }
  enrichRunning = (async () => {
    for (const t of need) {
      const m = t.media || {};
      const idMal = Number(m.idMal) || (m.isShikimori ? Number(m.id) : 0) || 0;
      const anilistId = Number(m.id) || 0;
      let found = null;
      if (idMal > 0 || anilistId > 0) {
        try { found = await fetchAniListMeta(idMal, anilistId); } catch {}
      }
      if (!found && idMal > 0) {
        try { found = await fetchShikimoriMeta(idMal); } catch {}
      }
      if (!found) continue;
      const metaPath = path.join(await ensureLibraryDir(), t.key, 'aniverse.json');
      let changed = false;
      await withMetaLock(metaPath, async () => {
        const meta = await readMeta(metaPath);
        const cur = meta.media && typeof meta.media === 'object' ? meta.media : {};
        const next = { ...cur };
        if (!String(cur.description || '').trim() && found.description) { next.description = found.description; changed = true; }
        if ((!Array.isArray(cur.genres) || !cur.genres.length) && found.genres && found.genres.length) { next.genres = found.genres; changed = true; }
        if (!cur.studio && found.studio) { next.studio = found.studio; changed = true; }
        if (!cur.seasonYear && found.seasonYear) { next.seasonYear = found.seasonYear; changed = true; }
        if (!cur.episodes && found.episodes) { next.episodes = found.episodes; changed = true; }
        if (!cur.duration && found.duration) { next.duration = found.duration; changed = true; }
        if (!cur.averageScore && found.averageScore) { next.averageScore = found.averageScore; changed = true; }
        if (!cur.coverUrl && found.coverUrl) { next.coverUrl = found.coverUrl; changed = true; }
        if (!cur.idMal && found.idMal) { next.idMal = found.idMal; changed = true; }
        if (!cur.titleOriginal && found.titleOriginal) { next.titleOriginal = found.titleOriginal; changed = true; }
        if (!cur.titleName && found.titleName) { next.titleName = found.titleName; changed = true; }
        if (changed) {
          meta.media = next;
          meta.updatedAt = Date.now();
          await writeMetaAtomic(metaPath, meta);
        }
      });
      if (changed) {
        t.media = { ...(t.media || {}), ...(await readMeta(metaPath)).media };
      }
      if (!t.coverUrl) {
        try {
          const coverPath = path.join(await ensureLibraryDir(), t.key, 'cover.jpg');
          if (await downloadCover(String((t.media && t.media.coverUrl) || ''), coverPath, true, t.media)) {
            t.coverUrl = `http://127.0.0.1:${localPort}/media/${mediaToken}/${encodeURIComponent(t.key)}/cover.jpg`;
            t.externalCoverUrl = '';
          }
        } catch {}
      }
    }
  })();
  try { await enrichRunning; } catch {} finally { enrichRunning = null; }
}

async function httpsJson(url, timeout = 8000) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, signal: ctrl.signal, redirect: 'follow' });
      if (!res.ok) return null;
      return await res.json();
    } finally { clearTimeout(timer); }
  } catch { return null; }
}

async function fetchAniListMeta(idMal, anilistId) {
  const query = 'query($idMal:Int,$id:Int){Media(idMal:$idMal,id:$id,type:ANIME){id idMal title{romaji english native} description(asHtml:false) genres seasonYear format episodes duration averageScore coverImage{extraLarge large} studios(isMain:true){nodes{name}}}}';
  const body = JSON.stringify({ query, variables: { idMal: idMal || null, id: idMal ? null : (anilistId || null) } });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': UA }, body, signal: ctrl.signal });
    if (!res.ok) return null;
    const j = await res.json();
    const m = j && j.data && j.data.Media;
    if (!m) return null;
    return {
      id: Number(m.id) || 0,
      idMal: Number(m.idMal) || 0,
      description: String(m.description || '').replace(/<[^>]+>/g, '').trim(),
      genres: Array.isArray(m.genres) ? m.genres.slice(0, 10) : [],
      seasonYear: m.seasonYear || null,
      episodes: m.episodes || null,
      duration: m.duration || null,
      averageScore: Number(m.averageScore) || 0,
      coverUrl: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || '',
      studio: (m.studios && m.studios.nodes && m.studios.nodes[0] && m.studios.nodes[0].name) || '',
      titleName: (m.title && (m.title.romaji || m.title.english)) || '',
      titleOriginal: (m.title && (m.title.romaji || m.title.english)) || ''
    };
  } catch { return null; } finally { clearTimeout(timer); }
}

async function fetchShikimoriMeta(idMal) {
  const headers = { 'User-Agent': UA, 'Accept': 'application/json' };
  let m = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch('https://shikimori.one/api/animes/' + encodeURIComponent(idMal), { headers, signal: ctrl.signal });
      if (res.ok) m = await res.json();
    } finally { clearTimeout(timer); }
  } catch {}
  if (!m) m = await httpsJson('https://api.jikan.moe/v4/anime/' + encodeURIComponent(idMal), 8000);
  if (!m) return null;
  const jikan = m.data && typeof m.data === 'object' ? m.data : null;
  const src = jikan || m;
  const desc = String(src.description || (src.synopsis) || '').replace(/<[^>]+>/g, '').replace(/\r/g, '').trim();
  const cover = String(src.image && (src.image.original || src.image.preview) || (jikan && jikan.images && jikan.images.jpg && (jikan.images.jpg.large_image_url || jikan.images.jpg.image_url)) || '');
  return {
    description: desc,
    genres: Array.isArray(src.genres) ? src.genres.map((g) => (typeof g === 'string' ? g : g && g.name)).filter(Boolean) : [],
    seasonYear: src.year || src.season_year || null,
    episodes: src.episodes || null,
    duration: src.duration || null,
    averageScore: src.score ? Math.round(Number(src.score) * 10) : 0,
    coverUrl: cover,
    titleName: src.name || src.title || '',
    titleOriginal: src.japanese && src.japanese[0] ? src.japanese[0] : ''
  };
}

function registerIpc() {
  ipcMain.handle('app:info', async () => ({
    version: app.getVersion(),
    name: app.getName(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    libraryDir: await ensureLibraryDir(),
    userData: app.getPath('userData'),
    packaged: app.isPackaged,
    mediaBase: localPort ? `http://127.0.0.1:${localPort}/media/${mediaToken}/` : '',
    adBlock: true,
    lastSeenVersion: config.lastSeenVersion || '',
    ftorClean: { ...ftorCleanStats }
  }));

  ipcMain.handle('debug:capture', async (_event, name) => {
    if (process.env.ANIVERSE_SMOKE !== '1') return { ok: false };
    try {
      const safe = String(name || 'shot.png').replace(/[^A-Za-z0-9._-]/g, '_');
      const img = await mainWindow.webContents.capturePage();
      const target = path.join('C:/Users/User/AppData/Local/Temp/gigatool', safe);
      await fsp.writeFile(target, img.toPNG());
      return { ok: true, path: target };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  ipcMain.handle('update:mark-seen', async () => {
    config.lastSeenVersion = app.getVersion();
    writeConfig();
    return { ok: true, version: config.lastSeenVersion };
  });

  ipcMain.handle('anilist:request', async (_event, payload) => {
    try {
      const query = String(payload && payload.query || '');
      const variables = (payload && payload.variables && typeof payload.variables === 'object') ? payload.variables : {};
      if (!query) return { ok: false, error: 'bad_request' };
      const ctrl = new AbortController();
      const ms = Math.max(3000, Math.min(30000, Number(payload && payload.timeoutMs) || 12000));
      const timer = setTimeout(() => ctrl.abort(), ms);
      try {
        const res = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'AniverseDesktop' },
          body: JSON.stringify({ query, variables }),
          signal: ctrl.signal
        });
        const text = await res.text();
        return { ok: res.ok, status: res.status, text };
      } catch (e) {
        const isTimeout = !!(e && e.name === 'AbortError');
        return { ok: false, error: isTimeout ? 'timeout' : String(e && e.message || 'network'), timeout: isTimeout };
      } finally { clearTimeout(timer); }
    } catch (e) { return { ok: false, error: 'bad_request' }; }
  });

  ipcMain.handle('cloud:request', async (_event, payload) => {
    try {
      const u = new URL(String(payload && payload.url || ''));
      if (u.protocol !== 'https:' || u.hostname !== 'textdb.online') return { ok: false, error: 'forbidden' };
      const method = String(payload && payload.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'POST') return { ok: false, error: 'bad_method' };
      const ctrl = new AbortController();
      const ms = Math.max(1000, Math.min(30000, Number(payload && payload.timeoutMs) || 15000));
      const timer = setTimeout(() => ctrl.abort(), ms);
      try {
        const res = await fetch(u.toString(), { method, signal: ctrl.signal });
        const text = await res.text();
        return { ok: true, status: res.status, text };
      } catch (e) {
        const isTimeout = !!(e && e.name === 'AbortError');
        return { ok: false, error: isTimeout ? 'timeout' : String(e && e.message || 'network'), timeout: isTimeout };
      } finally { clearTimeout(timer); }
    } catch (e) { return { ok: false, error: 'bad_request' }; }
  });

  ipcMain.handle('update:check', async () => {
    const cur = app.getVersion();
    const rel = await fetchLatestRelease();
    if (!rel.ok) return { ok: false, error: rel.error || 'network', current: cur };
    const latest = {
      version: rel.version,
      tag: rel.tag,
      name: rel.name,
      notes: rel.notes,
      publishedAt: rel.publishedAt,
      htmlUrl: rel.htmlUrl,
      assets: rel.assets
    };
    const asset = rel.assets.find((a) => /^Aniverse-Setup-.*\.exe$/i.test(a.name))
      || rel.assets.find((a) => /Portable.*\.exe$/i.test(a.name))
      || rel.assets.find((a) => /\.exe$/i.test(a.name))
      || null;
    return { ok: true, current: cur, latest, hasUpdate: compareVersions(rel.version, cur) > 0, asset };
  });

  function launchInstallerSilently(installerPath, onEvent) {
    return new Promise((resolve) => {
      try {
        if (!installerPath || !fs.existsSync(installerPath)) return resolve({ ok: false, error: 'installer_not_found' });
        if (onEvent) { try { onEvent({ type: 'installing', filePath: installerPath }); } catch {} }
        const child = spawn(installerPath, ['/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
        let done = false;
        child.once('error', (e) => { if (!done) { done = true; resolve({ ok: false, error: e && e.message ? e.message : String(e) }); } });
        child.once('spawn', () => {
          if (done) return;
          done = true;
          try { child.unref(); } catch {}
          setTimeout(() => { try { app.quit(); } catch {} }, 700);
          resolve({ ok: true });
        });
      } catch (e) {
        resolve({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    });
  }

  ipcMain.handle('update:launch', async (_event, filePath) => {
    const dir = path.join(app.getPath('downloads'), 'Aniverse');
    let target = String(filePath || '');
    if (!target && lastUpdateFilePath) target = lastUpdateFilePath;
    const resolved = target ? path.resolve(target) : '';
    const valid = !!resolved && resolved.startsWith(dir + path.sep) && /\.exe$/i.test(resolved) && fs.existsSync(resolved);
    if (!valid) return { ok: false, error: 'installer_not_found' };
    return await launchInstallerSilently(resolved);
  });

  ipcMain.handle('update:download', async (event, payload) => {
    const url = String(payload && payload.url || '');
    // Updates may only come from this repository's GitHub release assets.
    let updateUrlOk = false;
    try {
      const u = new URL(url);
      updateUrlOk = u.protocol === 'https:' && /^github\.com$/i.test(u.hostname)
        && /^\/NAME-studio\/aniverse\/releases\/download\//i.test(u.pathname);
    } catch {}
    if (!updateUrlOk) return { ok: false, error: 'bad_url' };
    const rawName = String(payload && payload.name || 'Aniverse-Setup.exe');
    const fileName = safeName(rawName, 120).replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '_');
    const finalName = /\.exe$/i.test(fileName) ? fileName : fileName + '.exe';
    const dir = path.join(app.getPath('downloads'), 'Aniverse');
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, finalName);
    const sender = event.sender;
    const version = String(payload && payload.version || '');
    const openAfter = !payload || payload.openAfter !== false;
    const send = (p) => { try { if (!sender.isDestroyed()) sender.send('update:progress', p); } catch {} };
    (async () => {
      try {
        send({ type: 'start', name: finalName, version });
        const size = await downloadUrlToFile(url, target, {
          onProgress: (loaded, total) => send({ type: 'progress', loaded, total, percent: total > 0 ? Math.round((loaded / total) * 100) : 0, name: finalName, version })
        });
        lastUpdateFilePath = target;
        send({ type: 'done', loaded: size, size, name: finalName, version, filePath: target });
        if (openAfter) {
          try {
            const r = await launchInstallerSilently(target, (ev) => send({ ...ev, filePath: target, version }));
            if (!r.ok) send({ type: 'open-failed', error: r.error || 'install_failed', filePath: target, version });
            else send({ type: 'launched', filePath: target, version });
          } catch (e) {
            send({ type: 'open-failed', error: e && e.message ? e.message : String(e), filePath: target, version });
          }
        }
      } catch (e) {
        send({ type: 'error', error: e && e.message ? e.message : String(e), name: finalName, version });
      }
    })();
    return { ok: true, filePath: target };
  });

  ipcMain.handle('library:open', async () => {
    const dir = await ensureLibraryDir();
    const err = await shell.openPath(dir);
    return { ok: !err, error: err || '', libraryDir: dir };
  });

  ipcMain.handle('library:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите папку библиотеки Aniverse',
      defaultPath: libraryDir(),
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return { canceled: true, libraryDir: libraryDir() };
    config.libraryDir = path.resolve(result.filePaths[0]);
    writeConfig();
    await ensureLibraryDir();
    return { canceled: false, libraryDir: libraryDir() };
  });

  ipcMain.handle('library:reset', async () => {
    delete config.libraryDir;
    writeConfig();
    const dir = await ensureLibraryDir();
    return { libraryDir: dir };
  });

  ipcMain.handle('library:scan', async () => scanLibrary());

  ipcMain.handle('library:reveal', async (_event, filePath) => {
    const root = await ensureLibraryDir();
    const raw = String(filePath || '');
    const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (target !== root && !target.startsWith(root + path.sep)) return { ok: false, error: 'Путь вне библиотеки' };
    if (!fs.existsSync(target)) return { ok: false, error: 'Файл не найден' };
    shell.showItemInFolder(target);
    return { ok: true };
  });

  ipcMain.handle('library:open-file', async (_event, filePath) => {
    const root = await ensureLibraryDir();
    const rootReal = await fsp.realpath(root).catch(() => root);
    let target = path.resolve(String(filePath || ''));
    if (!target.startsWith(root + path.sep)) target = path.resolve(root, String(filePath || ''));
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) return { ok: false, error: 'Файл не найден' };
    const real = await fsp.realpath(target).catch(() => '');
    if (!real || !real.startsWith(rootReal + path.sep)) return { ok: false, error: 'Путь вне библиотеки' };
    const ext = path.extname(real).toLowerCase();
    // Only media files are handed to the OS shell (never .exe/.bat/.lnk or library metadata).
    if (!VIDEO_EXT.has(ext) && !/^\.(srt|ass|ssa|vtt|sub)$/i.test(ext)) return { ok: false, error: 'Неподдерживаемый тип файла' };
    const err = await shell.openPath(real);
    return { ok: !err, error: err || '' };
  });

  ipcMain.handle('library:delete', async (_event, payload) => {
    try {
      const root = await ensureLibraryDir();
      const data = payload && typeof payload === 'object' ? payload : { titleKey: String(payload || '') };
      const titleKeyRaw = String(data.titleKey || '').trim();
      const relRaw = String(data.rel || '').trim();
      const deleteTitleDir = async (dir) => {
        const titleName = path.basename(dir);
        for (const [, t] of dlTasks) {
          if (t && t.active && safeName(t.titleName || '', 60).toLowerCase() === titleName.toLowerCase()) {
            return { ok: false, error: 'busy' };
          }
        }
        await fsp.rm(dir, { recursive: true, force: true });
        return { ok: true };
      };
      if (relRaw) {
        const rel = relRaw.split('/').join(path.sep);
        const target = path.normalize(path.resolve(root, rel));
        if (!target.startsWith(root + path.sep)) return { ok: false, error: 'outside' };
        if (!fs.existsSync(target)) return { ok: false, error: 'not_found' };
        const relFromRoot = path.relative(root, target).split(path.sep).join('/');
        const titleKey = path.relative(root, target).split(path.sep)[0];
        const titleDir = path.join(root, titleKey);
        for (const [, t] of dlTasks) {
          if (t && t.active && safeName(t.titleName || '', 60).toLowerCase() === titleKey.toLowerCase()) return { ok: false, error: 'busy' };
        }
        await fsp.unlink(target);
        const metaPath = path.join(titleDir, 'aniverse.json');
        await withMetaLock(metaPath, async () => {
          const meta = await readMeta(metaPath);
          if (Array.isArray(meta.items)) {
            meta.items = meta.items.filter((x) => x && x.file !== relFromRoot);
            meta.updatedAt = Date.now();
            if (meta.items.length) await writeMetaAtomic(metaPath, meta);
          }
        });
        let dir = path.dirname(target);
        while (dir !== root && dir.startsWith(root + path.sep)) {
          const entries = await fsp.readdir(dir).catch(() => ['x']);
          if (entries.length === 0) {
            await fsp.rmdir(dir).catch(() => {});
          } else if (dir === titleDir && entries.every((n) => n === 'aniverse.json' || n === 'cover.jpg' || n === 'cover.jpg.part')) {
            await fsp.rm(titleDir, { recursive: true, force: true });
            break;
          } else {
            break;
          }
          dir = path.dirname(dir);
        }
        return { ok: true, deleted: 'episode', titleKey };
      }
      if (titleKeyRaw) {
        const titleKey = path.basename(titleKeyRaw.split('/').join(path.sep));
        if (!titleKey || titleKey === '.' || titleKey === '..' || titleKeyRaw.includes('..') || titleKey !== titleKeyRaw) return { ok: false, error: 'bad_title' };
        const titleDir = path.join(root, titleKey);
        if (!titleDir.startsWith(root + path.sep)) return { ok: false, error: 'outside' };
        if (!fs.existsSync(titleDir)) return { ok: false, error: 'not_found' };
        const res = await deleteTitleDir(titleDir);
        if (!res.ok) return res;
        return { ok: true, deleted: 'title', titleKey };
      }
      return { ok: false, error: 'bad_request' };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  ipcMain.handle('shell:open-external', async (_event, url) => {
    try {
      const parsed = new URL(String(url || ''));
      if (!/^https?:$/i.test(parsed.protocol)) return { ok: false };
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('download:start', async (event, task) => {
    if (!task || typeof task !== 'object') return { ok: false, error: 'bad_task' };
    if (activeDownloadCount >= 2) return { ok: false, error: 'busy' };
    const sig = batchSignature(task);
    for (const [, t] of dlTasks) {
      if (t && t.active && t.sig === sig) return { ok: false, error: 'already_active' };
    }
    task.sig = sig;
    activeDownloadCount++;
    const sender = event.sender;
    const send = (payload) => {
      try { if (!sender.isDestroyed()) sender.send('download:progress', payload); } catch {}
    };
    runDownloadBatch(task, send)
      .catch((e) => send({ type: 'batch', state: 'error', titleName: task.titleName || '', error: e && e.message ? e.message : String(e) }))
      .finally(() => { activeDownloadCount = Math.max(0, activeDownloadCount - 1); });
    return { ok: true };
  });

  ipcMain.handle('download:cancel', async (_event, jobId) => {
    const job = downloads.get(String(jobId || ''));
    if (!job) return { ok: false };
    try { job.ctrl.abort(); } catch {}
    return { ok: true };
  });

  ipcMain.handle('download:cancel-batch', async (_event, taskKey) => {
    const task = dlTasks.get(String(taskKey || ''));
    if (!task) return { ok: false };
    task.cancelled = true;
    for (const jobId of dlJobIdsOf(taskKey)) {
      const job = downloads.get(jobId);
      if (job) { try { job.ctrl.abort(); } catch {} }
    }
    return { ok: true };
  });

  ipcMain.handle('download:list', async () => {
    const out = [];
    for (const [taskKey, task] of dlTasks) {
      if (!task.active) continue;
      const jobs = [];
      for (const [jobId, job] of downloads) {
        if (job.taskKey !== taskKey) continue;
        jobs.push({ jobId, episode: job.episode, season: job.season, isMovie: job.isMovie, titleName: job.titleName });
      }
      out.push({ taskKey, titleName: task.titleName, title: task.title, season: task.season, isMovie: task.isMovie, total: task.total, done: task.done, failed: task.failed, jobs });
    }
    return out;
  });

  ipcMain.handle('download:resolve-preview', async (_event, opts) => {
    try {
      const r = await resolveKodik(opts || {});
      return {
        ok: r.ok,
        error: r.error || '',
        sources: r.sources || [],
        quality: r.quality || 0,
        translation: r.translation || '',
        kind: r.kind || '',
        season: r.season || '',
        episode: r.episode || 0,
        availableSeasons: r.availableSeasons || [],
        availableEpisodes: r.availableEpisodes || []
      };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });
}

function createWindow() {
  const saved = config.window && typeof config.window === 'object' ? config.window : {};
  const width = Math.max(1024, Math.min(3840, Number(saved.width) || 1320));
  const height = Math.max(680, Math.min(2160, Number(saved.height) || 860));

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: '#08070f',
    title: 'Aniverse',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  const smoke = process.env.ANIVERSE_SMOKE === '1';
  if (smoke) {
    mainWindow.webContents.on('console-message', (_e, level, message) => {
      const m = String(message || '');
      if (!/Security Warning|Progress not valid|Failed parsing Certificate|ERROR:net/.test(m)) console.log('PAGE_CONSOLE ' + level + ' ' + m.slice(0, 220));
    });
  }
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    if (saved.maximized) mainWindow.maximize();
    if (!smoke) mainWindow.show();
  });

  if (smoke) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const result = await mainWindow.webContents.executeJavaScript(`(async() => {
          let dataOk = false;
          try {
            const r = await fetch('data/animori/anilist-to-mal.json');
            const j = await r.json();
            dataOk = Array.isArray(j.p) && j.p.length > 1000;
          } catch (e) { dataOk = 'ERR ' + e.message; }
          openSync();
          await new Promise((r) => setTimeout(r, 400));
          const block = document.querySelector('#desktopBlock');
          const out = {
            title: document.title,
            url: location.href,
            desktop: !!(window.aniverseDesktop && window.aniverseDesktop.isDesktop),
            dataOk,
            desktopBlockVisible: block ? !block.hidden : null,
            desktopInfo: document.querySelector('#desktopInfo') ? document.querySelector('#desktopInfo').textContent : '',
            libraryPath: document.querySelector('#libraryPath') ? document.querySelector('#libraryPath').textContent : '',
            apiInfo: window.aniverseDesktop ? await window.aniverseDesktop.info() : null
          };
          const ui = {};
          try {
            try { closeSync(); } catch (e) {}
            ui.navDownloadsVisible = !(document.querySelector('#navDownloads') || {}).hidden;
            ui.tabDownloadsVisible = !(document.querySelector('#tabDownloads') || {}).hidden;
            const fake = { id: 930001, idMal: 30, format: 'TV', episodes: 26, duration: 24, seasonYear: 1995, averageScore: 83, status: 'FINISHED', title: { romaji: 'Neon Genesis Evangelion', english: 'Neon Genesis Evangelion' }, genres: ['Action'], isShikimori: false, relations: { edges: [] } };
            state.items.push(fake);
            try { indexFranchise([fake]); } catch (e) {}
            state.modal = { media: fake, editingKp: false, kpMounted: '', loading: false };
            renderModal();
            const dlBtn = document.querySelector('[data-mact="download"]');
            const dlPanel = document.querySelector('#dlPanel');
            ui.dlBtn = !!dlBtn;
            ui.panelInitiallyHidden = dlPanel ? dlPanel.hidden : null;
            if (dlBtn) dlBtn.click();
            ui.panelHiddenAfterClick = dlPanel ? dlPanel.hidden : null;
            ui.seasonVal = document.querySelector('#dlSeason') ? document.querySelector('#dlSeason').value : '';
            ui.episodesVal = document.querySelector('#dlEpisodes') ? document.querySelector('#dlEpisodes').value : '';
            ui.dlJobsBox = !!document.querySelector('#dlJobs');
            ui.voiceSelect = !!document.querySelector('#dlVoice');
            await new Promise((r) => setTimeout(r, 1900));
            ui.voiceOptions = [...document.querySelectorAll('#dlVoice option')].map(o => o.textContent);
            ui.voiceSelected = (document.querySelector('#dlVoice') || {}).value || '';
            closeModal();
            const fakeMovie = { id: 930003, idMal: 431, format: 'MOVIE', episodes: 1, duration: 106, seasonYear: 2016, averageScore: 85, status: 'FINISHED', title: { romaji: 'Kimi no Na wa.', english: 'Your Name.' }, genres: ['Drama'], isShikimori: false, relations: { edges: [] } };
            state.items.push(fakeMovie);
            try { indexFranchise([fakeMovie]); } catch (e) {}
            state.modal = { media: fakeMovie, editingKp: false, kpMounted: '', loading: false };
            renderModal();
            const mvBtn = document.querySelector('[data-mact="download"]');
            ui.movieBtnText = mvBtn ? mvBtn.textContent.trim() : '';
            if (mvBtn) mvBtn.click();
            await new Promise((r) => setTimeout(r, 1800));
            ui.moviePanelHasSeason = !!document.querySelector('#dlSeason');
            ui.moviePanelHasEpisodes = !!document.querySelector('#dlEpisodes');
            ui.movieVoiceOptions = [...document.querySelectorAll('#dlVoice option')].map(o => o.textContent);
            ui.movieStartText = (document.querySelector('[data-mact="dl-start"]') || {}).textContent ? document.querySelector('[data-mact="dl-start"]').textContent.trim() : '';
            closeModal();
            setView('downloads');
            await new Promise((r) => setTimeout(r, 1400));
            if (${JSON.stringify(process.env.ANIVERSE_SMOKE_SHOT === '1')}) {
              try { await DESKTOP.capture('shot-downloads.png'); } catch (e) {}
            }
            ui.downloadsView = state.view;
            ui.dlCards = document.querySelectorAll('#grid .card.is-local').length;
            ui.dlTitle = (document.querySelector('#viewHead h2') || {}).textContent || '';
            ui.dlFirstTitle = (document.querySelector('#grid .card.is-local .card-title') || {}).textContent || '';
            const hit = document.querySelector('#grid [data-dl-open]');
            if (hit) {
              hit.click();
              await new Promise((r) => setTimeout(r, 3200));
              const sheet = document.querySelector('#sheet');
              const dv = document.querySelector('#dlVideo');
              ui.dlModalTitle = (document.querySelector('#mTitle') || {}).textContent || '';
              ui.dlModalDesc = (document.querySelector('#sheet .desc') || {}).textContent ? document.querySelector('#sheet .desc').textContent.slice(0, 140) : '';
              ui.dlModalHasPlayer = !!document.querySelector('#dlVideo');
              const poster = dv ? String(dv.getAttribute('poster') || '').slice(-40) : '';
              ui.dlModalPoster = poster;
              ui.dlVideoReady = dv ? dv.readyState : null;
              ui.dlVideoTime = dv && isFinite(dv.currentTime) ? Math.round(dv.currentTime * 10) / 10 : null;
              ui.dlVideoDuration = dv && isFinite(dv.duration) ? Math.round(dv.duration * 10) / 10 : null;
              ui.dlEpChips = document.querySelectorAll('#sheet [data-mact="dl-ep"]').length;
              ui.dlFacts = [...document.querySelectorAll('#sheet .facts dt')].map(x => x.textContent);
              ui.sheetPlayerKind = document.querySelector('#sheet .dl-player-offline') ? 'offline' : 'none';
              await new Promise((r) => setTimeout(r, 300));
              if (${JSON.stringify(process.env.ANIVERSE_SMOKE_SHOT === '1')}) {
                try { await DESKTOP.capture('shot-dlcard.png'); } catch (e) {}
              }
              const closeBtn = document.querySelector('#sheet [data-mact="close"]');
              if (closeBtn) closeBtn.click();
            }
            out.ui = ui;
          } catch (e) { out.uiError = e && e.message ? e.message : String(e); }
          try {
            const t0 = Date.now();
            let aliFetch;
            try {
              const res = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify({ query: 'query{Page(page:1,perPage:1){media(type:ANIME){id}}}' }) });
              aliFetch = { status: res.status, at: Date.now() - t0, body: (await res.text()).slice(0, 160) };
            } catch (e) { aliFetch = { error: e && e.message ? e.message : String(e), at: Date.now() - t0 }; }
            await new Promise((r) => setTimeout(r, 2500));
            const q = (id) => document.querySelector(id);
            out.aliFetch = aliFetch;
            out.pageState = {
              connText: q('#connText') ? q('#connText').textContent : '',
              connState: q('#conn') ? q('#conn').dataset.state : '',
              srcHintHidden: q('#srcHint') ? q('#srcHint').hidden : null,
              srcHint: q('#srcHint') ? q('#srcHint').textContent.slice(0, 160) : '',
              offline: state.offline,
              anilistDown: !!state.anilistDown,
              items: state.items.length,
              gridCards: document.querySelectorAll('#grid .card').length,
              offlineBannerHidden: q('#offlineBanner') ? q('#offlineBanner').hidden : null,
              offlineText: q('#offlineText') ? q('#offlineText').textContent.slice(0, 160) : '',
              emptyHint: state.emptyHint || ''
            };
          } catch (e) { out.netCheckError = e && e.message ? e.message : String(e); }
          if (${JSON.stringify(process.env.ANIVERSE_SMOKE_UPDATE === '1') }) {
            try {
              const r = await DESKTOP.checkUpdate();
              out.updateCheck = r ? { ok: r.ok, current: r.current, hasUpdate: r.hasUpdate, latestVersion: r.latest && r.latest.version, notesLen: r.latest && r.latest.notes ? r.latest.notes.length : 0, asset: r.asset ? r.asset.name : '', error: r.error || '' } : null;
              if (r && r.ok && r.latest) {
                UPD.data = r;
                UPD.info = { mode: 'update' };
                UPD.state = 'idle';
                if (!r.hasUpdate) {
                  r.hasUpdate = true;
                  r.latest.version = '0.4.1';
                  r.asset = { name: 'Aniverse-Setup-0.4.1.exe', url: 'https://example.invalid/Aniverse-Setup-0.4.1.exe', size: 120000000 };
                }
                UPD.pendingPrompt = true;
                showUpdateDialog({ mode: 'update' });
                if (${JSON.stringify(process.env.ANIVERSE_SMOKE_SHOT === '1')}) {
                  try { await DESKTOP.capture('shot-update.png'); } catch (e) {}
                }
                await new Promise((res) => setTimeout(res, 400));
                const ov = document.querySelector('#updOverlay');
                out.updDialog = {
                  open: !!(ov && ov.classList.contains('is-open')),
                  title: (document.querySelector('#updTitle') || {}).textContent || '',
                  sub: (document.querySelector('#updSub') || {}).textContent || '',
                  notesHtmlLen: (document.querySelector('#updNotes') || {}).innerHTML.length || 0,
                  notesHasList: !!document.querySelector('#updNotes ul, #updNotes li'),
                  actions: [...document.querySelectorAll('#updActions button')].map(x => ({ text: x.textContent.trim(), act: x.dataset.upd }))
                };
                const later = document.querySelector('#updActions [data-upd="later"]');
                if (later) { later.click(); await new Promise((res) => setTimeout(res, 200)); }
                out.updClosedAfterLater = !!(ov && !ov.classList.contains('is-open'));
                const dockEl = document.querySelector('#dlDock');
                out.dlDockVisibleAfterLater = dockEl ? !dockEl.hidden : null;
                out.dlDockText = dockEl ? dockEl.innerText.replace(/\s+/g, ' ').slice(0, 120) : '';
                // simulate progress in dock without downloading
                UPD.state = 'downloading'; UPD.percent = 42; UPD.statusText = 'Загружено 45,0 МБ из 107,0 МБ'; UPD.pendingPrompt = false;
                renderDlDock();
                out.updDockHtml = (document.querySelector('#dlDockUpd') || {}).innerHTML ? document.querySelector('#dlDockUpd').innerHTML.replace(/\s+/g, ' ').slice(0, 260) : '';
                UPD.state = 'done'; UPD.percent = 100; UPD.statusText = 'Загрузка завершена.'; renderDlDock();
                out.updDockDoneButtons = [...document.querySelectorAll('#dlDockUpd button')].map(x => x.dataset.dock);
                UPD.state = 'idle'; UPD.pendingPrompt = false;
              }
            } catch (e) { out.updateError = e && e.message ? e.message : String(e); }
          }
          if (${JSON.stringify(process.env.ANIVERSE_SMOKE_SHIKI === '1') }) {
            try {
              setShikimoriEnabled(true);
              await new Promise((r) => setTimeout(r, 8000));
              const q2 = (id) => document.querySelector(id);
              out.shikiState = {
                connText: q2('#connText') ? q2('#connText').textContent : '',
                connState: q2('#conn') ? q2('#conn').dataset.state : '',
                items: state.items.length,
                offline: state.offline,
                settingsShikimori: !!settings.shikimori,
                srcHintHidden: q2('#srcHint') ? q2('#srcHint').hidden : null,
                srcHint: q2('#srcHint') ? q2('#srcHint').textContent.slice(0, 160) : '',
                offlineText: q2('#offlineText') ? q2('#offlineText').textContent.slice(0, 160) : '',
                emptyHint: state.emptyHint || '',
                gridCards: document.querySelectorAll('#grid .card').length,
                sample: state.items.slice(0, 3).map(x => ({ id: x.id, t: titleOf(x), cover: coverOf(x).slice(0, 80) }))
              };
            } catch (e) { out.shikiError = e && e.message ? e.message : String(e); }
          }
          return out;
        })()`);
        console.log('SMOKE_RESULT ' + JSON.stringify(result));
        if (process.env.ANIVERSE_SMOKE_RAW === '1' && process.env.ANIVERSE_SMOKE_URL) {
          try {
            const sz = await downloadUrlToFile(process.env.ANIVERSE_SMOKE_URL, process.env.ANIVERSE_SMOKE_TARGET, {});
            console.log('SMOKE_RAW ' + JSON.stringify({ ok: true, size: sz, target: process.env.ANIVERSE_SMOKE_TARGET }));
          } catch (e) {
            console.log('SMOKE_RAW ' + JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
          }
        }
        if (process.env.ANIVERSE_SMOKE_RAW === '1' && process.env.ANIVERSE_SMOKE_HLS) {
          try {
            const sz = await downloadHlsToFile(process.env.ANIVERSE_SMOKE_HLS, process.env.ANIVERSE_SMOKE_TARGET, { onProgress: () => {} });
            console.log('SMOKE_RAW_HLS ' + JSON.stringify({ ok: true, size: sz, target: process.env.ANIVERSE_SMOKE_TARGET }));
          } catch (e) {
            console.log('SMOKE_RAW_HLS ' + JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
          }
        }
        if (process.env.ANIVERSE_SMOKE_DOWNLOAD === '1' && process.env.ANIVERSE_SMOKE_RAW === '1' && !process.env.ANIVERSE_SMOKE_URL) {
          const trac = (m) => console.log('SMOKE_TRACE ' + Date.now() + ' ' + m);
          const targetFile = process.env.ANIVERSE_SMOKE_TARGET;
          let ctrlRef = null;
          const r = await resolveKodik({ shikimoriId: 30, title: 'Евангелион', wantType: 'anime-serial', preferTranslation: process.env.ANIVERSE_SMOKE_VOICE || '', season: 1, episode: 2 });
          trac('resolve ok=' + r.ok + ' kind=' + r.kind);
          if (!r.ok) { console.log('SMOKE_TRACE resolve-fail ' + r.error); }
          else {
            try {
              trac('download ' + (r.downloadUrl || r.hlsUrl || '').slice(0, 80));
              let sz = 0;
              if (r.kind === 'mp4' && r.downloadUrl) {
                try { sz = await downloadUrlToFile(r.downloadUrl, targetFile, { expectedSize: 0, onProgress: (l, t) => { if (!global.__p || Date.now() - global.__p > 5000) { global.__p = Date.now(); trac('mp4 progress ' + l + '/' + t); } } }); trac('mp4-done ' + sz); }
                catch (e) { trac('mp4-fail ' + (e && e.message)); }
              }
              if (!sz && r.hlsUrl) {
                sz = await downloadHlsToFile(r.hlsUrl, targetFile.replace(/\.mp4$/, '.ts'), { onProgress: (l, t, u) => { if (!global.__p || Date.now() - global.__p > 5000) { global.__p = Date.now(); trac('hls progress ' + l + '/' + t + ' ' + (u || '')); } } });
                trac('hls-done ' + sz);
              }
            } catch (e) { trac('dl-err ' + (e && e.message)); }
          }
        }
        if (process.env.ANIVERSE_SMOKE_DOWNLOAD === '1' && process.env.ANIVERSE_SMOKE_RAW !== '1') {
          const dl = await runDownloadBatch({
            shikimoriId: 30,
            title: 'Евангелион',
            titleName: 'Евангелион',
            originalTitle: 'Neon Genesis Evangelion',
            wantType: 'anime-serial',
            preferTranslation: process.env.ANIVERSE_SMOKE_VOICE || '',
            maxQuality: Number(process.env.ANIVERSE_SMOKE_MAXQ || 0),
            coverUrl: process.env.ANIVERSE_SMOKE_COVER || '',
            season: 1,
            episodes: [Number(process.env.ANIVERSE_SMOKE_EPISODE || 2)],
            isMovie: false,
            media: { id: 30, idMal: 30, format: 'TV', episodes: 26, duration: 24, seasonYear: 1995, averageScore: 83, status: 'FINISHED', genres: ['Action', 'Drama'], titleName: 'Евангелион', titleRu: 'Евангелион', titleOriginal: 'Neon Genesis Evangelion', description: 'Синдзи Икари попадает в Еву-01.', coverUrl: process.env.ANIVERSE_SMOKE_COVER || '', studio: 'Gainax' }
          }, (p) => {
            if (p && (p.type === 'done' || p.type === 'error' || p.type === 'batch' || p.type === 'stage')) {
              console.log('SMOKE_DL ' + JSON.stringify(p));
            }
          }, (m) => console.log('SMOKE_TRACE ' + Date.now() + ' ' + m));
          const scan = await scanLibrary();
          const covPath = scan.titles[0] ? path.join(scan.root, scan.titles[0].key, 'cover.jpg') : '';
          const covLen = covPath && fs.existsSync(covPath) ? fs.statSync(covPath).size : 0;
          console.log('SMOKE_DL_SCAN ' + JSON.stringify({ titles: scan.titles.length, files: scan.files.map(f => f.rel + ':' + f.size), cover: scan.titles[0] ? !!scan.titles[0].cover : false, coverBytes: covLen, media: scan.titles[0] ? scan.titles[0].media : null }));
          if (process.env.ANIVERSE_SMOKE_CLEAN === '1') {
            for (const f of scan.files) {
              if (/Серия 2/.test(f.rel) && f.rel.includes('Сезон 1') && Number(f.size) < 5 * 1024 * 1024) { try { await fsp.unlink(f.path); } catch {} }
            }
          }
        }
        if (process.env.ANIVERSE_SMOKE_ADS === '1') {
          const ads = await runAdsSmoke();
          console.log('SMOKE_ADS ' + JSON.stringify(ads));
          console.log('SMOKE_FTOR ' + JSON.stringify(ftorCleanStats));
        }
        if (process.env.ANIVERSE_SMOKE_PLAYER === '1') {
          smokeNet.length = 0;
          await mainWindow.webContents.executeJavaScript(`(function(){
            const fake = { id: 930002, idMal: 30, format: 'TV', episodes: 26, duration: 24, seasonYear: 1995, averageScore: 83, status: 'FINISHED', title: { romaji: 'Neon Genesis Evangelion', english: 'Neon Genesis Evangelion' }, genres: ['Action'], isShikimori: false, relations: { edges: [] } };
            state.items.push(fake);
            try { indexFranchise([fake]); } catch (e) {}
            state.modal = { media: fake, editingKp: false, kpMounted: '', loading: false };
            renderModal();
            return true;
          })()`);
          await sleep(6000);
          let frameClick = 'no-frame';
          try {
            const frames = mainWindow.webContents.mainFrame.frames;
            const kf = frames.find((f) => /kodikplayer\.com/.test(f.url || ''));
            if (kf) {
              frameClick = await kf.executeJavaScript(`(function(){ const b = document.querySelector('.play_button') || document.querySelector('.play_background'); if (b) { b.click(); return 'clicked ' + b.className; } return 'no-button'; })()`, true);
            } else {
              frameClick = 'frames=' + frames.map((f) => String(f.url || '').slice(0, 60)).join(',');
            }
          } catch (e) { frameClick = 'ERR ' + (e && e.message ? e.message : e); }
          await sleep(16000);
          let frameVideos = [];
          try {
            const frames = mainWindow.webContents.mainFrame.frames;
            const kf = frames.find((f) => /kodikplayer\.com/.test(f.url || ''));
            if (kf) {
              frameVideos = await kf.executeJavaScript(`(function(){ const vids = [...document.querySelectorAll('video')].map(v => ({ src: String(v.currentSrc || v.src || '').slice(0, 130), paused: v.paused, ct: Math.round(v.currentTime * 10) / 10, rs: v.readyState })); return { videos: vids, text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200), hasPlayButton: !!document.querySelector('.play_button'), frames: [...document.querySelectorAll('iframe')].map(f => String(f.src || '').slice(0, 100)) }; })()`, true);
            }
          } catch (e) {}
          const playerState = await mainWindow.webContents.executeJavaScript(`(function(){
            const f = document.querySelector('#player-container iframe');
            const meta = document.querySelector('.player-meta > span');
            return { hasFrame: !!f, frameSrc: f ? String(f.src).slice(0, 150) : '', meta: meta ? meta.textContent.slice(0, 200) : '', frameClick: ${JSON.stringify(frameClick)}, frameVideos: ${JSON.stringify(frameVideos)} };
          })()`);
          console.log('SMOKE_PLAYER ' + JSON.stringify({ playerState, ftorClean: ftorCleanStats, net: smokeNet }));
        }
      } catch (e) {
        console.log('SMOKE_ERROR ' + (e && e.message ? e.message : e));
      }
      app.quit();
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (/^https?:$/i.test(parsed.protocol)) shell.openExternal(parsed.toString());
    } catch {}
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${APP_SCHEME}://${APP_HOST}/`)) return;
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (/^https?:$/i.test(parsed.protocol)) shell.openExternal(parsed.toString());
    } catch {}
  });

  mainWindow.webContents.on('will-redirect', (event, url) => {
    if (url.startsWith(`${APP_SCHEME}://${APP_HOST}/`)) return;
    event.preventDefault();
  });

  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (input.key === 'F5' || (input.control && !input.shift && key === 'r')) {
      event.preventDefault();
      mainWindow.webContents.reload();
      return;
    }
    if ((!app.isPackaged || process.env.ANIVERSE_DEVTOOLS) && (input.key === 'F12' || (input.control && input.shift && key === 'i'))) {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    }
  });

  mainWindow.on('close', () => {
    if (!mainWindow) return;
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? (config.window && config.window.restoreBounds) || mainWindow.getNormalBounds() : mainWindow.getBounds();
    config.window = { width: bounds.width, height: bounds.height, maximized };
    writeConfig();
  });

  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.loadURL(APP_URL);
}

async function runAdsSmoke() {
  const w = new BrowserWindow({
    show: false,
    width: 1100,
    height: 700,
    webPreferences: { contextIsolation: true, sandbox: true, autoplayPolicy: 'no-user-gesture-required' }
  });
  try {
    await w.loadURL('https://kodikplayer.com/serial/5877/c366b8af7a1a826bf38e9a158f213624/720p?season=1&episode=1', { extraHeaders: 'Referer: https://name-studio.github.io/\n' });
    await sleep(3500);
    const clicked = await w.webContents.executeJavaScript(`(function(){
      const b = document.querySelector('.play_button, .play-button, .play_background');
      if (b) { b.click(); return true; }
      return false;
    })()`);
    await sleep(15000);
    const state = await w.webContents.executeJavaScript(`(function(){
      const vids = [...document.querySelectorAll('video')].map(v => ({ src: String(v.currentSrc || v.src || '').slice(0, 120), paused: v.paused, ct: Math.round(v.currentTime * 10) / 10, rs: v.readyState }));
      const adFrames = [...document.querySelectorAll('iframe')].map(f => f.src).filter(s => /serving-sys|buzzoola|ufouxbwn|warthunder|vuegenesis|suprion/i.test(s));
      const src = vids.length ? vids[0].src : '';
      return {
        clicked: ${JSON.stringify(clicked)},
        videos: vids,
        srcIsAd: /serving-sys|buzzoola|ufouxbwn|vuegenesis|warthunder|suprion/i.test(src),
        adFrames,
        body: document.body.innerText.replace(/\\s+/g, ' ').slice(-160)
      };
    })()`);
    return state;
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  } finally {
    try { w.destroy(); } catch {}
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    config = readConfig();
    registerAppProtocol();
    await startLocalServer();
    setupWebRequest();
    registerIpc();
    Menu.setApplicationMenu(null);
    await ensureLibraryDir();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    for (const [, job] of downloads) { try { job.ctrl.abort(); } catch {} }
    try { if (localServer) localServer.close(); } catch {}
  });
}
