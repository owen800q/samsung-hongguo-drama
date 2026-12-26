import test from 'node:test';
import assert from 'node:assert/strict';
import { registerPlaybackDevice } from '../src/sources/playback-device.js';

const OK = { device_id_str: '4100000000000000001', install_id_str: '4100000000000000002' };
const register = async answer => {
  const hosts = [];
  const run = registerPlaybackDevice(async url => { hosts.push(new URL(url).hostname); return answer(hosts.length); });
  return { hosts, result: await run.catch(error => error) };
};
const unreachable = extra => { throw Object.assign(new Error('blocked'), { network: true }, extra); };

test('registration moves to a backup host only when a host cannot be reached', async () => {
  let r = await register(() => OK);
  assert.deepEqual(r.hosts, ['log5-applog-lf.fqnovel.com']);
  r = await register(n => (n < 3 ? unreachable() : OK));
  assert.deepEqual(r.hosts, ['log5-applog-lf.fqnovel.com', 'log5-applog.fqnovel.com', 'log.snssdk.com']);
  assert.equal(r.result.device_id, OK.device_id_str);
  r = await register(() => unreachable());
  assert.equal(r.hosts.length, 3);
  assert.equal(r.result.network, true);
  // A timeout has used up the time; a refusal is an answer.
  assert.equal((await register(() => unreachable({ timedOut: true }))).hosts.length, 1);
  r = await register(() => { throw Object.assign(new Error('403'), { status: 403 }); });
  assert.deepEqual([r.hosts.length, r.result.registrationFailure], [1, 'HTTP_403']);
  // An empty JSON answer ends it too.
  assert.equal((await register(() => ({}))).hosts.length, 1);
});
