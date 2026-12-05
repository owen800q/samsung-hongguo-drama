// Danmaku (弹幕) and comment fetching from the HongGuo App comment API.
// The comment list endpoint is on the same fqnovel.com servers, signed
// with v5 headers using the same anonymous device as playback.
import { request, memo, withQuery } from '../lib/http.js';
import { getPlaybackDevice } from './playback-device.js';
import { signPlaybackV5 } from './playback-v5.js';
import { gzipStored } from '../lib/bytes.js';

var COMMENT_API = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/';
var COMMENT_PROFILE = {
  aid: '8662', app_name: 'novelread', version_code: '74332', version_name: '7.4.3.32',
  channel: 'vivo_8662_64', device_platform: 'android', device_type: 'PGT-AN10',
  os_version: '12', update_version_code: '74332',
};
var GROUP_TYPE = '10';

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

function commentListRequest(identity, videoId, params) {
  var values = Object.assign({}, COMMENT_PROFILE, {
    iid: identity.iid, cdid: identity.cdid, device_id: identity.device_id,
    group_id: str(videoId),
    item_id: str(videoId),
    group_type: GROUP_TYPE,
    count: str(params.count || 20),
    cursor: str(params.cursor || '0'),
  });
  if (params.comment_type != null) values.comment_type = str(params.comment_type);
  var signed = signPlaybackV5({
    base: COMMENT_API,
    values: values,
    body: null,
    now: Date.now(),
  });
  return {
    url: signed.url,
    method: 'GET',
    headers: Object.assign({}, signed.headers, { Accept: 'application/json' }),
  };
}

function parseDanmakuItems(data) {
  if (!data) return [];
  var list = data.comments || data.comment_list || data.data;
  if (!Array.isArray(list)) return [];
  var items = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c) continue;
    var text = str(c.text || (c.content && c.content.text) || c.comment_text || '');
    if (!text) continue;
    var timeMs = Number(c.time_ms || c.position_ms || c.positionMs || c.timeMs || 0);
    items.push({
      id: str(c.id || c.comment_id || c.cid || (i + '-' + timeMs)),
      text: text,
      time: timeMs > 0 ? timeMs / 1000 : 0,
      timeMs: timeMs,
      color: str(c.color || ''),
    });
  }
  return items;
}

export function fetchDanmaku(videoId, startMs, endMs) {
  var vid = str(videoId);
  if (!vid) return Promise.resolve({ items: [], nextMs: 0 });
  var key = vid + ':' + startMs + ':' + endMs;
  return danmakuCache(key, function () {
    return getPlaybackDevice(requestJson).then(function (identity) {
      var req = commentListRequest(identity, vid, {
        count: 50,
        cursor: str(startMs || 0),
        comment_type: '2',
      });
      return requestJson(req.url, { method: req.method, headers: req.headers });
    }).then(function (res) {
      var data = res.data || res;
      var items = parseDanmakuItems(data);
      var info = data.comment_list_info || {};
      var nextMs = Number(info.cursor || 0);
      if (!nextMs && items.length > 0) {
        nextMs = (endMs || startMs) + 30000;
      }
      return { items: items, nextMs: nextMs, hasMore: !!info.has_more };
    }).catch(function () {
      return { items: [], nextMs: 0, hasMore: false };
    });
  });
}

export function fetchCommentCount(videoId) {
  var vid = str(videoId);
  if (!vid) return Promise.resolve(0);
  return getPlaybackDevice(requestJson).then(function (identity) {
    var req = commentListRequest(identity, vid, { count: 1, cursor: '0' });
    return requestJson(req.url, { method: req.method, headers: req.headers });
  }).then(function (res) {
    var data = res.data || res;
    var info = data.comment_list_info || {};
    return Number(info.total || 0);
  }).catch(function () { return 0; });
}
