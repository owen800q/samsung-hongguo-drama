// "查找其他来源": the same series on 西饭 / 河马, offline.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.window = { localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) } };
const { setTransport } = await import('../src/lib/http.js');
const { saveSettings } = await import('../src/lib/storage.js');
const { findElsewhere } = await import('../src/sources/index.js');

const series = (title, n) => ({ series_id: '7100000000000000001', series_title: title, episodes: Array.from({ length: n }, (_, i) => ({ vid: String(i), vid_index: i + 1 })) });

/** xifan / hema: [{ id, title, n, free, numbers }] or 'down'. Logs every request. */
function fake({ xifan = [], hema = [] }) {
  const log = [];
  setTransport(async (url, options) => {
    log.push(url);
    const reply = data => ({ status: 200, data: typeof data === 'string' ? data : JSON.stringify(data), url, header: () => null });
    const u = new URL(url);
    const numbers = d => d.numbers || Array.from({ length: d.n }, (_, i) => i + 1);
    if (u.hostname === 'xifan-api-cn.youlishipin.com') {
      if (xifan === 'down') return { status: 502, data: '', url, header: () => null };
      if (u.pathname === '/xifan/search/getSearchList') return reply({ ret: 0, result: { elements: [{ contents: xifan.map(d => ({ duanjuVo: { source: 's', duanjuId: d.id, title: d.title, total: d.listed || d.n } })) }] } });
      const d = xifan.find(x => x.id === u.searchParams.get('duanjuId'));
      return reply({ ret: 0, result: { source: 's', duanjuId: d.id, title: d.title, episodeList: numbers(d).map(i => ({ episodeId: 'e' + i, index: i, unlock: i <= d.free, playUrl: 'https://v.example.com/' + i + '.mp4' })) } });
    }
    assert.equal(u.hostname, 'www.kuaikaw.cn', 'no other host is asked');
    if (hema === 'down') return { status: 502, data: '', url, header: () => null };
    if (options.method === 'POST') return reply({ retCode: 0, data: { isMore: 0, bookList: hema.map(d => ({ bookId: d.id, bookName: d.title, totalChapterNum: d.listed || d.n })) } });
    const d = hema.find(x => u.pathname === '/drama/' + x.id);
    return reply('<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: {
      bookInfoVo: { bookId: d.id, bookName: d.title }, chapterList: numbers(d).map(i => ({ chapterId: String(i), chapterIndex: i, isCharge: i <= d.free ? '0' : '1' })) } } }) + '</script>');
  });
  return log;
}

test('the same title and episode count is offered at the same episode, open episodes first', async () => {
  store.clear();
  fake({ xifan: [{ id: 'a', title: '剧名 甲乙', n: 20, free: 5 }], hema: [{ id: '11', title: '剧名，甲乙', n: 20, free: 20 }] });
  const r = await findElsewhere(series('剧名，甲乙', 20), 7);
  assert.deepEqual(r.results.map(x => [x.source, x.index, x.locked]), [['hema', 6, false], ['xifan', 6, true]]);
  assert.equal(r.results[0].series.episodes[6].vid_index, 7);
  assert.deepEqual(r.errors, []);
});

test('another season, a similar title, a re-cut version or odd numbering is not offered', async () => {
  store.clear();
  fake({
    xifan: [{ id: 'a', title: '剧名第二季', n: 20, free: 20 }, { id: 'b', title: '新剧名', n: 20, free: 20 }, { id: 'c', title: '剧名', n: 25, free: 25 }],
    // The search states 20 episodes, the detail lists 19 or skips a number.
    hema: [{ id: '11', title: '剧名', n: 19, listed: 20, free: 19 }, { id: '12', title: '剧名', n: 20, free: 30, numbers: Array.from({ length: 20 }, (_, i) => (i < 4 ? i + 1 : i + 2)) }],
  });
  const r = await findElsewhere(series('剧名', 20), 7);
  assert.deepEqual(r.results, []);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.asked, ['xifan', 'hema']);
});

test('a source that is down is named, not counted as "not found"', async () => {
  store.clear();
  fake({ xifan: 'down', hema: [] });
  const r = await findElsewhere(series('剧名', 20), 7);
  assert.deepEqual(r.results, []);
  assert.deepEqual(r.errors.map(e => e.source), ['xifan']);
});

test('sources turned off are not asked, and other sources than 红果 are not looked up', async () => {
  store.clear();
  saveSettings({ disabledSources: ['xifan', 'hema'] });
  const log = fake({});
  assert.deepEqual((await findElsewhere(series('剧名', 20), 7)).asked, []);
  store.clear();
  assert.deepEqual((await findElsewhere(Object.assign(series('剧名', 20), { series_id: 'hema:1' }), 7)).results, []);
  assert.deepEqual(log, []);
  setTransport(null);
});
