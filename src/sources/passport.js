// QR code login via the HongGuo web passport API.
// Flow: get_qrcode → poll check_qrconnect → follow redirect → account info.
// Uses the web app credentials (aid 513755) on hongguoduanju.com.
// On the TV, withCredentials lets the browser manage passport cookies
// (csrf tokens, session) automatically. Through the dev proxy cookies
// are stripped, so the full login flow only completes on the actual TV.
import { isTV, withQuery } from '../lib/http.js';

var PASSPORT_HOST = 'https://hongguoduanju.com';
var QR_GET = PASSPORT_HOST + '/passport/web/get_qrcode/';
var QR_CHECK = PASSPORT_HOST + '/passport/web/check_qrconnect/';
var ACCOUNT_INFO = PASSPORT_HOST + '/passport/account/info/v2/';

var WEB_PARAMS = {
  aid: '513755',
  passport_jssdk_version: '3.4.10',
  passport_jssdk_type: 'normal',
  account_sdk_source: 'web',
  is_from_ttaccountsdk: '1',
  language: 'zh',
};

function passportUrl(base, extra) {
  return withQuery(base, Object.assign({}, WEB_PARAMS, extra));
}

function passportFetch(url, options) {
  var opts = options || {};
  return new Promise(function (resolve, reject) {
    var xhr = new XMLHttpRequest();
    var dest = isTV() ? url : '/__proxy?u=' + encodeURIComponent(url);
    xhr.open(opts.method || 'GET', dest, true);
    xhr.timeout = opts.timeout || 10000;
    xhr.responseType = 'text';
    if (isTV()) xhr.withCredentials = true;
    var headers = opts.headers || {};
    Object.keys(headers).forEach(function (key) {
      try { xhr.setRequestHeader(key, headers[key]); } catch (_) {}
    });
    xhr.onload = function () { resolve(xhr); };
    xhr.onerror = function () { reject(new Error('网络连接失败')); };
    xhr.ontimeout = function () { reject(new Error('请求超时')); };
    xhr.send(null);
  });
}

function passportJson(url, options) {
  return passportFetch(url, options).then(function (xhr) {
    if (xhr.status < 200 || xhr.status >= 300) throw new Error('HTTP ' + xhr.status);
    var text = xhr.responseText || '';
    if (!text.trim()) return {};
    var parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  });
}

export function getQRCode() {
  var url = passportUrl(QR_GET, { next: 'https://hongguoduanju.com/' });
  return passportJson(url, {
    headers: { Accept: 'application/json', Referer: 'https://hongguoduanju.com/' },
  }).then(function (res) {
    var data = res.data || res;
    if (data.error_code && Number(data.error_code) !== 0) {
      throw new Error(data.description || res.message || '错误 ' + data.error_code);
    }
    if (!data.token) throw new Error('获取二维码失败');
    var rawQr = data.qrcode || '';
    return {
      token: data.token,
      qrcode: rawQr.indexOf(',') >= 0 ? rawQr.slice(rawQr.indexOf(',') + 1) : rawQr,
      expireTime: Number(data.expire_time || 0),
    };
  });
}

export function checkQRConnect(token) {
  var url = passportUrl(QR_CHECK, { token: token });
  return passportJson(url, {
    headers: { Accept: 'application/json', Referer: 'https://hongguoduanju.com/' },
  }).then(function (res) {
    var data = res.data || res;
    var errorCode = Number(data.error_code || 0);
    var redirectUrl = data.redirect_url || '';
    var rawStatus = data.status;
    var status = 'waiting';
    // Upstream uses '3' / 'confirmed' for success, '5' / 'expired' for expired
    if (rawStatus === 'confirmed' || rawStatus === '3' || rawStatus === 3) status = 'confirmed';
    else if (rawStatus === 'scanned' || rawStatus === '1' || rawStatus === 1) status = 'scanned';
    else if (rawStatus === 'expired' || rawStatus === '5' || rawStatus === 5) status = 'expired';
    else if (errorCode !== 0 && errorCode !== 2046) status = 'error';
    return { status: status, redirectUrl: redirectUrl, errorCode: errorCode };
  });
}

// Follow the redirect chain after QR confirmation to establish session cookies.
function followRedirect(url) {
  if (!url || url.indexOf('hongguoduanju.com') < 0) return Promise.resolve(false);
  return passportFetch(url, { timeout: 15000 }).then(
    function () { return true; },
    function () { return false; }
  );
}

// Fetch account profile using the session cookie set by the redirect flow.
export function fetchAccountInfo() {
  var url = passportUrl(ACCOUNT_INFO, {});
  return passportJson(url, {
    headers: { Accept: 'application/json', Referer: 'https://hongguoduanju.com/' },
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
          var redirect = result.redirectUrl
            ? followRedirect(result.redirectUrl)
            : Promise.resolve(true);
          redirect.then(function () {
            return fetchAccountInfo();
          }).then(function (account) {
            if (cancelled) return;
            onUpdate({
              phase: 'success',
              qrcode: null,
              message: '登录成功',
              account: account || { userId: '', nickname: '', avatar: '' },
              sessionId: '',
            });
          });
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
