import { useEffect, useRef, useState } from 'preact/hooks';
import { useRouter } from '../router.js';
import { saveAccount, getAccount } from '../lib/storage.js';
import { startQRLogin } from '../sources/passport.js';
import { toast } from '../components/Toast.jsx';
import { Icon } from '../components/Icon.jsx';

export function Login() {
  var router = useRouter();
  var [phase, setPhase] = useState('loading');
  var [qrData, setQrData] = useState(null);
  var [message, setMessage] = useState('正在获取二维码…');
  var loginRef = useRef(null);

  useEffect(function () {
    var account = getAccount();
    if (account && account.userId) {
      router.back();
      return;
    }
    var flow = startQRLogin(function (update) {
      setPhase(update.phase);
      setMessage(update.message || '');
      if (update.qrcode) setQrData(update.qrcode);
      if (update.phase === 'success' && update.account) {
        saveAccount(Object.assign({}, update.account, { sessionId: update.sessionId || '' }));
        toast('登录成功' + (update.account.nickname ? '，欢迎 ' + update.account.nickname : ''));
        setTimeout(function () { router.back(); }, 800);
      }
    });
    loginRef.current = flow;
    return function () { flow.cancel(); };
  }, []);

  function refresh() {
    if (loginRef.current) loginRef.current.cancel();
    setPhase('loading');
    setQrData(null);
    setMessage('正在获取二维码…');
    var flow = startQRLogin(function (update) {
      setPhase(update.phase);
      setMessage(update.message || '');
      if (update.qrcode) setQrData(update.qrcode);
      if (update.phase === 'success' && update.account) {
        saveAccount(Object.assign({}, update.account, { sessionId: update.sessionId || '' }));
        toast('登录成功' + (update.account.nickname ? '，欢迎 ' + update.account.nickname : ''));
        setTimeout(function () { router.back(); }, 800);
      }
    });
    loginRef.current = flow;
  }

  var showRefresh = phase === 'expired' || phase === 'error';

  return (
    <div class="page login-page" data-scroll="y">
      <header class="page-header">
        <button type="button" class="back-btn focusable" tabIndex={-1} onClick={function () { router.back(); }} data-autofocus>
          <Icon name="back" />
        </button>
        <h1 class="page-title">扫码登录</h1>
      </header>
      <div class="login-body">
        <div class="login-card">
          <div class="qr-frame">
            {phase === 'loading' && (
              <div class="qr-loading">
                <div class="qr-spinner" />
                <span>加载中…</span>
              </div>
            )}
            {qrData && phase !== 'loading' && phase !== 'expired' && phase !== 'error' && (
              <img class={'qr-image' + (phase === 'scanned' ? ' qr-scanned' : '')} src={'data:image/png;base64,' + qrData} alt="登录二维码" />
            )}
            {phase === 'scanned' && (
              <div class="qr-scanned-overlay">
                <Icon name="userCircle" />
                <span>已扫描</span>
              </div>
            )}
            {(phase === 'expired' || phase === 'error') && (
              <div class="qr-expired">
                <Icon name="refresh" />
                <span>{phase === 'expired' ? '已过期' : '加载失败'}</span>
              </div>
            )}
          </div>
          <p class="login-message">{message}</p>
          <div class="login-steps">
            <div class="login-step"><span class="step-num">1</span><span>打开手机上的<b>红果短剧</b> App</span></div>
            <div class="login-step"><span class="step-num">2</span><span>点击「我的」→ 右上角扫一扫</span></div>
            <div class="login-step"><span class="step-num">3</span><span>扫描电视上的二维码，确认登录</span></div>
          </div>
          {showRefresh && (
            <button type="button" class="login-refresh focusable" tabIndex={-1} onClick={refresh}>
              <Icon name="refresh" /> 刷新二维码
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
