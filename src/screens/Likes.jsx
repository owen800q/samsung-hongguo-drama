import { useEffect, useState } from 'preact/hooks';
import { useRouter, useKeys } from '../router.js';
import { clearLikes, getLikes, removeLike, subscribe } from '../lib/storage.js';
import { PosterGrid } from '../components/PosterGrid.jsx';
import { Empty } from '../components/Status.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Icon } from '../components/Icon.jsx';
import { toast } from '../components/Toast.jsx';

export function Likes() {
  const router = useRouter();
  const [items, setItems] = useState(getLikes);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => subscribe(kind => { if (kind === 'likes') setItems(getLikes()); }), []);

  useKeys(action => {
    if (action !== 'red') return false;
    const el = document.activeElement;
    const i = el && el.getAttribute && el.getAttribute('data-index');
    if (i == null || !items[i]) return false;
    removeLike(items[i].series_id);
    toast('已取消点赞「' + items[i].series_title + '」');
    return true;
  });

  return (
    <div class="page" data-scroll="y" data-scroll-pad="160">
      <header class="page-header page-header-row">
        <h1 class="page-title">我的点赞</h1>
        {items.length > 0 && (
          <div class="page-tools">
            <span class="hint-inline"><b class="key-red" /> 取消点赞</span>
            <button type="button" tabIndex={-1} class="btn btn-ghost focusable" onClick={() => setConfirm(true)}><Icon name="trash" />清空点赞</button>
          </div>
        )}
      </header>
      <section class="page-body">
        {items.length > 0 ? (
          <PosterGrid items={items} group="likes-grid" autofocusFirst onSelect={item => router.push('detail', { series: item })}
            posterProps={item => ({
              subtitle: '共' + item.total + '集',
            })} />
        ) : (
          <Empty title="还没有点赞的剧" message="在剧集详情页按「点赞」，喜欢的剧会收藏在这里。" />
        )}
      </section>
      {confirm && (
        <Dialog title="清空全部点赞？" message="清空后无法恢复。"
          actions={[{ label: '清空', danger: true, onSelect: () => { clearLikes(); setConfirm(false); } }, { label: '取消', autofocus: true, onSelect: () => setConfirm(false) }]}
          onClose={() => setConfirm(false)} />
      )}
    </div>
  );
}
