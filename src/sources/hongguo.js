// 红果 via the official website (hongguoduanju.com). Player pages are server-rendered
// and embed the series' details. Until November 2026 they also listed every episode id;
// since then they list only the publicly shown episodes, as opaque `v1_...` tokens, so the
// full list comes from the App's detail endpoint (upstream 8.5) and the tokens are only
// used to ask the website's public stream.
import { CancelToken, getJson, getText, request, memo, withQuery } from '../lib/http.js';
import { decodeHtml, httpsUrl, isPublicMediaUrl, readRouterData, uniqueBy } from './util.js';
import { fetchAppPlayUrl, fetchAppEpisodeList, fetchAppSearch } from './app-source.js';

const SITE = 'https://hongguoduanju.com';
const episodesCache = memo(60000, 32);
const playCache = memo(30000, 64);

function normalizeVideoUrl(raw) {
  return String(raw || '')
    .replace(/\\u002F/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&')
    .replace(/([?&])Range=[^&]*/gi, '$1')
    .replace(/[?&]$/, '');
}

function fetchSiteHtml(url, options = {}) {
  return getText(url, Object.assign({ timeout: 20000 }, options, { headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } }));
}

const WEB_TOKEN = /^v\d+_[A-Za-z0-9_-]{8,128}$/;

/**
 * The series in a player or detail page → episode list; throws when the page is not this
 * series. `complete` is false when the page lists fewer episodes than the series has, or
 * lists them as public tokens (`web_tokens`, by episode order) instead of episode ids.
 */
export function parseEpisodeListHtml(html, seriesId) {
  const loader = readRouterData(html).loaderData || {};
  const data = loader['player_(series_id)/page'] || loader['player_(series_id)/(vid)/page'] || loader.detail_page;
  const detail = data && data.seriesDetail;
  // Identity and episodes come from the current player's own object, never from recommendations.
  if (!data || data.isSuccess === false || !detail || String(detail.series_id) !== String(seriesId) ||
      (data.series_id != null && String(data.series_id) !== String(seriesId))) {
    throw new Error('红果官网返回的剧集与请求不一致，请稍后重试');
  }
  if (!Array.isArray(detail.vid_list)) throw new Error('红果官网未返回分集数据，请稍后重试');
  const vids = detail.vid_list.map(String);
  const tokens = vids.length > 0 && vids.every(v => WEB_TOKEN.test(v));
  if ((!tokens && vids.some(v => !/^\d{1,30}$/.test(v))) || new Set(vids).size !== vids.length) throw new Error('红果分集数据异常，请稍后重试');
  if (!vids.length) throw new Error('红果分集列表为空');
  const text = value => typeof value === 'string' ? value : '';
  const accessible = /^\d+$/.test(String(detail.accessible_episode_cnt)) ? Math.min(Number(detail.accessible_episode_cnt), vids.length) : null;
  const count = Number(detail.episode_cnt) || Number(detail.series_episode_info && detail.series_episode_info.episode_cnt) || 0;
  return {
    series_id: String(seriesId),
    series_title: text(detail.series_name) || text(detail.series_title) || '未命名短剧',
    cover: text(detail.series_cover),
    intro: text(detail.series_intro),
    tags: Array.isArray(detail.tags) ? detail.tags.filter(t => typeof t === 'string').slice(0, 6) : [],
    total: tokens ? 0 : vids.length,
    web_accessible_episodes: accessible,
    web_tokens: tokens ? vids : null,
    listed: vids.length,
    episode_count: count,
    complete: !tokens && vids.length >= count,
    // Episodes past the web range are still attempted through the App source.
    episodes: tokens ? [] : vids.map((vid, i) => ({ vid, vid_index: i + 1, title: '', locked: false })),
    source: 'hongguo',
  };
}

// Some player pages come from a CDN edge that hangs or resets the connection while the
// detail page of the same series is fine (upstream 3.6). Each round asks both pages and
// keeps the first valid list; a round that has not answered after EPISODE_HEDGE_MS, or
// that fails, starts another on fresh connections. TV networks are slower than upstream's
// desktop, so the rounds keep the old 20 s limit instead of 1.5 s / 3.5 s cut-offs.
export const EPISODE_HEDGE_MS = 3000;
const EPISODE_ROUNDS = 3;
const EPISODE_BUDGET = 20000;

