// QR code login via the HongGuo passport API.
// Flow: get_qrcode → poll check_qrconnect → extract session cookies → account info.
// Uses the same v5-signed requests and anonymous device as playback.
import { request, withQuery } from '../lib/http.js';
import { getPlaybackDevice } from './playback-device.js';
import { signPlaybackV5 } from './playback-v5.js';

var PASSPORT_HOST = 'https://api5-normal-sinfonlineb.fqnovel.com';
var QR_GET = PASSPORT_HOST + '/passport/web/get_qrcode/';
var QR_CHECK = PASSPORT_HOST + '/passport/web/check_qrconnect/';
var ACCOUNT_INFO = PASSPORT_HOST + '/passport/account/info/v2/';

var PASSPORT_PROFILE = {
  aid: '8662', app_name: 'novelread', version_code: '74332', version_name: '7.4.3.32',
  channel: 'vivo_8662_64', device_platform: 'android', device_type: 'PGT-AN10',
  os_version: '12', update_version_code: '74332',
};

function checkedUrl(value) {
  try {
    var url = new URL(value);
    if (url.protocol === 'https:' && url.hostname.indexOf('.fqnovel.com') > 0) return url.href;
  } catch (_) {}
  throw new Error('passport URL invalid');
}

function passportRequest(base, identity, extraParams) {
  var values = Object.assign({}, PASSPORT_PROFILE, {
    iid: identity.iid, cdid: identity.cdid, device_id: identity.device_id,
  }, extraParams);
  var signed = signPlaybackV5({ base: base, values: values, body: null, now: Date.now() });
  return { url: signed.url, headers: Object.assign({}, signed.headers, { Accept: 'application/json' }) };
}

function requestJson(url, options) {
  url = checkedUrl(url);
  return request(url, Object.assign({}, options, { responseType: 'text', timeout: options.timeout || 10000 }))
    .then(function (res) {
      if (typeof res.data === 'string' && !res.data.trim()) return {};
      var parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
      return parsed && typeof parsed === 'object' ? parsed : {};
    });
}

// Get a QR code for the user to scan with the HongGuo phone app.
// Returns { token, qrcode (base64 image data), expireTime }.
export function getQRCode() {
  return getPlaybackDevice(requestJson).then(function (identity) {
    var req = passportRequest(QR_GET, identity, {});
    return requestJson(req.url, { method: 'GET', headers: req.headers });
  }).then(function (res) {
    var data = res.data || res;
    if (!data || !data.token) throw new Error(data.description || '获取二维码失败');
    return {
      token: data.token,
      qrcode: data.qrcode || '',
      expireTime: Number(data.expire_time || 0),
    };
  });
}

// Poll the QR login status. Returns { status, redirectUrl }.
// status: 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error'
export function checkQRConnect(token) {
  return getPlaybackDevice(requestJson).then(function (identity) {
    var req = passportRequest(QR_CHECK, identity, { token: token, aid: '8662' });
    return requestJson(req.url, { method: 'GET', headers: req.headers });
  }).then(function (res) {
    var data = res.data || res;
    var errorCode = Number(data.error_code || res.error_code || 0);
    var redirectUrl = data.redirect_url || '';
    // Status can be a string or a number. The desktop app treats it as raw JSON.
    var rawStatus = data.status;
    var status = 'waiting';
    if (rawStatus === 'confirmed' || rawStatus === '2' || rawStatus === 2) status = 'confirmed';
    else if (rawStatus === 'scanned' || rawStatus === '1' || rawStatus === 1) status = 'scanned';
    else if (rawStatus === 'expired' || rawStatus === '5' || rawStatus === 5) status = 'expired';
    else if (errorCode !== 0 && errorCode !== 2046) status = 'error';
    // errorCode 2046 means "not yet scanned" — normal waiting state
    return { status: status, redirectUrl: redirectUrl, errorCode: errorCode };
  });
}

// Extract session cookies from redirect URL after confirmed QR login.
function extractSessionFromRedirect(redirectUrl) {
  if (!redirectUrl) return null;
  try {
    var url = new URL(redirectUrl);
    var params = url.searchParams;
    return {
      sessionId: params.get('session_id') || params.get('sessionid') || '',
      userId: params.get('user_id') || params.get('uid') || '',
    };
  } catch (_) {
    return null;
  }
}

// Fetch account profile info after login.
export function fetchAccountInfo(sessionId) {
  return getPlaybackDevice(requestJson).then(function (identity) {
    var req = passportRequest(ACCOUNT_INFO, identity, {});
    var headers = Object.assign({}, req.headers);
    if (sessionId) headers['x-tt-token'] = sessionId;
    return requestJson(req.url, { method: 'GET', headers: headers });
  }).then(function (res) {
    var data = res.data || res;
    if (!data) return null;
    var user = data.user || data;
    return {
      userId: String(user.user_id || user.user_id_str || user.uid || ''),
      nickname: String(user.nickname || user.name || user.screen_name || ''),
      avatar: String(user.avatar_url || user.avatar || user.avatar_large || ''),
    };
  }).catch(function () { return null; });
}

// Full QR login flow manager.
// Calls onUpdate({ phase, qrcode, message }) at each state change.
// phase: 'loading' | 'ready' | 'scanned' | 'success' | 'expired' | 'error'
// Returns { cancel() } to stop polling.
export function startQRLogin(onUpdate) {
  var cancelled = false;
  var pollTimer = null;

  function cancel() {
    cancelled = true;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  onUpdate({ phase: 'loading', qrcode: null, message: '正在获取二维码…' });

  getQRCode().then(function (qr) {
    if (cancelled) return;
    onUpdate({ phase: 'ready', qrcode: qr.qrcode, token: qr.token, message: '请用红果短剧 App 扫描二维码登录' });
    poll(qr.token, 0);
  }).catch(function (err) {
    if (cancelled) return;
    onUpdate({ phase: 'error', qrcode: null, message: '获取二维码失败：' + (err.message || '网络错误') });
  });

  function poll(token, attempts) {
    if (cancelled) return;
    pollTimer = setTimeout(function () {
      if (cancelled) return;
      checkQRConnect(token).then(function (result) {
        if (cancelled) return;
        if (result.status === 'confirmed') {
          var session = extractSessionFromRedirect(result.redirectUrl);
          if (session && session.userId) {
            fetchAccountInfo(session.sessionId).then(function (account) {
              if (cancelled) return;
              onUpdate({
                phase: 'success',
                qrcode: null,
                message: '登录成功',
                account: account || { userId: session.userId, nickname: '', avatar: '' },
                sessionId: session.sessionId,
              });
            });
          } else {
            onUpdate({ phase: 'success', qrcode: null, message: '登录成功', account: { userId: '', nickname: '', avatar: '' }, sessionId: '' });
          }
        } else if (result.status === 'scanned') {
          onUpdate({ phase: 'scanned', qrcode: null, token: token, message: '已扫描，请在手机上确认登录' });
          poll(token, attempts + 1);
        } else if (result.status === 'expired' || attempts > 60) {
          onUpdate({ phase: 'expired', qrcode: null, message: '二维码已过期，请刷新重试' });
        } else {
          poll(token, attempts + 1);
        }
      }).catch(function () {
        if (cancelled) return;
        if (attempts < 3) poll(token, attempts + 1);
        else onUpdate({ phase: 'error', qrcode: null, message: '网络错误，请检查网络后重试' });
      });
    }, 2000);
  }

  return { cancel: cancel };
}
