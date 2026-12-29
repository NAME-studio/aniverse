const KODIK_TOKEN = '56a768d08f43091901c44b54fe970049';
const KODIK_API = 'https://kodik-api.com/search';
const KODIK_PLAYER_ORIGIN = 'https://kodikplayer.com';
const KODIK_REFERER = 'https://name-studio.github.io/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Hosts that only ever serve ads/trackers inside the Kodik player (plus the
// classic popunder/clickbait networks that kept leaking through in v0.4.49).
const AD_HOST_RE = /(^|\.)(serving-sys\.ru|serving-sys\.com|buzzoola\.com|ufouxbwn\.com|vuegenesisvue\.com|trafficbass\.com|umwiba\.com|suprion\.ru|warthunder\.com|warthunder\.ru|googlesyndication\.com|doubleclick\.net|adfox\.ru|adfox\.yandex\.ru|yandexadexchange\.net|adriver\.ru|admitad\.com|ad\.mail\.ru|ads\.vk\.com|ad\.vk\.com|exoclick\.com|exosrv\.com|juicyads\.com|trafficjunky\.net|popads\.net|propellerads\.com|onclickads\.net|adskeeper\.com|adskeeper\.co\.uk|mgid\.com|marketgid\.com|marketgid\.ru|criteo\.com|criteo\.net|rlcdn\.com|adnxs\.com|taboola\.com|outbrain\.com|betweendigital\.com|otm-r\.com|relap\.io|smi2\.ru|smi2\.net|luxup\.ru|admixer\.net|gnezdo\.ru|directadvert\.ru|sape\.ru|yadro\.ru|mediasniper\.ru|clickadu\.com|hilltopads\.net|adcash\.com|adsterra\.com|bidgear\.com|bidvertiser\.com|revcontent\.com|zergnet\.com|mgid\.ru|buzzoola\.ru|an\.yandex\.ru)$/i;

function isAdUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (!/^https?:$/.test(u.protocol)) return false;
    if (AD_HOST_RE.test(u.hostname)) return true;
    if (u.hostname === 'an.yandex.ru' && /^\/ads?\//.test(u.pathname)) return true;
  } catch {}
  return false;
}

function decodeKodikUrl(src) {
  const rot = String(src || '').replace(/[a-zA-Z]/g, (c) => {
    let code = c.charCodeAt(0);
    const base = c <= 'Z' ? 90 : 122;
    code += 18;
    if (code > base) code -= 26;
    return String.fromCharCode(code);
  });
  return Buffer.from(rot, 'base64').toString('utf8');
}

function ensureHttpsUrl(value) {
  const u = String(value || '').trim();
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('http://')) return 'https://' + u.slice(7);
  return u;
}

async function fetchT(url, opts = {}, ms = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { redirect: 'follow', ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function kodikSearch({ shikimoriId, title, wantType }) {
  const doSearch = async (extra) => {
    const params = new URLSearchParams({
      token: KODIK_TOKEN,
      limit: '20',
      with_episodes: 'true',
      include_material_data: 'true',
      ...extra
    });
    const res = await fetchT(KODIK_API, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
      },
      body: params.toString()
    }, 9000);
    if (!res.ok) throw new Error('kodik_api_' + res.status);
    const json = await res.json();
    return Array.isArray(json && json.results) ? json.results : [];
  };
  const filter = (list) => list.filter((r) => r && r.link && r.type && (!wantType || r.type === wantType));
  let results = [];
  let lastErr = null;
  if (shikimoriId) {
    try {
      results = filter(await doSearch({ shikimori_id: String(shikimoriId), ...(wantType ? { type: wantType } : {}) }));
    } catch (e) {
      lastErr = e;
    }
  }
  if (!results.length && title) {
    try {
      results = filter(await doSearch({ title, ...(wantType ? { type: wantType } : {}) }));
      lastErr = null;
    } catch (e) {
      if (!lastErr) lastErr = e;
    }
  }
  if (!results.length && lastErr) throw lastErr;
  return results;
}

function parseVar(html, name) {
  const m = new RegExp('var\\s+' + name + '\\s*=\\s*"([^"]*)"').exec(html);
  return m ? m[1] : '';
}

function parseVInfo(html) {
  const get = (name) => {
    const m = new RegExp('vInfo\\.' + name + "\\s*=\\s*'([^']*)'").exec(html);
    return m ? m[1] : '';
  };
  return { type: get('type'), hash: get('hash'), id: get('id') };
}