// Upstream 3.6 no longer shows raw "aborted"; a TV shows a sentence instead of "请求超时".
function episodeLoadError(errors) {
  const say = error => {
    const message = (error && error.message) || '';
    if (/^HTTP \d+$/.test(message)) return '红果官网暂不可用（' + message + '）';
    return /红果/.test(message) ? message : '红果分集加载超时或连接中断';
  };
  const first = say(errors[0]);
  const last = say(errors[errors.length - 1]);
  return new Error(first === last ? first + '，请重试' : first + '；重试失败：' + last);
}

function fetchEpisodeRound(seriesId, timeout, cancel) {
  const id = encodeURIComponent(seriesId);
  return new Promise((resolve, reject) => {
    let failed = 0;
    let firstError = null;
    [SITE + '/player/' + id, SITE + '/detail?series_id=' + id].forEach(url => {
      fetchSiteHtml(url, { timeout, cancel }).then(html => parseEpisodeListHtml(html, seriesId)).then(resolve, error => {
        firstError = firstError || error;
        if (++failed === 2) reject(firstError);
      });
    });
  });
}

function fetchEpisodeListFromWeb(seriesId, { hedgeMs = EPISODE_HEDGE_MS, budget = EPISODE_BUDGET } = {}) {
  const deadline = Date.now() + budget;
  return new Promise((resolve, reject) => {
    const tokens = [];
    const errors = [];
    let running = 0;
    let done = false;
    let timer = null;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      tokens.forEach(token => token.cancel());
      fn(value);
    };
    const launch = () => {
      clearTimeout(timer);
      const left = deadline - Date.now();
      if (done || tokens.length >= EPISODE_ROUNDS || left < 1000) {
        if (!running) finish(reject, episodeLoadError(errors));
        return;
      }
      const token = new CancelToken();
      tokens.push(token);
      running++;
      fetchEpisodeRound(seriesId, left, token).then(value => finish(resolve, value), error => {
        running--;
        errors.push(error);
        if (!done) launch();
      });
      timer = setTimeout(launch, hedgeMs);
    };
    launch();
  });
}

// Upstream 8.5: the website's list is used when it is the whole series. Otherwise (it now
// lists only the few public episodes) the episodes come from the App's detail endpoint, and
// the website still supplies the title, tags, public range and public tokens. Upstream asks
// its openhongguo provider first, which the TV cannot run (WebAssembly).
async function fetchEpisodeListFresh(seriesId, options) {
  let web = null;
  let webError = null;
  try { web = await fetchEpisodeListFromWeb(seriesId, options); } catch (error) { webError = error; }
  if (web && web.complete) return web;
  let app;
  try {
    app = await fetchAppEpisodeList(seriesId);
  } catch (error) {
    if (webError) throw webError;
    const why = error && error.network ? '网络连接失败' : error && error.rejected ? 'App 接口拒绝了请求' : 'App 接口未返回完整分集';
    throw new Error('红果官网只列出 ' + web.listed + (web.episode_count ? ' / ' + web.episode_count : '') + ' 集，' + why + '，请稍后重试');
  }
  const accessible = web && typeof web.web_accessible_episodes === 'number' ? Math.min(web.web_accessible_episodes, app.total) : null;
  return {
    series_id: app.series_id,
    series_title: (web && web.series_title) || app.series_title || '未命名短剧',
    // A website answer without a cover keeps the one the list showed (upstream 5.8).
    cover: web ? web.cover : app.cover,
    intro: (web && web.intro) || app.intro,
    tags: web ? web.tags : [],
    total: app.total,
    web_accessible_episodes: accessible,
    web_tokens: web && web.web_tokens,
    episodes: app.episodes,
    source: 'hongguo',
  };
}

