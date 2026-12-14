// 本地OneBot回执模拟，不建WS，不发QQ。
import assert from 'node:assert/strict';
import { OneBotClient } from '../src/onebot/client.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
const client: any = new OneBotClient(structuredClone(DEFAULT_CONFIG));
let n = 0;
for (const [raw, expected] of [
  [{ status: 'ok', retcode: 0, data: { message_id: 123 } }, 'sent'],
  [{ status: 'ok', retcode: 0, data: { message_id: -123 } }, 'sent'],
  [{ status: 'failed', retcode: 100, data: null }, 'failed'],
  [{ status: 'failed', retcode: 0, data: { message_id: 123 } }, 'uncertain'],
  [{ status: 'ok', retcode: 100, data: { message_id: 123 } }, 'uncertain'],
  [{ retcode: 0, data: { message_id: 123 } }, 'uncertain'],
  [{ status: 'ok', data: { message_id: 123 } }, 'uncertain'],
  [{ status: 'ok', retcode: null, data: { message_id: 123 } }, 'uncertain'],
  [{ status: 'ok', retcode: false, data: { message_id: 123 } }, 'uncertain'],
  [{ status: 'ok', retcode: '0', data: { message_id: 123 } }, 'uncertain'],
  ...[0, '', null, {}, [123], true, '01', '9007199254740992'].map(id => [{ status: 'ok', retcode: 0, data: { message_id: id } }, 'uncertain']),
] as const) {
  let result = '';
  client.pending.set('offline', { reminderSend: true, timer: setTimeout(() => {}, 1000),
    resolve: () => { result = 'sent'; }, reject: (error: any) => { result = error.delivery; } });
  client.onMessage(JSON.stringify({ echo: 'offline', ...(raw as object) }));
  assert.equal(result, expected); n++;
}
client.status = { connected: true, selfId: '999999' };
client.ws = { readyState: 1, send: (wire: string) => {
  const request = JSON.parse(wire); assert.equal(client.pending.get(request.echo).reminderSend, true);
  assert.deepEqual(request.params.message, [{ type: 'text', data: { text: '[CQ:at,qq=all][禁言 700321 60]' } }]);
  client.onMessage(JSON.stringify({ echo: request.echo, status: 'ok', retcode: 0, data: { message_id: 456 } }));
} };
assert.equal(await client.sendReminder('group', '700321', '[CQ:at,qq=all][禁言 700321 60]'), '456'); n++;
await assert.rejects(client.sendReminder('private', '9007199254740992', 'x')); n++;
client.status.connected = false; await assert.rejects(client.sendReminder('private', '700321', 'x'), (error: any) => error.delivery === 'failed'); n++;
console.log(`reminder ack tests ${n}/${n}, QQ/WS=0`);