function parseUrlParamsSigns(html) {
  const m = /var\s+urlParams\s*=\s*'([^']+)'/.exec(html);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1].replace(/\\'/g, "'"));
    return {
      domain: parsed.d || '',
      d_sign: parsed.d_sign || '',
      pd: parsed.pd || '',
      pd_sign: parsed.pd_sign || '',
      ref: parsed.ref || '',
      ref_sign: parsed.ref_sign || ''
    };
  } catch {
    return null;
  }
}

function choosePageUrl(pick, season, episode) {
  const seasons = pick && pick.seasons && typeof pick.seasons === 'object' ? pick.seasons : {};
  const keys = Object.keys(seasons).filter((k) => /^\d+$/.test(k));
  let seasonKey = '';
  const ep = Math.max(1, Number(episode) || 1);
  let pageUrl = ensureHttpsUrl(pick.link);
  if (keys.length) {
    const wanted = String(Math.max(1, Number(season) || 1));
    if (!keys.includes(wanted)) {
      return { pageUrl: null, seasonKey: wanted, episode: ep, error: 'season_not_found', availableSeasons: keys.map(Number).sort((a, b) => a - b) };
    }
    seasonKey = wanted;
    const seasonObj = seasons[seasonKey] || {};
    const eps = seasonObj.episodes && typeof seasonObj.episodes === 'object' ? seasonObj.episodes : {};
    const epKeys = Object.keys(eps).filter((k) => /^\d+$/.test(k)).map(Number).sort((a, b) => a - b);
    if (epKeys.length) {
      if (!eps[String(ep)]) return { pageUrl: null, seasonKey, episode: ep, error: 'episode_not_found', availableEpisodes: epKeys };
      pageUrl = ensureHttpsUrl(eps[String(ep)]);
    } else {
      const keyNum = Number(seasonKey) || 0;
      if (keyNum > 1) pageUrl += (pageUrl.includes('?') ? '&' : '?') + `season=${seasonKey}`;
    }
  }
  return { pageUrl, seasonKey: seasonKey || String(Math.max(1, Number(season) || 1)), episode: ep, error: '' };
}

async function probeDirect(url) {
  if (!url) return false;
  try {
    const res = await fetchT(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://kodikplayer.com/', 'Range': 'bytes=0-1' }
    }, 8000);
    try { await res.arrayBuffer(); } catch {}
    return res.ok || res.status === 206;
  } catch {
    return false;
  }
}