// Play lookups need a series' public range and tokens, not its newest episodes: they reuse
// the last list for five minutes (upstream 8.5 keeps tokens that long), so a lookup made a
// minute after the list was shown does not ask the website and the App for it again.
const SERIES_FOR_PLAY_MS = 5 * 60 * 1000;
const seriesForPlay = new Map();
function rememberSeries(list) {
  seriesForPlay.delete(list.series_id);
  seriesForPlay.set(list.series_id, { list, until: Date.now() + SERIES_FOR_PLAY_MS });
  if (seriesForPlay.size > 16) seriesForPlay.delete(seriesForPlay.keys().next().value);
  return list;
}

export function fetchEpisodeList(seriesId, options = {}) {
  return episodesCache('episodes:' + seriesId, () => fetchEpisodeListFresh(String(seriesId), options).then(rememberSeries), options.force);
}

/**
 * The clear MP4 of exactly this episode from a player page, or ''. The page also lists
 * recommended videos, so the address must come from the VideoObject bound to this
 * player, and the page model must confirm the episode is publicly playable and not protected.
 */
export function pickWebMedia(html, vid, sid) {
  let data;
  try { data = (readRouterData(html).loaderData || {})['player_(series_id)/(vid)/page']; } catch (_) { return ''; }
  const actualSid = String((data && data.series_id) || '');
  const seo = data && data.publicVideoSeo;
  if (!data || data.isSuccess === false || String(data.vid) !== String(vid) || !/^\d+$/.test(actualSid) ||
      (sid && actualSid !== String(sid)) || String(data.seriesDetail && data.seriesDetail.series_id) !== actualSid ||
      !seo || seo.available !== true || String(seo.itemId) !== String(vid) || String(seo.seriesId) !== actualSid ||
      // A protected page's public file is a ~10 s preview, even when its metadata claims the full length.
      data.protectedPlayback === true) return '';
  const matchesPlayer = (value, media) => {
    try {
      const target = new URL(value);
      return target.origin === SITE && !target.username && !target.password &&
        (target.pathname === '/player/' + actualSid + '/' + String(vid) ||
          // The canonical series URL omits vid, so the site's own media path must name this episode.
          (target.pathname === '/player/' + actualSid && media.origin === SITE &&
            media.pathname.indexOf('/video/public/' + String(vid) + '/') === 0));
    } catch (_) { return false; }
  };
  const scripts = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = scripts.exec(html))) {
    if (!/\btype\s*=\s*["']application\/ld\+json["']/i.test(m[1])) continue;
    let video;
    try { video = JSON.parse(m[2]); } catch (_) { continue; }
    if (!video || video['@type'] !== 'VideoObject') continue;
    const url = mediaUrl(normalizeVideoUrl(video.contentUrl));
    if (!url) continue;
    const media = new URL(url);
    if (matchesPlayer(video.url, media) && (!video['@id'] || matchesPlayer(video['@id'], media))) return url;
  }
  return '';
}

function mediaUrl(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && isPublicMediaUrl(url.href) ? url.href : '';
  } catch (_) { return ''; }
}

async function fetchPlayUrlFromWeb(vid, sid) {
  const candidates = [];
  if (sid) candidates.push(SITE + '/player/' + encodeURIComponent(sid) + '/' + encodeURIComponent(vid));
  candidates.push(SITE + '/player/_/' + encodeURIComponent(vid));
  for (const url of candidates) {
    try {
      const videoUrl = pickWebMedia(await fetchSiteHtml(url), vid, sid);
      if (videoUrl) return { url: videoUrl, contentKey: null, codec: '', quality: '', source: 'web', vid: String(vid) };
    } catch (_) { /* try the next form, then the App source */ }
  }
  return null;
}

// Upstream 8.0: the endpoint the website's own player asks when a page is protected. For
// the episodes the site shows publicly it answers with the full episode as a clear
// 360 x 640 H.264 MP4 (not the ~10 s preview of the page's metadata), and it kept
// answering in November 2026 while every App endpoint returned empty bodies.
const PUBLIC_FALLBACK_API = SITE + '/api/video/protected/fallback-play-info';

/**
 * The website's public stream for `vid`, or null when the answer is unusable. Rejects with
 * `publicLimited` when the site does not offer the episode publicly (HTTP 403). Upstream
 * 8.5: `item` is what the site is asked for, the episode's public token from the series
 * page (`v1_...`) where there is one, since the site stopped answering to episode ids.
 */
