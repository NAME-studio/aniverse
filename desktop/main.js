const { app, BrowserWindow, ipcMain, protocol, net, shell, dialog, Menu, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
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
    const raw = fs.readFileSync(configPath(), 'utf8');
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

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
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
      return net.fetch(pathToFileURL(target).toString());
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
          const stream = fs.createReadStream(target);
          stream.on('error', () => { try { res.destroy(); } catch {} });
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

const smokeNet = [];
function setupWebRequest() {
  const ses = session.defaultSession;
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
  return s;
}

async function readMeta(metaPath) {
  try {
    const raw = await fsp.readFile(metaPath, 'utf8');
    const m = JSON.parse(raw);
    if (m && typeof m === 'object') return m;
  } catch {}
  return { items: [] };
}
async function writeMeta(metaPath, meta) {
  await fsp.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
}

async function downloadCover(url, target) {
  if (!url) return false;
  try {
    if (fs.existsSync(target)) {
      const st = await fsp.stat(target);
      if (st.size > 1000) return true;
    }
  } catch {}
  const candidates = [String(url)];
  try {
    const u = new URL(String(url));
    if (!/weserv\.nl$/i.test(u.hostname)) {
      candidates.push('https://images.weserv.nl/?url=' + encodeURIComponent(u.hostname + u.pathname + u.search));
    }
  } catch {}
  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate, { headers: { 'User-Agent': UA, 'Accept': 'image/*' } });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 500) continue;
      await fsp.writeFile(target, buf);
      return true;
    } catch {}
  }
  return false;
}

async function downloadUrlToFile(url, target, opts = {}) {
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
  let loaded = 0;
  let lastEmit = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      loaded += value.byteLength;
      if (!out.write(Buffer.from(value))) await waitDrain(out);
      if (opts.onProgress) {
        const now = Date.now();
        if (now - lastEmit >= 250) { lastEmit = now; opts.onProgress(loaded, total || opts.expectedSize || 0); }
      }
    }
  } catch (e) {
    try { out.destroy(); } catch {}
    try { await fsp.unlink(part); } catch {}
    throw e;
  }
  await new Promise((resolve, reject) => {
    out.once('error', reject);
    out.end(() => resolve());
  });
  await fsp.rename(part, target);
  if (opts.onProgress) opts.onProgress(loaded, total || loaded);
  return loaded;
}

function absoluteUrl(base, rel) {
  try { return new URL(rel, base).toString(); } catch { return rel; }
}

async function downloadHlsToFile(hlsUrl, target, opts = {}) {
  const ctrl = opts.ctrl;
  const headers = { 'User-Agent': UA, 'Referer': 'https://kodikplayer.com/' };
  const playlistRes = await fetch(hlsUrl, { headers, signal: ctrl ? ctrl.signal : undefined, redirect: 'follow' });
  if (!playlistRes.ok) throw new Error('HLS HTTP ' + playlistRes.status);
  const finalPlaylistUrl = playlistRes.url || hlsUrl;
  const playlistText = await playlistRes.text();
  const lines = playlistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.startsWith('#EXT-X-KEY'))) throw new Error('HLS stream is encrypted');
  let mediaLines = lines;
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    let variant = '';
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) { variant = lines[i + 1] || ''; break; }
    }
    if (!variant) throw new Error('HLS master playlist without variants');
    const vurl = absoluteUrl(finalPlaylistUrl, variant);
    const vr = await fetch(vurl, { headers, signal: ctrl ? ctrl.signal : undefined, redirect: 'follow' });
    if (!vr.ok) throw new Error('HLS HTTP ' + vr.status);
    mediaLines = (await vr.text()).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const keyLine = mediaLines.find((l) => l.startsWith('#EXT-X-KEY'));
    if (keyLine) throw new Error('HLS stream is encrypted');
    const segs = mediaLines.filter((l) => !l.startsWith('#'));
    return downloadSegments(segs, vurl, target, opts);
  }
  const segs = mediaLines.filter((l) => !l.startsWith('#'));
  if (!segs.length) throw new Error('HLS playlist has no segments');
  return downloadSegments(segs, finalPlaylistUrl, target, opts);
}

