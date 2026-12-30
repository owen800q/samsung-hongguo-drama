import { useEffect, useRef, useState } from 'preact/hooks';
import { useRouter, useKeys } from '../router.js';
import { resolvePlayback, prefetch, release } from '../media/playback.js';
import { findElsewhere, markWebMediaFailure } from '../sources/index.js';
import { CancelToken } from '../lib/http.js';
import { getHistoryEntry, getSettings, recordProgress, saveSettings } from '../lib/storage.js';
import { SOURCE_LABEL, errorMessage, formatClock, formatPicture, formatTime } from '../lib/format.js';
import { setScreenSaver } from '../platform/tv.js';
import { Icon } from '../components/Icon.jsx';
import { Danmaku } from '../components/Danmaku.jsx';
import { fetchDanmaku } from '../sources/comments.js';
import { focusElement, focusFirst } from '../lib/focus.js';

const RATES = [0.75, 1, 1.25, 1.5, 2];
const OSD_TIMEOUT = 5000;
const SEEK_COMMIT_MS = 650;
const PREFETCH_RETRY_MS = 15000;
const PREFETCH_ATTEMPTS = 3;
// Upstream 4.8: in auto quality, a 红果 App stream the TV cannot decode is swapped for the
// next one down (1080P → 720P → another codec), at most this many times per episode.
const MAX_STREAM_SWITCHES = 2;

function phaseLabel(p, reconnecting) {
  if (!p) return '正在准备…';
  if (reconnecting === 'stream' && (p.phase === 'fetch' || p.phase === 'download')) {
    return '电视无法解码当前清晰度，正在换用其他清晰度' + (p.total ? ' ' + Math.floor(p.loaded / p.total * 100) + '%' : '…');
  }
  if (p.phase === 'fetch') return reconnecting ? '正在重新获取本集片源…' : '正在获取播放地址…';
  if (p.phase === 'download') return p.total ? '正在缓冲片源 ' + Math.floor(p.loaded / p.total * 100) + '%' : '正在缓冲片源…';
  if (p.phase === 'decrypt' || p.phase === 'store') return '正在处理片源…';
  if (p.phase === 'buffer') return '正在缓冲…';
  return '正在准备…';
}