export async function fetchPublicFallbackPlayUrl(vid, item = vid) {
  if (!/^\d{1,30}$/.test(String(vid)) || !(/^\d{1,30}$/.test(String(item)) || WEB_TOKEN.test(String(item)))) return null;
  let payload;
  try {
    payload = await getJson(PUBLIC_FALLBACK_API, {
      method: 'POST', timeout: 6000, headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: String(item) }),
    });
  } catch (error) {
    if (error && error.status === 403) throw Object.assign(new Error('官网公开片源不提供本集'), { publicLimited: true });
    throw error;
  }
  if (!payload || typeof payload !== 'object') return null;
  const status = payload.base_resp && payload.base_resp.StatusCode != null ? payload.base_resp.StatusCode : payload.code;
  if (Number(status || 0) !== 0) return null;
  let media;
  try { media = new URL(normalizeVideoUrl(payload.main_url)); } catch (_) { return null; }
  if (media.protocol !== 'https:' || media.username || media.password || !isPublicMediaUrl(media.href) ||
      !/(^|\.)(?:qznovelvod|fqnovelvod|douyinvod)\.com$/i.test(media.hostname)) return null;
  const expires = Number(payload.url_expire);
  if (isFinite(expires) && expires > 0 && expires * 1000 <= Date.now() + 5000) return null;
  return { url: media.href, contentKey: null, codec: 'h264', quality: '360p', source: 'web', vid: String(vid) };
}

// Episodes whose website CDN address just failed to load, until when (ms).
const failedWebMedia = new Map();

/**
 * The website's media address for `vid` failed to play. For a few minutes, lookups prefer
 * the App source, keeping the website only as a last resort.
 */
export function markWebMediaFailure(vid) {
  failedWebMedia.delete(String(vid));
  failedWebMedia.set(String(vid), Date.now() + 5 * 60 * 1000);
  if (failedWebMedia.size > 128) failedWebMedia.delete(failedWebMedia.keys().next().value);
}

async function fetchPlayInfoFresh(vid, sid, skipWeb) {
  // Only trust the web page for episodes inside the web-accessible range; past it the
  // page may embed a preview of another episode.
  let series = null;
  const kept = sid && seriesForPlay.get(sid);
  if (kept && kept.until > Date.now()) series = kept.list;
  else if (sid) { try { series = await fetchEpisodeList(sid); } catch (_) {} }
  const index = series ? series.episodes.findIndex(e => e.vid === String(vid)) : -1;
  const accessible = series ? series.web_accessible_episodes : null;
  const inWebRange = !(typeof accessible === 'number' && index >= accessible);
  // Upstream 8.5: a site that lists public tokens has no page per episode id (HTTP 404), so
  // the pages are not asked; the token asks for the public stream below instead.
  const tokens = series && series.web_tokens;
  const token = (tokens && index >= 0 && tokens[series.episodes[index].vid_index - 1]) || '';
  const webPages = inWebRange && !tokens;
  if (webPages && !skipWeb) {
    const web = await fetchPlayUrlFromWeb(vid, sid);
    if (web) return web;
  }
  let appError = null;
  try {
    return await fetchAppPlayUrl(String(vid));
  } catch (error) { appError = error; /* fall through to an explanatory error */ }
  // A CDN hiccup changes the order of the sources, not whether the website has the episode.
  if (webPages && skipWeb) {
    const web = await fetchPlayUrlFromWeb(vid, sid);
    if (web) return web;
  }
  // Upstream 8.0/8.1: when the App gave nothing, the website's public 360P stream of the
  // whole episode is the last resort. It comes after the App so that it never replaces a
  // better App stream. An episode that only exists as ByteVC2 may still play this way.
  let publicLimited = false;
  try {
    const fallback = await fetchPublicFallbackPlayUrl(vid, token || vid);
    if (fallback) return fallback;
  } catch (error) { publicLimited = !!(error && error.publicLimited); }
  if (appError && appError.network) throw new Error('网络连接失败，未能获取播放地址，请检查电视网络后重试');
  // Upstream 5.6: an episode that only exists as ByteVC2 will not play however often it is retried.
  if (appError && appError.code === 'UNSUPPORTED_CODEC') throw Object.assign(new Error(appError.message), { appRejected: true });
  // Upstream 5.7: when the App refused the request, automatic retries (prefetch) stop.
  const rejected = { appRejected: !!(appError && appError.rejected) };
  if (!inWebRange) {
    const range = accessible > 0 ? '仅提供前 ' + accessible + ' 集' : '暂未提供可播放分集';
    // `notOffered`: the player offers to look for the series on the other sources.
    throw Object.assign(new Error('红果官网当前' + range + '，第 ' + (index + 1) + ' 集没有可用的播放地址。可以查找其他来源，或在红果官方 App 观看。'), rejected, { notOffered: true });
  }
  // Upstream 8.1: the site said outright that this episode is not public.
  if (publicLimited) throw Object.assign(new Error('官网公开片源不提供本集，备用接口也未返回播放地址。请稍后重试；若该集只对官方 App 开放，请在官方 App 观看。'), rejected, { notOffered: true });
  throw Object.assign(new Error('红果官网与备用接口均未提供播放地址，请稍后重试'), rejected);
}

