import { useEffect, useRef } from 'preact/hooks';

const LANES = 10;
const MAX_VISIBLE = 20;
const DURATION_S = 8;
const WINDOW = 0.5;

export function Danmaku({ enabled, currentTime, comments }) {
  const layer = useRef(null);
  const shown = useRef(new Set());
  const lanes = useRef(new Array(LANES).fill(0));

  useEffect(() => {
    if (!enabled) {
      shown.current.clear();
      lanes.current = new Array(LANES).fill(0);
      return;
    }
    if (!comments || !comments.length) return;
    const el = layer.current;
    if (!el) return;
    const now = Number(currentTime) || 0;
    const active = el.childNodes.length;
    if (active >= MAX_VISIBLE) return;
    const time = Date.now();
    for (let i = 0; i < comments.length && el.childNodes.length < MAX_VISIBLE; i++) {
      const c = comments[i];
      if (Math.abs(c.time - now) > WINDOW) continue;
      const key = c.time + ':' + c.text;
      if (shown.current.has(key)) continue;
      shown.current.add(key);
      var lane = 0;
      var best = lanes.current[0];
      for (var j = 1; j < LANES; j++) {
        if (lanes.current[j] < best) { best = lanes.current[j]; lane = j; }
      }
      lanes.current[lane] = time + DURATION_S * 400;
      var item = document.createElement('span');
      item.className = 'danmaku-item';
      item.textContent = c.text;
      item.style.top = (lane * 48 + 10) + 'px';
      if (c.color) item.style.color = c.color;
      el.appendChild(item);
      (function (node) {
        setTimeout(function () {
          if (node.parentNode) node.parentNode.removeChild(node);
        }, DURATION_S * 1000 + 200);
      })(item);
    }
    if (shown.current.size > 500) {
      var arr = [];
      shown.current.forEach(function (k) { arr.push(k); });
      shown.current = new Set(arr.slice(arr.length - 200));
    }
  }, [enabled, currentTime, comments]);

  useEffect(() => {
    if (!enabled && layer.current) {
      while (layer.current.firstChild) layer.current.removeChild(layer.current.firstChild);
    }
  }, [enabled]);

  if (!enabled) return null;
  return <div ref={layer} class="danmaku-layer" />;
}
