import assert from 'node:assert/strict';
import test from 'node:test';
import { announcement, lanIp, parseManager } from './managerDiscovery';

const ip = '10.2.0.22';
const reply = () => announcement('subwoofer.local', 4400, 'client', [ip]);
test('local announcements include the active HTTPS port and mode only', () => {
  assert.deepEqual(parseManager(reply(), ip), {
    ip,
    name: 'subwoofer',
    port: 4400,
    mode: 'client',
  });
  assert.equal(parseManager(reply(), '10.2.0.21'), null);
  assert.equal(parseManager({ ...reply(), additionals: [] }, ip), null);
});
test('ignore unrelated or invalid announcements', () => {
  const wrong = reply();
  wrong.answers[0].name = '_http._tcp.local';
  assert.equal(parseManager(wrong, ip), null);
  const gone = reply();
  assert.ok(gone.answers[0].type === 'PTR');
  gone.answers[0].ttl = 0;
  assert.equal(parseManager(gone, ip), null);
  assert.equal(parseManager(announcement('speaker', 0, 'both', [ip]), ip), null);
  const txt = reply();
  txt.additionals = txt.additionals!.filter((r) => r.type !== 'TXT');
  assert.equal(parseManager(txt, ip), null);
});
test('only advertise IPv4 LAN addresses', () => {
  for (const addr of [
    '127.0.0.1',
    '8.8.8.8',
    '172.32.0.1',
    '::1',
    '192.168.1.1/path',
    '10.0.1.256',
  ])
    assert.equal(lanIp(addr), false);
  for (const addr of ['169.254.12.32', '10.8.8.8', '192.168.4.13', '172.31.252.9'])
    assert.ok(lanIp(addr));
});