// A chosen quality needs the App source: the website gives one stream of unknown size.
async function fetchPlayInfoAtQuality(vid, quality) {
  try {
    return await fetchAppPlayUrl(vid, { quality });
  } catch (error) {
    if (error && error.network) throw new Error('网络连接失败，未能获取播放地址，请检查电视网络后重试');
    if (error && error.code === 'UNSUPPORTED_CODEC') throw Object.assign(new Error(error.message), { appRejected: true });
    const reason = error && error.quality ? error.message : '备用接口未提供 ' + quality.toUpperCase() + ' 片源，未自动降级';
    throw new Error(reason + '。可在「设置」里把红果清晰度改为「自动」后重试。');
  }
}

/**
 * `options.force` looks the address up again instead of reusing a recent one.
 * `options.quality`: 'auto', '720p' or '1080p' (see fetchAppPlayUrl).
 */
export function fetchPlayInfo(vid, sid, options = {}) {
  const quality = options.quality === '720p' || options.quality === '1080p' ? options.quality : 'auto';
  if (quality !== 'auto') {
    return playCache('play:' + vid + ':' + quality, () => fetchPlayInfoAtQuality(String(vid), quality), options.force);
  }
  const skipWeb = (failedWebMedia.get(String(vid)) || 0) > Date.now();
  return playCache('play:' + (sid || '') + ':' + vid + (skipWeb ? ':fallback' : ''),
    () => fetchPlayInfoFresh(String(vid), sid ? String(sid) : '', skipWeb), options.force);
}

