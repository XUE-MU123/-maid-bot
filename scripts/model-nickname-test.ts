import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { ModelNickname, nicknameBase } from '../src/modules/model-nickname.ts';

assert.equal(nicknameBase('柚子 (GPT-6.2-sol)'), '柚子');
assert.equal(nicknameBase('柚子 （旧模型）'), '柚子');
assert.equal(nicknameBase('柚子'), '柚子');

let model = 'GPT-6.2-sol';
const writes: Array<{ action: string; params: Record<string, unknown> }> = [];
let finishFirst: () => void = () => {};
const nickname = new ModelNickname({
  async call<T>(action: string, params: Record<string, unknown> = {}) {
    writes.push({ action, params });
    if (writes.length === 1) await new Promise<void>(resolve => { finishFirst = resolve; });
    return null as T;
  },
}, () => model);

nickname.sync();
assert.equal(writes.length, 0);
nickname.onLogin('柚子 (旧模型)');
assert.deepEqual(writes, [{ action: 'set_qq_profile', params: { nickname: '柚子 (GPT-6.2-sol)' } }]);
model = 'intermediate';
nickname.sync();
model = 'final-model';
nickname.sync();
assert.equal(writes.length, 1);
finishFirst();
await setImmediate();
assert.deepEqual(writes[1], { action: 'set_qq_profile', params: { nickname: '柚子 (final-model)' } });
assert.equal(writes.length, 2);
nickname.sync();
nickname.onDisconnect();
nickname.sync();
nickname.onLogin('柚子 (final-model)');
assert.equal(writes.length, 2);
nickname.onDisconnect();
model = 'offline-change';
nickname.sync();
assert.equal(writes.length, 2);
nickname.onLogin('柚子 (final-model)');
await setImmediate();
assert.deepEqual(writes[2], { action: 'set_qq_profile', params: { nickname: '柚子 (offline-change)' } });
console.log('model nickname tests passed');
