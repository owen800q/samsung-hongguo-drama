// 红果 search through the App when the website refuses the request, against a stub transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTransport } from '../src/lib/http.js';
import { search } from '../src/sources/hongguo.js';
import { rankResults } from '../src/sources/seasons.js';
import { setPlaybackPacing } from '../src/sources/app-source.js';

const cell = (id, title) => '{"show_type":369,"video_data":[{"series_id":"' + id + '","title":"' + title + '","rec_text":"3358万热度","episode_cnt":109,'
  + '"category_schema":"[{\\"name\\":\\"家庭\\"},{\\"name\\":\\"现代\\"}]","video_detail":{"series_id":' + id + ',"series_title":"' + title + '","series_intro":"简介","series_cover":"https://p3.example.com/a.image"}}]}';
const post = '{"show_type":532,"video_data":[{"series_id":"7703534106834914366","title":"帖子","content_type":1001}]}';
// A card whose series sit in a JSON string.
const card = cells => JSON.stringify({ show_type: 612, cell_name: '系列剧', lynx_data: '{"cell_data":[' + cells.join(',') + ']}' });
const tabs = (cells, more) => '{"code":0,"search_tabs":[{"tab_type":11,"data":[' + cells.join(',') + '],' + more + '},{"tab_type":29,"data":null}]}';

let calls;
function stub(app, site = () => ({ status: 444, data: 'Access Denied' })) {
  calls = { site: 0, register: 0, app: [] };
  setPlaybackPacing(0);
  setTransport(async (url, options) => {
    const u = new URL(url);
    let res;
    if (/device_register/.test(u.pathname)) res = { data: '{"device_id_str":"' + (1000 + ++calls.register) + '","install_id_str":"2001"}' };
    else if (u.host === 'hongguoduanju.com') { calls.site++; res = site(u); }
    else {
      assert.equal(u.pathname, '/reading/bookapi/search/tab/v1/');
      assert.ok(options.headers['x-medusa'] && options.headers['x-helios'], 'v5 signed');
      calls.app.push(u.searchParams);
      res = app(u.searchParams);
    }
    // Like the real transport: an HTTP error status rejects.
    if (res.status >= 400) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
    return { status: 200, data: res.data, url, header: () => null };
  });
}
test.after(() => { setTransport(null); setPlaybackPacing(null); });

test('a refused website search is answered by the App, page after page', async () => {
  stub(q => q.get('offset') === '0'
    ? { data: tabs([cell('7690406030894713881', '总裁归来'), post], '"has_more":true,"next_offset":6,"passback":"6","search_id":"S1"') }
    : { data: tabs([cell('7701657619198397465', '冰山总裁')], '"has_more":false,"next_offset":16,"passback":"16","search_id":"S1"') });
  const first = await search('总裁', 1);
  assert.ok(first.success, first.error);
  assert.deepEqual(first.results, [{
    series_id: '7690406030894713881', series_title: '总裁归来', cover: 'https://p3.example.com/a.image', episode_count: 109,
    tags: ['家庭', '现代'], intro: '简介', heat: '3358万热度', source: 'hongguo',
  }], 'posts are left out');
  assert.deepEqual([first.hasMore, first.nextPage, calls.app[0].get('tab_type'), calls.app[0].get('search_id')], [true, 2, '11', null]);

  const second = await search('总裁', 2);
  assert.deepEqual([second.results[0].series_id, second.hasMore], ['7701657619198397465', false]);
  assert.deepEqual(['offset', 'search_id', 'passback'].map(k => calls.app[1].get(k)), ['6', 'S1', '6']);
  assert.deepEqual([calls.site, calls.app.length, calls.register], [1, 2, 1], 'the website is not asked again right away');
});

test('a later page without a cursor walks there from the first', async () => {
  stub(q => ({ data: tabs([cell('769040603089471388' + q.get('offset'), '剧' + q.get('offset'))], '"has_more":true,"next_offset":' + (Number(q.get('offset')) + 1) + ',"passback":"","search_id":"S2"') }));
  const r = await search('第三页', 3);
  assert.deepEqual(calls.app.map(q => q.get('offset')), ['0', '1', '2']);
  assert.equal(r.results[0].series_title, '剧2');
});

test('the seasons in a 系列剧 card are listed, under the name the search matched', async () => {
  const renamed = cell('7677874167550594110', '旧名第二季').replace('"series_title":"旧名第二季"', '"series_title":"新名第二季"');
  stub(() => ({ data: tabs([cell('7690406030894713881', '旧名'), card([renamed, post]), '{"show_type":612,"lynx_data":"not json"}'], '"has_more":false') }));
  const r = await search('旧名', 1);
  assert.deepEqual(r.results.map(x => [x.series_id, x.series_title]), [['7690406030894713881', '旧名'], ['7677874167550594110', '旧名第二季']]);
});

test('a device the App turns away is replaced once; another refusal is reported', async () => {
  let n = 0;
  stub(() => (++n === 1 ? { data: '{"Code":110001}' } : { data: tabs([cell('7690406030894713881', '总裁归来')], '"has_more":false') }));
  assert.ok((await search('换设备', 1)).success);
  assert.equal(calls.register, 2);

  stub(() => ({ data: '{"Code":110001}' }));
  const r = await search('一直拒绝', 1);
  assert.equal(r.success, false);
  assert.match(r.error, /红果搜索暂不可用/);
  assert.equal(calls.app.length, 2);
});

test('a series found under two names is kept under the one that matches the keyword', () => {
  const r = (series_id, series_title) => ({ series_id, series_title, source: 'hongguo' });
  const ranked = rankResults([r('1', '旧名'), r('2', '新名第二季'), r('2', '旧名第二季'), r('1', '新名')], '旧名');
  assert.deepEqual(ranked.map(x => [x.series_id, x.series_title]), [['1', '旧名'], ['2', '旧名第二季']]);
});