/** Numeric series id, a hongguoduanju.com URL, or share text containing a link → series id. */
export async function resolveSeriesId(input) {
  const trimmed = String(input || '').trim();
  if (/^\d{1,30}$/.test(trimmed)) return trimmed;
  const linkMatch = trimmed.match(/https?:\/\/[^\s<>"'，。！？；、【】（）]+/i);
  if (!linkMatch) throw new Error('请输入剧集 ID 或分享链接');
  const res = await request(linkMatch[0].replace(/[),.;!]+$/, ''), { responseType: 'text', timeout: 20000 });
  const url = new URL(res.url);
  const direct = url.searchParams.get('video_series_id') || url.searchParams.get('series_id');
  if (/^\d{1,30}$/.test(direct || '')) return direct;
  const player = url.pathname.match(/^\/player\/(\d{1,30})(?:\/|$)/);
  if (player) return player[1];
  const body = typeof res.data === 'string' ? res.data : '';
  const m = body.match(/video_series_id=(\d{1,30})(?!\d)/) || body.match(/"(?:video_id|series_id)"\s*:\s*"(\d{1,30})"/);
  if (m) return m[1];
  throw new Error('无法从链接解析剧集 ID');
}

// The search page is an empty shell; its script fetches this endpoint. It pages 10 results at a time and sometimes hangs or
// answers 502, so each page gets one retry and successful pages are kept for a minute.
const SEARCH_API = SITE + '/api/search/result';
const searchCache = memo(60000, 30);
export const SEARCH_MAX_PAGE = 50;

function searchError(message, retry) {
  const error = new Error(message);
  error.retry = retry;
  return error;
}

function searchCount(video) {
  const n = Number(video && video.episode_cnt);
  if (Number.isInteger(n) && n > 0) return n;
  const m = String((video && video.episode_right_text) || '').match(/(\d+)\s*集/);
  return m ? Number(m[1]) : 0;
}

/** The endpoint's JSON → { results, total, totalPages, page, hasMore }; throws on an unusable answer. */
export function parseSearchResponse(payload) {
  if (payload == null || payload === '' || typeof payload === 'string') throw searchError('红果搜索服务暂不可用，请稍后重试', true);
  if (typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.searchList)) {
    if (payload && typeof payload.code === 'string') throw searchError('红果搜索服务暂不可用（' + (payload.message || payload.code) + '）', true);
    throw searchError('红果搜索返回异常数据，接口可能已变化', false);
  }
  const results = uniqueBy(payload.searchList.map(item => {
    const data = item && item.video_data;
    const v = data && typeof data === 'object' && Object.keys(data).length ? data : (item || {});
    // Some entries leave video_data empty and carry the series id in `keyword`.
    const id = String(v.series_id || (item && item.series_id) || (item && item.keyword) || '').trim();
    const title = decodeHtml(String(v.series_title || v.series_name || (item && item.name) || '')).trim();
    const tags = Array.isArray(v.category_list) ? v.category_list : Array.isArray(v.tags) ? v.tags : [];
    return {
      series_id: id,
      series_title: title,
      cover: httpsUrl(normalizeVideoUrl(v.series_cover || v.cover || '')),
      episode_count: searchCount(v),
      tags: tags.map(t => typeof t === 'string' ? t : t && t.name).filter(t => typeof t === 'string' && t).slice(0, 4),
      intro: typeof v.series_intro === 'string' ? decodeHtml(v.series_intro) : '',
      heat: v.hot_score_data && typeof v.hot_score_data.text === 'string' ? v.hot_score_data.text : '',
      source: 'hongguo',
    };
  }).filter(r => /^\d{6,30}$/.test(r.series_id) && r.series_title), r => r.series_id);
  // Entries were returned but none could be read: the format changed, which is not "no results".
  if (!results.length && payload.searchList.length) throw searchError('红果搜索结果无法识别，接口可能已变化', false);
  const num = (value, min) => { const n = Number(value); return Number.isFinite(n) && n >= min ? n : null; };
  return {
    results,
    total: num(payload.totalCount, 0) == null ? results.length : num(payload.totalCount, 0),
    totalPages: num(payload.totalPages, 0) || 0,
    page: num(payload.pageNum, 1) || 1,
    hasMore: payload.hasMore === true,
  };
}

/** One series of the App's search → the same shape as a website result. */
function appSearchResult(v) {
  const detail = v.video_detail;
  let categories = [];
  try { categories = JSON.parse(v.category_schema || detail.category_schema || '[]'); } catch (_) {}
  return {
    series_id: String(v.series_id || detail.series_id_str || '').trim(),
    // `title` is the name the search matched; a renamed series has another one in its detail.
    series_title: decodeHtml(String(v.title || detail.series_title || '')).trim(),
    cover: httpsUrl(normalizeVideoUrl(detail.series_cover || v.cover || '')),
    episode_count: searchCount(v) || searchCount(detail),
    tags: (Array.isArray(categories) ? categories : []).map(c => c && c.name).filter(t => typeof t === 'string' && t).slice(0, 4),
    intro: typeof detail.series_intro === 'string' ? decodeHtml(detail.series_intro) : '',
    heat: /热度/.test(v.rec_text) ? String(v.rec_text) : '',
    source: 'hongguo',
  };
}

// Since December 2026 the website turns away search requests without the tokens its own page
// script makes (HTTP 444). The App's search answers then (desktop player 1.2.38), and the
// website is not asked again for a while.
const SITE_REFUSED_MS = 600000;
let siteRefusedUntil = 0;
// The App pages by a cursor from the page before: keyword → { page: cursor }.
const appCursors = new Map();