async function resolveKodik(options = {}) {
  const season = Math.max(1, Number(options.season) || 1);
  const episode = Math.max(1, Number(options.episode) || 1);
  const wantType = options.wantType || '';
  let results;
  try {
    results = await kodikSearch({ shikimoriId: options.shikimoriId, title: options.title, wantType });
  } catch (e) {
    return { ok: false, error: 'api_unreachable', detail: e && e.message ? e.message : String(e), sources: [] };
  }
  if (!results.length) return { ok: false, error: 'not_found', sources: [] };
  const sources = results.map((r, i) => ({
    index: i,
    title: (r.translation && r.translation.title) || '',
    id: r.translation && r.translation.id != null ? String(r.translation.id) : ''
  }));
  let idx = -1;
  if (options.pickIndex !== null && options.pickIndex !== undefined && Number.isInteger(Number(options.pickIndex))) idx = Number(options.pickIndex);
  if (!(idx >= 0 && idx < results.length) && options.preferTranslation) {
    const saved = String(options.preferTranslation);
    const savedTitle = saved.split('|')[1] || '';
    let hit = results.findIndex((r) => `${(r.translation && r.translation.id != null) ? r.translation.id : ''}|${(r.translation && r.translation.title) || ''}` === saved);
    if (hit < 0 && savedTitle) hit = results.findIndex((r) => String((r.translation && r.translation.title) || '') === savedTitle);
    if (hit >= 0) idx = hit;
  }
  if (!(idx >= 0 && idx < results.length)) idx = 0;
  const pick = results[idx];
  const page = choosePageUrl(pick, season, episode);
  if (!page.pageUrl) {
    return {
      ok: false,
      error: page.error || 'episode_not_found',
      sources,
      pickIndex: idx,
      season: page.seasonKey,
      episode: page.episode,
      availableSeasons: page.availableSeasons || [],
      availableEpisodes: page.availableEpisodes || []
    };
  }
  let html = '';
  try {
    const pageRes = await fetchT(page.pageUrl, {
      headers: { 'User-Agent': UA, 'Referer': KODIK_REFERER, 'Accept': 'text/html,application/xhtml+xml' }
    }, 10000);
    if (!pageRes.ok) return { ok: false, error: 'page_' + pageRes.status, sources, pickIndex: idx };
    html = await pageRes.text();
  } catch (e) {
    return { ok: false, error: 'page_unreachable', sources, pickIndex: idx };
  }
  const vInfo = parseVInfo(html);
  let signs = {
    domain: parseVar(html, 'domain'),
    d_sign: parseVar(html, 'd_sign'),
    pd: parseVar(html, 'pd'),
    pd_sign: parseVar(html, 'pd_sign'),
    ref: parseVar(html, 'ref'),
    ref_sign: parseVar(html, 'ref_sign')
  };
  if (!signs.domain || !signs.d_sign) {
    const fb = parseUrlParamsSigns(html);
    if (fb) signs = fb;
  }
  if (!vInfo.type || !vInfo.hash || !vInfo.id || !signs.d_sign) {
    return { ok: false, error: 'player_changed', sources, pickIndex: idx };
  }
  const postFtor = async (s) => {
    const body = new URLSearchParams({
      d: s.domain,
      d_sign: s.d_sign,
      pd: s.pd || 'kodikplayer.com',
      pd_sign: s.pd_sign,
      ref: s.ref || KODIK_REFERER,
      ref_sign: s.ref_sign,
      type: vInfo.type,
      hash: vInfo.hash,
      id: vInfo.id,
      cdn_is_working: 'true'
    });
    return fetchT(KODIK_PLAYER_ORIGIN + '/ftor', {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Referer': page.pageUrl,
        'Origin': KODIK_PLAYER_ORIGIN,
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
      },
      body: body.toString()
    }, 10000);
  };
  let ftor;
  try {
    ftor = await postFtor(signs);
    if (!ftor.ok) {
      const fb = parseUrlParamsSigns(html);
      if (fb) ftor = await postFtor(fb);
    }
    if (!ftor.ok) return { ok: false, error: 'ftor_' + ftor.status, sources, pickIndex: idx };
  } catch (e) {
    return { ok: false, error: 'ftor_unreachable', sources, pickIndex: idx };
  }
  let data;
  try { data = await ftor.json(); } catch { return { ok: false, error: 'ftor_json', sources, pickIndex: idx }; }
  const links = data && data.links && typeof data.links === 'object' ? data.links : {};
  const decoded = [];
  Object.keys(links).forEach((q) => {
    const arr = Array.isArray(links[q]) ? links[q] : [];
    arr.forEach((item) => {
      if (!item || !item.src) return;
      try {
        const url = ensureHttpsUrl(decodeKodikUrl(item.src));
        if (/^https?:\/\//i.test(url)) decoded.push({ quality: Number(q) || 0, url, type: item.type || '' });
      } catch {}
    });
  });
  if (!decoded.length) return { ok: false, error: 'no_stream', sources, pickIndex: idx };
  decoded.sort((a, b) => b.quality - a.quality);
  let candidates = decoded;
  const maxQ = Number(options.maxQuality) || 0;
  if (maxQ > 0) {
    const limited = decoded.filter((d) => d.quality <= maxQ);
    if (limited.length) candidates = limited;
  }
  const chosen = candidates[0];
  let hlsUrl = null;
  let directUrl = null;
  const hlsIdx = chosen.url.indexOf(':hls:');
  if (hlsIdx >= 0) {
    directUrl = chosen.url.slice(0, hlsIdx);
    hlsUrl = chosen.url;
  } else if (/\.m3u8(\?|$)/i.test(chosen.url)) {
    hlsUrl = chosen.url;
  } else {
    directUrl = chosen.url;
  }
  let directOk = false;
  if (directUrl) directOk = await probeDirect(directUrl);
  if (directOk) {
    return {
      ok: true,
      kind: 'mp4',
      streamUrl: directUrl,
      downloadUrl: directUrl,
      hlsUrl,
      quality: chosen.quality,
      translation: (pick.translation && pick.translation.title) || '',
      aka: (pick.material_data && pick.material_data.title) || '',
      pickIndex: idx,
      sources,
      season: page.seasonKey,
      episode: page.episode
    };
  }
  if (hlsUrl) {
    return {
      ok: true,
      kind: 'hls',
      streamUrl: hlsUrl,
      downloadUrl: directUrl || null,
      hlsUrl,
      quality: chosen.quality,
      translation: (pick.translation && pick.translation.title) || '',
      aka: (pick.material_data && pick.material_data.title) || '',
      pickIndex: idx,
      sources,
      season: page.seasonKey,
      episode: page.episode
    };
  }
  return { ok: false, error: 'no_stream', sources, pickIndex: idx };
}

module.exports = { resolveKodik, isAdUrl, decodeKodikUrl, ensureHttpsUrl, UA };