export function Player({ series, index: startIndex, fromStart }) {
  const router = useRouter();
  const video = useRef(null);
  const settings = useRef(getSettings());
  const [index, setIndex] = useState(startIndex || 0);
  const [status, setStatus] = useState('loading'); // loading | playing | paused | ended | error
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  // The same series on another source: null = not offered, else { loading, results, note }.
  const [elsewhere, setElsewhere] = useState(null);
  const elsewhereRequest = useRef(0);
  const [time, setTime] = useState({ current: 0, duration: 0, buffered: 0 });
  const [osd, setOsd] = useState(true);
  const [panel, setPanel] = useState(null); // 'episodes' | 'speed' | null
  const [rate, setRate] = useState(settings.current.playbackRate || 1);
  const [danmakuOn, setDanmakuOn] = useState(settings.current.danmaku !== false);
  const [seekTarget, setSeekTarget] = useState(null);
  const [upNext, setUpNext] = useState(false);
  // Bumped to reload the current episode with a fresh address (retry / reconnect).
  const [reload, setReload] = useState(0);
  const [reconnecting, setReconnecting] = useState(false); // false | true | 'stream'
  // Shown with the controls: the actual decoded size (not the source's best quality) and a clock.
  const [picture, setPicture] = useState({ width: 0, height: 0 });
  const [now, setNow] = useState(() => new Date());
  const [dmComments, setDmComments] = useState([]);
  const dmFetched = useRef([]);
  const dmFetching = useRef(false);
  const dmEpoch = useRef(0);
  const osdTimer = useRef(0);
  const seekTimer = useRef(0);
  const seekRef = useRef(null);
  const started = useRef(false);
  const saveTimer = useRef(0);
  const resumeFrom = useRef(0);
  const prefetched = useRef('');
  const prefetchToken = useRef(null);
  const prefetchFailures = useRef({}); // vid -> { at, count }
  const skipResume = useRef(!!fromStart);
  const pendingReload = useRef(null); // { position } for the next load
  const autoReconnected = useRef(-1); // episode index already reconnected automatically
  const skippedStreams = useRef({ index: -1, streams: [] }); // App streams the TV failed to decode

  const episodes = series.episodes;
  const episode = episodes[index];
  const nextIndex = findPlayable(index + 1, 1);
  const prevIndex = findPlayable(index - 1, -1);

  function findPlayable(from, step) {
    for (let i = from; i >= 0 && i < episodes.length; i += step) if (!episodes[i].locked) return i;
    return -1;
  }

  // ---------- OSD visibility ----------
  function showOsd(keep) {
    setOsd(true);
    clearTimeout(osdTimer.current);
    if (!keep) osdTimer.current = setTimeout(() => {
      const v = video.current;
      if (v && !v.paused && !panelRef.current) setOsd(false);
    }, OSD_TIMEOUT);
  }
  const panelRef = useRef(panel);
  panelRef.current = panel;

  // ---------- progress persistence ----------
  // The episode whose media is in the <video> right now (null while switching).
  const loadedEpisode = useRef(null);
  // Where that media came from ('web' is the 红果 website's CDN).
  const loadedSource = useRef('');
  // The App stream in it ('' for other sources), see switchStream.
  const loadedStream = useRef('');
  function save(ended) {
    const v = video.current;
    const ep = loadedEpisode.current;
    if (!v || !ep || !(v.currentTime > 0)) return;
    recordProgress(series, ep, v.currentTime, v.duration || 0, ended === true);
  }

  // ---------- load an episode ----------
  useEffect(() => {
    if (!episode) return undefined;
    const token = new CancelToken();
    const v = video.current;
    let handle = null;
    setStatus('loading');
    setError('');
    setElsewhere(null);
    elsewhereRequest.current++;
    setProgress({ phase: 'fetch' });
    setTime({ current: 0, duration: 0, buffered: 0 });
    setUpNext(false);
    setSeekTarget(null);
    setDmComments([]);
    dmFetched.current = [];
    dmFetching.current = false;
    dmEpoch.current++;
    seekRef.current = null;
    started.current = false;
    clearTimeout(seekTimer.current);
    showOsd(true);
    const reloadRequest = pendingReload.current;
    pendingReload.current = null;
    setReconnecting(reloadRequest ? (reloadRequest.stream ? 'stream' : true) : false);
    if (!reloadRequest) autoReconnected.current = -1;
    if (skippedStreams.current.index !== index) skippedStreams.current = { index, streams: [] };
    const history = getHistoryEntry(series.series_id);
    const saved = history && history.positions ? Number(history.positions[episode.vid]) || 0 : 0;
    resumeFrom.current = reloadRequest ? reloadRequest.position : skipResume.current ? 0 : saved;
    skipResume.current = false;
    loadedEpisode.current = episode;
    loadedSource.current = '';
    loadedStream.current = '';
    const resolving = resolvePlayback(episode.vid, series.series_id, {
      cancel: token,
      // A stream switch keeps the addresses just looked up; it only plays another one.
      force: !!reloadRequest && !reloadRequest.stream,
      quality: getSettings().hongguoQuality,
      skip: skippedStreams.current.streams.slice(),
      onProgress: (phase, loaded, total) => { if (!token.cancelled) setProgress({ phase, loaded, total }); },
    });
    // Drop the previous episode's prefetch only after this episode joined it, so a
    // prefetch of exactly this episode keeps going instead of restarting.
    cancelPrefetch();
    resolving.then(result => {
      if (token.cancelled) return;
      handle = result;
      loadedSource.current = result.source;
      loadedStream.current = result.encrypted ? result.stream : '';
      v.src = result.src;
      v.playbackRate = rate;
      v.load();
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    }).catch(e => {
      if (token.cancelled) return;
      // A dropped connection or an expired address gets one automatic reconnect.
      if ((e && e.status === 0) || /下载不完整|错误页面/.test(e && e.message)) { if (reconnect(true)) return; }
      setStatus('error');
      setError(errorMessage(e, '这一集暂时无法播放'));
      if (e && e.notOffered) setElsewhere({ loading: false, results: null, note: '' });
      showOsd(true);
    });
    return () => {
      token.cancel();
      save();
      loadedEpisode.current = null;
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {}
      if (handle && handle.revoke) handle.revoke();
    };
  }, [index, reload]);

  // ---------- video events ----------
  useEffect(() => {
    const v = video.current;
    const on = (name, fn) => { v.addEventListener(name, fn); return () => v.removeEventListener(name, fn); };
    const readSize = () => setPicture({ width: v.videoWidth || 0, height: v.videoHeight || 0 });
    const offs = [
      on('resize', readSize),
      on('emptied', readSize),
      on('loadedmetadata', () => {
        readSize();
        const at = resumeFrom.current;
        if (at > 3 && v.duration && at < v.duration - 8) v.currentTime = at;
        v.playbackRate = rateRef.current;
      }),
      on('playing', () => {
        setStatus('playing');
        setProgress(null);
        setScreenSaver(false);
        // Only the first start of an episode flashes the controls; resuming after a seek or buffer does not.
        if (!started.current) { started.current = true; showOsd(); }
        warmNext();
      }),
      on('pause', () => { if (!v.ended && v.currentTime > 0) { setStatus('paused'); save(); showOsd(true); } setScreenSaver(true); }),
      on('waiting', () => setProgress({ phase: 'buffer' })),
      on('canplay', () => setProgress(p => (p && p.phase === 'buffer' ? null : p))),
      on('timeupdate', () => {
        const buffered = v.buffered && v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
        setTime({ current: v.currentTime, duration: v.duration || 0, buffered });
        const d = v.duration || 0;
        if (d && d - v.currentTime < 6 && settings.current.autoNext && nextRef.current >= 0) setUpNext(true);
        if (started.current && !v.paused) warmNext();
      }),
      on('ended', () => {
        save(v.ended);
        setScreenSaver(true);
        if (settings.current.autoNext && nextRef.current >= 0) setIndex(nextRef.current);
        else { setStatus('ended'); showOsd(true); }
      }),
      on('error', () => {
        if (!v.getAttribute('src')) return;
        const code = v.error && v.error.code;
        if ((code === 3 || code === 4) && switchStream()) return;
        // An unavailable HTTP stream is also reported as an unsupported source (4). The
        // reconnect then tries the App source first, with the website as a last resort.
        const webUnavailable = loadedSource.current === 'web' && (code === 2 || code === 4);
        if (webUnavailable && loadedEpisode.current) markWebMediaFailure(loadedEpisode.current.vid, series.series_id);
        if ((code === 2 || webUnavailable) && reconnect(true)) return;
        setStatus('error');
        setError(webUnavailable && code === 4 ? '片源暂时无法播放，请重试'
          : code === 3 || code === 4 ? '电视无法解码这一集的片源格式' : code === 2 ? '网络中断，片源没有加载完成' : '播放出错了，请重试');
        showOsd(true);
      }),
    ];
    saveTimer.current = setInterval(() => { if (!v.paused) save(); }, 5000);
    // Minute precision; checking every 15 s keeps it at most that far behind.
    const clock = setInterval(() => setNow(new Date()), 15000);
    offs.push(() => clearInterval(clock));
    const onHide = () => { if (document.hidden) { v.pause(); save(); } };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      offs.forEach(off => off());
      clearInterval(saveTimer.current);
      clearTimeout(osdTimer.current);
      clearTimeout(seekTimer.current);
      document.removeEventListener('visibilitychange', onHide);
      setScreenSaver(true);
      cancelPrefetch();
      episodes.forEach(ep => release(ep.vid));
    };
  }, []);

  const rateRef = useRef(rate);
  rateRef.current = rate;
  const nextRef = useRef(nextIndex);
  nextRef.current = nextIndex;
  const indexRef = useRef(index);
  indexRef.current = index;

  // ---------- next-episode cache ----------
  // Starts as soon as playback does, so switching episodes rarely waits on a download.
  // A failed prefetch is let go and tried again from timeupdate after a pause, so one
  // error does not leave the next episode uncached; a few failures, or one refusal by the
  // App (upstream 5.7), give up on it.
  function warmNext() {
    if (!getSettings().cacheNext || nextRef.current < 0) return;
    const next = episodes[nextRef.current];
    if (!next || prefetched.current === next.vid) return;
    const failed = prefetchFailures.current[next.vid];
    if (failed && (failed.count >= PREFETCH_ATTEMPTS || Date.now() - failed.at < PREFETCH_RETRY_MS)) return;
    cancelPrefetch();
    const token = new CancelToken();
    prefetched.current = next.vid;
    prefetchToken.current = token;
    prefetch(next.vid, series.series_id, token, getSettings().hongguoQuality).then(outcome => {
      if ((outcome !== 'failed' && outcome !== 'rejected') || prefetchToken.current !== token) return;
      // A refusal from the App is not retried automatically; playing the episode still tries it.
      prefetchFailures.current[next.vid] = { at: Date.now(), count: outcome === 'rejected' ? PREFETCH_ATTEMPTS : (failed ? failed.count : 0) + 1 };
      prefetchToken.current = null;
      prefetched.current = '';
    });
  }
  function cancelPrefetch() {
    if (prefetchToken.current) prefetchToken.current.cancel();
    prefetchToken.current = null;
    prefetched.current = '';
  }

  // ---------- danmaku fetch (each answer says where the next one starts; 30 s when it does not) ----------
  useEffect(function () {
    if (!danmakuOn || status !== 'playing' || !episode || dmFetching.current) return;
    var nowMs = Math.floor(time.current * 1000);
    var covered = dmFetched.current.some(function (w) { return w[0] <= nowMs && nowMs < w[1] - 3000; });
    if (covered) return;
    var epoch = dmEpoch.current;
    dmFetching.current = true;
    var last = dmFetched.current.length > 0 ? dmFetched.current[dmFetched.current.length - 1] : null;
    var startMs = last && last[1] > nowMs ? last[1] : Math.floor(nowMs / 30000) * 30000;
    var endMs = startMs + 30000;
    fetchDanmaku(series.series_id, episode.vid, startMs).then(function (res) {
      if (epoch !== dmEpoch.current) return;
      dmFetching.current = false;
      dmFetched.current = dmFetched.current.concat([[startMs, res.nextMs || endMs]]);
      if (!res.items || !res.items.length) return;
      setDmComments(function (prev) {
        var ids = {};
        for (var i = 0; i < prev.length; i++) ids[prev[i].id] = true;
        var added = res.items.filter(function (c) { return !ids[c.id]; });
        if (!added.length) return prev;
        return prev.concat(added).sort(function (a, b) { return a.time - b.time; });
      });
    });
  }, [danmakuOn, status, time.current, episode]);

  // ---------- actions ----------
  function togglePlay() {
    const v = video.current;
    if (status === 'error' || status === 'loading') return;
    if (status === 'ended') { v.currentTime = 0; }
    if (v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
    else v.pause();
    showOsd();
  }

  function seekBy(delta) {
    const v = video.current;
    if (!v.duration || status === 'loading' || status === 'error') return;
    const base = seekRef.current != null ? seekRef.current : v.currentTime;
    const target = Math.max(0, Math.min(v.duration - 1, base + delta));
    seekRef.current = target;
    setSeekTarget(target);
    // Seeking on the bare video keeps the controls hidden so repeated presses keep seeking.
    if (osd) showOsd();
    clearTimeout(seekTimer.current);
    // Rapid presses accumulate; the video seeks once the user pauses.
    seekTimer.current = setTimeout(() => {
      v.currentTime = target;
      seekRef.current = null;
      setSeekTarget(null);
    }, SEEK_COMMIT_MS);
  }

  /**
   * Reload the current episode with a freshly looked-up address, keeping the position.
   * Automatic reconnects happen at most once per episode; a manual retry re-arms that.
   */
  function reconnect(auto) {
    const i = indexRef.current;
    if (auto && autoReconnected.current === i) return false;
    autoReconnected.current = auto ? i : -1;
    // A manual retry starts again from the best stream.
    if (!auto) skippedStreams.current = { index: i, streams: [] };
    const v = video.current;
    pendingReload.current = { position: v && v.currentTime > 0 ? v.currentTime : resumeFrom.current };
    setReload(n => n + 1);
    return true;
  }

  /**
   * In auto quality, replace an App stream the TV could not decode with the episode's next
   * one, keeping the position. A chosen 720P/1080P is never changed, and other sources
   * (one stream each) keep the existing error.
   */
  function switchStream() {
    const stream = loadedStream.current;
    const skipped = skippedStreams.current;
    if (!stream || getSettings().hongguoQuality !== 'auto' || skipped.streams.length >= MAX_STREAM_SWITCHES) return false;
    skipped.streams.push(stream);
    const v = video.current;
    pendingReload.current = { position: v && v.currentTime > 0 ? v.currentTime : resumeFrom.current, stream: true };
    setReload(n => n + 1);
    return true;
  }

  function lookElsewhere() {
    if (!elsewhere || elsewhere.loading) return;
    const id = ++elsewhereRequest.current;
    setElsewhere({ loading: true, results: null, note: '' });
    findElsewhere(series, episode.vid_index).then(res => {
      if (id !== elsewhereRequest.current) return;
      const label = list => list.map(s => SOURCE_LABEL[s] || s).join('、');
      const failed = res.errors.map(e => e.source).filter((s, i, all) => all.indexOf(s) === i);
      const answered = res.asked.filter(s => failed.indexOf(s) < 0);
      const open = res.results.filter(r => !r.locked);
      const locked = res.results.filter(r => r.locked).map(r => r.source);
      const note = (open.length ? '找到同名且集数相同的剧，请核对后选择。'
        : locked.length ? label(locked) + '有这部剧，但第 ' + episode.vid_index + ' 集需要在它的官方 App 解锁。'
        : answered.length ? label(answered) + '没有同名且集数相同的剧。'
        : res.asked.length ? '' : '其他来源已在设置中关闭。') +
        (failed.length ? label(failed) + '没有回应，可稍后再查。' : '');
      setElsewhere({ loading: false, results: open, note });
    });
  }

  function go(i) {
    if (i < 0 || i >= episodes.length || i === index) return;
    if (episodes[i].locked) return;
    save();
    setPanel(null);
    setIndex(i);
  }

  function changeRate(r) {
    setRate(r);
    if (video.current) video.current.playbackRate = r;
    saveSettings({ playbackRate: r });
    setPanel(null);
    showOsd();
  }

  function openPanel(name) {
    setPanel(name);
    setOsd(true);
    clearTimeout(osdTimer.current);
  }

  useEffect(() => {
    if (panel === 'episodes') setTimeout(() => focusFirst('.player-panel .is-current'), 0);
    if (panel === 'speed') setTimeout(() => focusFirst('.player-panel .is-current'), 0);
    if (!panel) setTimeout(() => { if (osd) focusFirst('.player-controls [data-autofocus]'); }, 0);
  }, [panel]);

  useEffect(() => {
    if (status === 'error') setTimeout(() => focusFirst('.player-error [data-autofocus]'), 0);
    else if (osd && !panel) setTimeout(() => {
      const el = document.activeElement;
      if (!el || !el.closest || !el.closest('.player-controls')) focusFirst('.player-controls [data-autofocus]');
    }, 0);
  }, [status, osd]);

  useKeys((action, e) => {
    if (panel) {
      if (action === 'back') { setPanel(null); return true; }
      if (action === 'playpause' || action === 'play' || action === 'pause') { togglePlay(); return true; }
      return false;
    }
    if (status === 'error') {
      if (action === 'back') { router.back(); return true; }
      if (action === 'next') { go(nextIndex); return true; }
      if (action === 'previous') { go(prevIndex); return true; }
      return false;
    }
    switch (action) {
      case 'playpause': togglePlay(); return true;
      case 'play': if (video.current.paused) togglePlay(); return true;
      case 'pause': if (!video.current.paused) togglePlay(); return true;
      case 'stop': save(); router.back(); return true;
      case 'forward': seekBy(settings.current.seekStep * 3); return true;
      case 'rewind': seekBy(-settings.current.seekStep * 3); return true;
      case 'next': go(nextIndex); return true;
      case 'previous': go(prevIndex); return true;
      case 'green': openPanel('episodes'); return true;
      case 'yellow': openPanel('speed'); return true;
      case 'blue': setDanmakuOn(function (v) { return !v; }); return true;
      case 'info': showOsd(); return true;
      default: break;
    }
    if (!osd) {
      // Bare video: arrows act directly, any other key wakes the controls.
      if (action === 'left') { seekBy(-settings.current.seekStep); return true; }
      if (action === 'right') { seekBy(settings.current.seekStep); return true; }
      if (action === 'enter') { togglePlay(); return true; }
      if (action === 'down') { openPanel('episodes'); return true; }
      if (action === 'up') { showOsd(); return true; }
      if (action === 'back') { save(); router.back(); return true; }
      return false;
    }
    showOsd();
    const focused = document.activeElement;
    const onBar = focused && focused.classList && focused.classList.contains('player-bar');
    if (onBar && (action === 'left' || action === 'right')) { seekBy(action === 'left' ? -settings.current.seekStep : settings.current.seekStep); return true; }
    if (action === 'back') {
      if (status === 'playing') { setOsd(false); return true; }
      save(); router.back(); return true;
    }
    return false;
  });

  const shownTime = seekTarget != null ? seekTarget : time.current;
  const pct = time.duration ? Math.min(100, shownTime / time.duration * 100) : 0;
  const bufferedPct = time.duration ? Math.min(100, time.buffered / time.duration * 100) : 0;
  const busy = status === 'loading' || (progress && progress.phase === 'buffer');

  return (
    <div class={'player' + (osd || status !== 'playing' ? ' osd-visible' : '')}>
      <video ref={video} class="player-video" preload="auto" playsinline />

      <Danmaku enabled={danmakuOn && status === 'playing'} currentTime={time.current} comments={dmComments} />

      {busy && status !== 'error' && (
        <div class="player-loading">
          <span class="spinner spinner-lg" />
          <span>{phaseLabel(progress, reconnecting)}</span>
        </div>
      )}

      {seekTarget != null && !osd && (
        <div class="player-seek-badge">
          <div>{seekTarget >= time.current ? '▶▶ ' : '◀◀ '}{formatTime(seekTarget)} / {formatTime(time.duration)}</div>
          <div class="player-seek-line"><i style={{ width: pct + '%' }} /></div>
        </div>
      )}

      {status === 'error' && (
        <div class="player-error" data-focus-scope>
          <div class="player-error-title">第 {episode && episode.vid_index} 集暂时无法播放</div>
          <div class="player-error-text">{error}</div>
          {elsewhere && elsewhere.note && <div class="player-error-text" role="status">{elsewhere.note}</div>}
          <div class="player-error-actions">
            <button type="button" tabIndex={-1} class="btn btn-primary focusable" data-autofocus
              onClick={() => reconnect(false)}>重试</button>
            {/* Not disabled while searching: a disabled button would drop the remote's focus. */}
            {elsewhere && <button type="button" tabIndex={-1} class="btn focusable" onClick={lookElsewhere}>
              {elsewhere.loading ? '正在查找…' : elsewhere.results ? '重新查找' : '查找其他来源'}</button>}
            {elsewhere && (elsewhere.results || []).map(r => (
              <button key={r.series.series_id} type="button" tabIndex={-1} class="btn focusable"
                onClick={() => router.replace('player', { series: r.series, index: r.index })}>改看{SOURCE_LABEL[r.source]}第 {r.index + 1} 集</button>
            ))}
            {nextIndex >= 0 && <button type="button" tabIndex={-1} class="btn focusable" onClick={() => go(nextIndex)}>播放下一集</button>}
            <button type="button" tabIndex={-1} class="btn focusable" onClick={() => router.back()}>返回详情</button>
          </div>
        </div>
      )}

      <div class="player-top">
        <div class="player-title">{series.series_title}</div>
        <div class="player-sub">第 {episode ? episode.vid_index : '-'} 集 / 共 {episodes.length} 集{rate !== 1 ? ' · ' + rate + '×' : ''}</div>
        {formatPicture(picture.width, picture.height) && <div class="player-meta">{formatPicture(picture.width, picture.height)}</div>}
        <div class="player-clock">{formatClock(now)}</div>
      </div>

      {upNext && nextIndex >= 0 && status === 'playing' && (
        <div class="player-upnext">即将播放 第 {episodes[nextIndex].vid_index} 集</div>
      )}

      {status !== 'error' && (
        <div class="player-osd">
          <div class="player-bar-row">
            <span class="player-time">{formatTime(shownTime)}</span>
            <div class="player-bar focusable" tabIndex={-1} role="slider" aria-label="播放进度"
              aria-valuemin={0} aria-valuemax={Math.floor(time.duration)} aria-valuenow={Math.floor(shownTime)}
              data-nav-up="none">
              <i class="player-bar-buffered" style={{ width: bufferedPct + '%' }} />
              <i class="player-bar-fill" style={{ width: pct + '%' }} />
              <i class="player-bar-knob" style={{ left: pct + '%' }} />
            </div>
            <span class="player-time">{formatTime(time.duration)}</span>
          </div>
          <div class="player-controls">
            <button type="button" tabIndex={-1} class="ctrl focusable" disabled={prevIndex < 0} onClick={() => go(prevIndex)} aria-label="上一集"><Icon name="prev" /><span>上一集</span></button>
            <button type="button" tabIndex={-1} class="ctrl ctrl-main focusable" data-autofocus onClick={togglePlay} aria-label={status === 'playing' ? '暂停' : '播放'}>
              <Icon name={status === 'playing' ? 'pause' : 'play'} /><span>{status === 'playing' ? '暂停' : status === 'ended' ? '重播' : '播放'}</span>
            </button>
            <button type="button" tabIndex={-1} class="ctrl focusable" disabled={nextIndex < 0} onClick={() => go(nextIndex)} aria-label="下一集"><Icon name="next" /><span>下一集</span></button>
            <button type="button" tabIndex={-1} class="ctrl focusable" onClick={() => openPanel('episodes')}><Icon name="list" /><span>选集</span></button>
            <button type="button" tabIndex={-1} class="ctrl focusable" onClick={() => openPanel('speed')}><Icon name="speed" /><span>{rate}×</span></button>
          </div>
          <div class="player-hints">
            <span><b>◀ ▶</b> 快退/快进 {settings.current.seekStep} 秒</span>
            <span><b>频道 ▲▼</b> 切换剧集</span>
            <span><b class="key-green" /> 选集</span>
            <span><b class="key-yellow" /> 倍速</span>
            <span><b class="key-blue" /> 弹幕{danmakuOn ? '' : '(关)'}</span>
          </div>
        </div>
      )}

      {panel === 'episodes' && (
        <div class="player-panel" data-focus-scope>
          <h2 class="player-panel-title">选集 <small>共 {episodes.length} 集</small></h2>
          <div class="player-panel-body" data-scroll="y" data-scroll-pad="80">
            <div class="episode-grid episode-grid-compact">
              {episodes.map((ep, i) => (
                <button key={ep.vid} type="button" tabIndex={-1}
                  class={'episode focusable' + (i === index ? ' is-current is-watching' : '') + (ep.locked ? ' is-locked' : '')}
                  onClick={() => go(i)} aria-label={'第' + ep.vid_index + '集'}>
                  {ep.vid_index}{ep.locked && <Icon name="lock" class="episode-lock" />}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {panel === 'speed' && (
        <div class="player-panel player-panel-narrow" data-focus-scope>
          <h2 class="player-panel-title">播放速度</h2>
          <div class="speed-list">
            {RATES.map(r => (
              <button key={r} type="button" tabIndex={-1} class={'speed-item focusable' + (r === rate ? ' is-current' : '')} onClick={() => changeRate(r)}>
                {r === 1 ? '1.0× 正常' : r + '×'}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