async function fetchAppSearchPage(kw, page, deadline) {
  const limit = Math.min(deadline || Infinity, Date.now() + 10000);
  let cursors = page > 1 ? appCursors.get(kw) : null;
  // The first page, or the website answered the earlier ones: start from the App's first page.
  if (!cursors || !(page in cursors)) cursors = { 1: null };
  let at = page in cursors ? page : 1;
  for (; ; at++) {
    const answer = await fetchAppSearch(kw, cursors[at], limit);
    if (answer.next) cursors[at + 1] = answer.next;
    appCursors.delete(kw);
    appCursors.set(kw, cursors);
    if (appCursors.size > 30) appCursors.delete(appCursors.keys().next().value);
    if (at < page && answer.next) continue;
    const results = at < page ? [] : uniqueBy(answer.videos.map(appSearchResult).filter(r => /^\d{6,30}$/.test(r.series_id) && r.series_title), r => r.series_id);
    return { results, total: results.length, totalPages: 0, page, hasMore: !!answer.next };
  }
}

async function appSearchPage(kw, page, deadline) {
  try {
    return await fetchAppSearchPage(kw, page, deadline);
  } catch (error) {
    throw searchError(error && error.network ? (error.timedOut ? '红果搜索超时，请稍后重试' : '红果搜索失败，请检查网络后重试')
      : '红果搜索暂不可用：官网拒绝了请求，App 搜索也没有返回结果，请稍后重试', false);
  }
}

async function fetchSearchPage(kw, page, deadline) {
  let lastError = null;
  if (Date.now() < siteRefusedUntil) return appSearchPage(kw, page, deadline);
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline ? deadline - Date.now() : Infinity;
    if (left < 1000) { lastError = lastError || searchError('红果搜索超时，请稍后重试', false); break; }
    try {
      const data = await getJson(withQuery(SEARCH_API, { aid: 8662, query: kw, page }),
        { timeout: Math.min(10000, left), headers: { Accept: 'application/json, text/plain, */*' } });
      return parseSearchResponse(data);
    } catch (error) {
      const status = error && error.status;
      if (status === 403 || status === 444) {
        siteRefusedUntil = Date.now() + SITE_REFUSED_MS;
        return appSearchPage(kw, page, deadline);
      }
      lastError = error && error.retry !== undefined ? error
        : error && error.message === '请求超时' ? searchError('红果搜索超时，请稍后重试', true)
        : status === 429 ? searchError('红果搜索请求过于频繁，请稍后重试', true)
        : status >= 500 ? searchError('红果搜索服务暂不可用（HTTP ' + status + '）', true)
        : status >= 400 ? searchError('红果搜索接口已变化（HTTP ' + status + '）', false)
        : searchError('红果搜索失败，请检查网络后重试', true);
      if (!lastError.retry) break;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
  throw lastError;
}

/** `options.deadline` (ms timestamp) bounds the whole search, retries included. */
export async function search(keyword, page = 1, options = {}) {
  try {
    const kw = String(keyword || '').normalize('NFKC').trim();
    if (!kw) throw new Error('请输入搜索关键词');
    if (kw.length > 200) throw new Error('搜索关键词最多 200 字');
    const pg = parseInt(page, 10) || 1;
    if (pg < 1 || pg > SEARCH_MAX_PAGE) throw new Error('红果搜索最多翻到第 ' + SEARCH_MAX_PAGE + ' 页');
    const res = await searchCache('search:' + pg + ':' + kw, () => fetchSearchPage(kw, pg, options.deadline || 0));
    const hasMore = res.hasMore && res.results.length > 0 && pg < SEARCH_MAX_PAGE;
    return { success: true, results: res.results, page: pg, total: res.total, totalPages: res.totalPages, hasMore, nextPage: hasMore ? pg + 1 : null };
  } catch (error) {
    return { success: false, error: /红果|关键词/.test(error.message) ? error.message : '红果搜索失败，请检查网络后重试' };
  }
}
