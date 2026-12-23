// Danmaku request and response, as desktop player 1.2.38 sends and reads them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { danmakuRequest, parseDanmaku, fetchDanmaku } from '../src/sources/comments.js';
import { setTransport } from '../src/lib/http.js';

const IDENTITY = { device_id: '1234567890123456789', iid: '2234567890123456789', cdid: 'synthetic-device' };
const entry = (id, text, offset) => ({ comment: { comment_id: id, common: { content: { text } }, expand: { offset_time: offset } }, data_type: 4 });

test('danmaku request: gzip JSON POST to the episode path', () => {
  const req = danmakuRequest(IDENTITY, '7000000000000000001', '7000000000000000002', 64000);
  const url = new URL(req.url);
  assert.equal(req.method, 'POST');
  assert.equal(url.pathname, '/novel/commentapi/comment/list/7000000000000000002/v1/');
  assert.equal(url.searchParams.get('device_id'), IDENTITY.device_id);
  assert.equal(req.headers['comment-source'], '601');
  assert.equal(req.headers['server-channel'], '1000');
  assert.ok(req.headers['x-medusa'] && req.headers['x-helios'] && req.headers['x-ss-stub']);
  assert.deepEqual(JSON.parse(gunzipSync(req.body).toString()), {
    comment_source: 601, server_channel: 1000, group_id: '7000000000000000002', group_type: 30,
    comment_type: 20, sort: 1, count: 90, cursor: '', aid: 8662, compliance_status: 0,
    business_param: { book_id: '7000000000000000001', start_offset_time: 64000, playlet_item_duration: 600000, need_danmaku_guide_type: [] },
  });
});

test('danmaku response: text, time in seconds and the next window', () => {
  const res = parseDanmaku({ code: 0, data: {
    common_list_info: { cursor: '{"start_offset_time":0,"end_offset_time":64000}', has_more: true },
    data_list: [entry('1', '第一', 28), entry('1', '第一', 28), entry('2', ' ', 40), entry('3', '好看', 1500), {}, null],
  } });
  assert.deepEqual(res.items.map(x => [x.id, x.text, x.time]), [['1', '第一', 0.028], ['3', '好看', 1.5]]);
  assert.equal(res.nextMs, 64000);
  assert.equal(res.hasMore, true);
  assert.deepEqual(parseDanmaku({}), { items: [], nextMs: 0, hasMore: false });
  assert.equal(parseDanmaku({ data: { common_list_info: { cursor: 'x' } } }).nextMs, 0);
});

test('danmaku is not asked for episodes of other sources', async () => {
  let calls = 0;
  setTransport(async () => { calls++; throw new Error('unexpected'); });
  try {
    assert.deepEqual((await fetchDanmaku('xifan:1', 'xifan:1:2', 0)).items, []);
    assert.equal(calls, 0);
  } finally { setTransport(null); }
});