async function downloadSegments(segments, baseUrl, target, opts = {}) {
  const ctrl = opts.ctrl;
  const headers = { 'User-Agent': UA, 'Referer': 'https://kodikplayer.com/' };
  const part = target + '.part';
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const out = fs.createWriteStream(part);
  let loaded = 0;
  try {
    for (let i = 0; i < segments.length; i++) {
      if (ctrl && ctrl.signal.aborted) throw new Error('cancelled');
      const url = absoluteUrl(baseUrl, segments[i]);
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
      if (opts.onProgress) opts.onProgress(Math.round(((i + 1) / segments.length) * 100), 100);
    }
  } catch (e) {
    try { out.destroy(); } catch {}
    try { await fsp.unlink(part); } catch {}
    throw e;
  }
  await new Promise((resolve, reject) => { out.once('error', reject); out.end(() => resolve()); });
  await fsp.rename(part, target);
  return loaded;
}

const downloads = new Map();
let activeDownloadCount = 0;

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

async function runDownloadBatch(task, send) {
  const episodes = parseEpisodesInput(task);
  const season = Math.max(1, Number(task.season) || 1);
  const titleName = String(task.titleName || task.title || 'Аниме').trim() || 'Аниме';
  const originalTitle = String(task.originalTitle || '').trim();
  const isMovie = !!task.isMovie;
  const root = await ensureLibraryDir();
  const folderTitle = safeName(titleName, 60);
  const fileTitle = safeName(titleName, 40);
  const titleDir = path.join(root, folderTitle);
  const seasonDir = path.join(titleDir, isMovie ? 'Фильм' : `Сезон ${season}`);
  await fsp.mkdir(seasonDir, { recursive: true });
  const metaPath = path.join(titleDir, 'aniverse.json');
  const meta = await readMeta(metaPath);
  meta.title = titleName;
  meta.originalTitle = originalTitle || meta.originalTitle || '';
  meta.cover = meta.cover || 'cover.jpg';
  meta.updatedAt = Date.now();
  meta.items = Array.isArray(meta.items) ? meta.items : [];
  if (task.coverUrl) {
    const okCover = await downloadCover(String(task.coverUrl), path.join(titleDir, 'cover.jpg'));
    if (okCover) meta.cover = 'cover.jpg';
  }
  await writeMeta(metaPath, meta);

  send({ type: 'batch', state: 'start', titleName, total: episodes.length, season, isMovie });

  for (const ep of episodes) {
    const jobKey = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const ctrl = new AbortController();
    downloads.set(jobKey, { ctrl, titleName, season, episode: ep, startedAt: Date.now() });
    const base = { jobId: jobKey, titleName, season, episode: ep, isMovie };
    const episodeLabel = isMovie ? titleName : `Сезон ${season} · серия ${ep}`;
    let target = '';
    try {
      send({ ...base, type: 'stage', stage: 'resolve', message: `Поиск потока: ${episodeLabel}` });
      const resolved = await resolveKodik({
        shikimoriId: task.shikimoriId,
        title: task.searchTitle || titleName,
        wantType: task.wantType,
        preferTranslation: task.preferTranslation,
        pickIndex: task.pickIndex,
        season,
        episode: ep
      });
      if (!resolved.ok) {
        send({ ...base, type: 'error', error: resolved.error || 'stream_not_found' });
        downloads.delete(jobKey);
        continue;
      }
      if (ctrl.signal.aborted) { downloads.delete(jobKey); send({ ...base, type: 'error', error: 'cancelled' }); continue; }
      const ext = resolved.kind === 'mp4' ? '.mp4' : '.ts';
      const fileName = isMovie
        ? `${fileTitle}${ext}`
        : `${fileTitle} - Сезон ${season} - Серия ${ep}${ext}`;
      target = path.join(seasonDir, fileName);
      const rel = path.relative(root, target).split(path.sep).join('/');
      send({ ...base, type: 'stage', stage: 'download', message: `Скачивание: ${episodeLabel}`, file: rel, kind: resolved.kind, quality: resolved.quality });
      let size = 0;
      if (resolved.kind === 'mp4' && resolved.downloadUrl) {
        size = await downloadUrlToFile(resolved.downloadUrl, target, {
          ctrl,
          expectedSize: 0,
          onProgress: (loaded, total) => send({ ...base, type: 'progress', loaded, total, file: rel })
        });
      } else if (resolved.hlsUrl) {
        size = await downloadHlsToFile(resolved.hlsUrl, target, {
          ctrl,
          onProgress: (loaded, total) => send({ ...base, type: 'progress', loaded, total, file: rel })
        });
      } else {
        throw new Error('no_download_url');
      }
      const item = {
        key: isMovie ? 'movie' : `s${season}e${ep}`,
        season: isMovie ? 0 : season,
        episode: isMovie ? 0 : ep,
        file: rel,
        title: titleName,
        translation: resolved.translation || '',
        quality: resolved.quality || 0,
        size,
        downloadedAt: Date.now()
      };
      const idx = meta.items.findIndex((x) => x && x.key === item.key);
      if (idx >= 0) meta.items[idx] = item; else meta.items.push(item);
      meta.items.sort((a, b) => ((a.season || 0) - (b.season || 0)) || ((a.episode || 0) - (b.episode || 0)));
      meta.updatedAt = Date.now();
      await writeMeta(metaPath, meta);
      downloads.delete(jobKey);
      send({ ...base, type: 'done', file: rel, size, relativePath: `/${rel}` });
    } catch (e) {
      downloads.delete(jobKey);
      const aborted = ctrl.signal.aborted || (e && e.name === 'AbortError');
      send({ ...base, type: 'error', error: aborted ? 'cancelled' : (e && e.message ? e.message : String(e)) });
      try {
        if (target && fs.existsSync(target + '.part')) await fsp.unlink(target + '.part');
      } catch {}
    }
  }

  send({ type: 'batch', state: 'finish', titleName, total: episodes.length, season, isMovie });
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
    const entry = {
      key: titleKey,
      title: meta.title || titleKey,
      originalTitle: meta.originalTitle || '',
      cover: fs.existsSync(coverPath) ? `/${titleKey}/cover.jpg` : '',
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
      items: t.items.sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || a.name.localeCompare(b.name, 'ru'))
    }))
    .filter((t) => t.items.length > 0)
    .sort((a, b) => String(a.title).localeCompare(String(b.title), 'ru'));
  return { root, files, dirs, titles };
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
    ftorClean: { ...ftorCleanStats }
  }));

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
    let target = path.resolve(String(filePath || ''));
    if (!target.startsWith(root + path.sep)) target = path.resolve(root, String(filePath || ''));
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) return { ok: false, error: 'Файл не найден' };
    const err = await shell.openPath(target);
    return { ok: !err, error: err || '' };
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

  ipcMain.handle('download:resolve-preview', async (_event, opts) => {
    try {
      const r = await resolveKodik(opts || {});
      return { ok: r.ok, error: r.error || '', sources: r.sources || [], quality: r.quality || 0, translation: r.translation || '', kind: r.kind || '' };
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
      sandbox: true,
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
            await new Promise((r) => setTimeout(r, 900));
            ui.downloadsView = state.view;
            ui.dlCards = document.querySelectorAll('#grid .dl-card').length;
            ui.dlTitle = (document.querySelector('#viewHead h2') || {}).textContent || '';
            ui.dlEpisodeButtons = document.querySelectorAll('#grid [data-dl-play]').length;
            const firstPlay = document.querySelector('#grid [data-dl-play]');
            ui.firstPlayText = firstPlay ? firstPlay.textContent : '';
            if (firstPlay) {
              firstPlay.click();
              await new Promise((r) => setTimeout(r, 2200));
              const lv = document.querySelector('#localVideo');
              const lov = document.querySelector('#localOverlay');
              ui.localOverlayOpen = !!(lov && lov.classList.contains('is-open'));
              ui.localVideoSrc = lv ? String(lv.src || '').slice(0, 80) : '';
              ui.localVideoReady = lv ? lv.readyState : null;
              ui.localVideoTime = lv && isFinite(lv.currentTime) ? Math.round(lv.currentTime * 10) / 10 : null;
              ui.localVideoDuration = lv && isFinite(lv.duration) ? Math.round(lv.duration * 10) / 10 : null;
              const closeLocal = document.querySelector('[data-dl="close-local"]');
              if (closeLocal) closeLocal.click();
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
        if (process.env.ANIVERSE_SMOKE_DOWNLOAD === '1') {
          const dl = await runDownloadBatch({
            shikimoriId: 30,
            title: 'Евангелион',
            titleName: 'Евангелион',
            originalTitle: 'Neon Genesis Evangelion',
            wantType: 'anime-serial',
            coverUrl: process.env.ANIVERSE_SMOKE_COVER || '',
            season: 1,
            episodes: [Number(process.env.ANIVERSE_SMOKE_EPISODE || 2)],
            isMovie: false
          }, (p) => {
            if (p && (p.type === 'done' || p.type === 'error' || p.type === 'batch' || p.type === 'stage')) {
              console.log('SMOKE_DL ' + JSON.stringify(p));
            }
          });
          const scan = await scanLibrary();
          console.log('SMOKE_DL_SCAN ' + JSON.stringify({ titles: scan.titles.length, files: scan.files.map(f => f.rel) }));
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
