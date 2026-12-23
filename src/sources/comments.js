// Danmaku (弹幕) from the HongGuo App comment API, on the same fqnovel.com servers and signed
// with v5 headers using the same anonymous device as playback.
// Request and response follow desktop player 1.2.38: a gzip JSON POST to
// comment/list/{episode id}/v1/. Without that path the server answers 404.
import { request, memo } from '../lib/http.js';
import { getPlaybackDevice } from './playback-device.js';
import { signPlaybackV5 } from './playback-v5.js';
import { utf8, gzipStored } from '../lib/bytes.js';

var COMMENT_API = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/';
var COMMENT_PROFILE = {
  aid: '8662', app_name: 'novelread', version_code: '74332', version_name: '7.4.3.32',
  channel: 'vivo_8662_64', device_platform: 'android', device_type: 'PGT-AN10',
  os_version: '12', update_version_code: '74332',
};
// Sent both in the body and as headers.
var COMMENT_SOURCE = 601;
var SERVER_CHANNEL = 1000;
var PAGE_SIZE = 90;
// What the desktop player sends when it does not know the episode's length.
var DEFAULT_DURATION_MS = 600000;

var danmakuCache = memo(60000, 128);

function str(v) { return v == null ? '' : String(v); }

function checkedUrl(value) {
  try {
    var url = new URL(value);
    if (url.protocol === 'https:' && (url.hostname === 'api5-normal-sinfonlineb.fqnovel.com' ||
        url.hostname.indexOf('.fqnovel.com') > 0)) return url.href;
  } catch (_) {}
  throw new Error('弹幕接口地址无效');
}

function requestJson(url, options) {
  url = checkedUrl(url);
  return request(url, Object.assign({}, options, { responseType: 'text', timeout: options.timeout || 8000 }))
    .then(function (res) {
      if (typeof res.data === 'string' && !res.data.trim()) return {};
      var parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
      return parsed && typeof parsed === 'object' ? parsed : {};
    });
}

export function danmakuRequest(identity, seriesId, videoId, startMs) {
  var body = gzipStored(utf8(JSON.stringify({
    comment_source: COMMENT_SOURCE, server_channel: SERVER_CHANNEL,
    group_id: str(videoId), group_type: 30, comment_type: 20, sort: 1,
    count: PAGE_SIZE, cursor: '', aid: 8662, compliance_status: 0,
    business_param: {
      book_id: str(seriesId), start_offset_time: Number(startMs) || 0,
      playlet_item_duration: DEFAULT_DURATION_MS, need_danmaku_guide_type: [],
    },
  })));
  var signed = signPlaybackV5({
    base: COMMENT_API + str(videoId) + '/v1/',
    values: Object.assign({}, COMMENT_PROFILE, { iid: identity.iid, cdid: identity.cdid, device_id: identity.device_id }),
    body: body, now: Date.now(),
  });
  return {
    url: signed.url, body: body, method: 'POST',
    headers: Object.assign({}, signed.headers, {
      Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip',
      'comment-source': str(COMMENT_SOURCE), 'server-channel': str(SERVER_CHANNEL),
    }),
  };
}

export function parseDanmaku(res) {
  var data = (res && res.data) || {};
  var list = Array.isArray(data.data_list) ? data.data_list : [];
  var seen = {};
  var items = [];
  list.forEach(function (entry) {
    var c = (entry && entry.comment) || {};
    var id = str(c.comment_id);
    var text = str(c.common && c.common.content && c.common.content.text).trim();
    if (!id || !text || seen[id]) return;
    seen[id] = true;
    var timeMs = Number(c.expand && c.expand.offset_time) || 0;
    items.push({ id: id, text: text, time: timeMs / 1000, timeMs: timeMs });
  });
  var info = data.common_list_info || {};
  // The cursor is itself JSON; its end_offset_time is where the next window starts.
  var nextMs = 0;
  try { nextMs = Number(JSON.parse(info.cursor).end_offset_time) || 0; } catch (_) {}
  return { items: items, nextMs: nextMs, hasMore: !!info.has_more };
}

/** Danmaku from `startMs` on; `nextMs` is where the answer ends, or 0 when unknown. */
export function fetchDanmaku(seriesId, videoId, startMs) {
  var vid = str(videoId);
  // Only 红果 episodes (plain numeric ids) have comments here.
  if (!/^\d+$/.test(vid) || !/^\d+$/.test(str(seriesId))) return Promise.resolve({ items: [], nextMs: 0, hasMore: false });
  return danmakuCache(vid + ':' + startMs, function () {
    return getPlaybackDevice(requestJson).then(function (identity) {
      var req = danmakuRequest(identity, seriesId, vid, startMs);
      return requestJson(req.url, { method: req.method, headers: req.headers, body: req.body });
    }).then(function (res) {
      if (Number(res.code) !== 0) throw new Error('弹幕接口返回 ' + res.code);
      var parsed = parseDanmaku(res);
      if (parsed.nextMs <= startMs) parsed.nextMs = 0;
      return parsed;
    });
  }).catch(function () {
    return { items: [], nextMs: 0, hasMore: false };
  });
}
