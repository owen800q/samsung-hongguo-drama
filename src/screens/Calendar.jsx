import { useEffect, useRef, useState } from 'preact/hooks';
import { useRouter, useKeys } from '../router.js';
import { browseList } from '../sources/index.js';
import { getReservations, isReserved, toggleReservation, subscribe } from '../lib/storage.js';
import { errorMessage } from '../lib/format.js';
import { TabRow } from '../components/TabRow.jsx';
import { PosterGrid } from '../components/PosterGrid.jsx';
import { Empty, PosterSkeleton } from '../components/Status.jsx';
import { toast } from '../components/Toast.jsx';

const CATEGORIES = [
  { value: 'real-drama', label: '真人剧' },
  { value: 'comic-drama', label: '漫剧' },
  { value: 'ai-drama', label: 'AI剧' },
];

export function Calendar() {
  const router = useRouter();
  const [category, setCategory] = useState('real-drama');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reservations, setReservations] = useState(getReservations);
  const request = useRef(0);

  useEffect(() => subscribe(kind => { if (kind === 'reservations') setReservations(getReservations()); }), []);

  function load(force) {
    const id = ++request.current;
    setLoading(true);
    setError('');
    browseList({ source: 'hongguo', category: category, page: 1, forceRefresh: !!force }).then(res => {
      if (id !== request.current) return;
      if (!res || !res.success) throw new Error((res && res.error) || '加载失败');
      setItems(res.results || []);
      setLoading(false);
    }).catch(e => {
      if (id !== request.current) return;
      setError(errorMessage(e, '日历加载失败'));
      setLoading(false);
    });
  }

  useEffect(() => { load(false); }, [category]);

  useKeys(action => {
    if (action !== 'red') return false;
    const el = document.activeElement;
    const i = el && el.getAttribute && el.getAttribute('data-index');
    if (i == null || !items[i]) return false;
    const on = toggleReservation(items[i]);
    toast(on ? '已预约「' + items[i].series_title + '」' : '已取消预约「' + items[i].series_title + '」');
    return true;
  });

  return (
    <div class="page" data-scroll="y" data-scroll-pad="160">
      <header class="page-header page-header-row">
        <h1 class="page-title">上新日历</h1>
        {reservations.length > 0 && (
          <div class="page-tools">
            <span class="pill-accent">{reservations.length} 部已预约</span>
          </div>
        )}
      </header>
      <TabRow label="分类" group="calendar-category" items={CATEGORIES} value={category} onChange={setCategory} />
      <div class="page-tools" style="padding: 0 var(--gutter); margin-bottom: 12px;">
        <span class="hint-inline"><b class="key-red" /> 预约 / 取消预约</span>
      </div>
      <section class="page-body">
        {items.length > 0 && (
          <PosterGrid items={items} group="calendar-grid" autofocusFirst
            onSelect={item => router.push('detail', { series: item })}
            posterProps={item => ({
              badge: isReserved(item.series_id) ? '已预约' : null,
              subtitle: (item.episode_count || 0) + '集',
            })} />
        )}
        {loading && items.length === 0 && <PosterSkeleton />}
        {!loading && error && (
          <Empty title="日历加载失败" message={error} onAction={() => load(true)} />
        )}
        {!loading && !error && items.length === 0 && (
          <Empty title="暂无新剧" message="换个分类看看。" />
        )}
      </section>
    </div>
  );
}
