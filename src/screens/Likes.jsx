import { useEffect, useState } from 'preact/hooks';
import { useRouter, useKeys } from '../router.js';
import { getLikes, removeLike, subscribe } from '../lib/storage.js';
import { PosterGrid } from '../components/PosterGrid.jsx';
import { Empty } from '../components/Status.jsx';
import { toast } from '../components/Toast.jsx';

export function Likes() {
  var router = useRouter();
  var [items, setItems] = useState(getLikes);
  useEffect(function () { return subscribe(function (kind) { if (kind === 'likes') setItems(getLikes()); }); }, []);

  useKeys(function (action) {
    if (action !== 'red') return false;
    var el = document.activeElement;
    var i = el && el.getAttribute && el.getAttribute('data-index');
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
          </div>
        )}
      </header>
      <section class="page-body">
        {items.length > 0 ? (
          <PosterGrid items={items} group="likes-grid" autofocusFirst
            onSelect={function (item) { router.push('detail', { series: item }); }} />
        ) : (
          <Empty title="还没有点赞的剧" message="在剧集详情页按「点赞」，喜欢的剧会收藏在这里。" />
        )}
      </section>
    </div>
  );
}
