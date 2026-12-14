import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { timedApiFetch } from '../src/core/api-transport-timing.ts';

const server = createServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  if (req.url === '/slow') await setTimeout(100);
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(String(bytes));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
try {
  const slow = timedApiFetch(`${base}/slow`, { method: 'POST', body: 'x'.repeat(256 * 1024) });
  const fast = timedApiFetch(`${base}/fast?q=1`, { method: 'POST', body: '你好' });
  const [slowBody, fastBody] = await Promise.all([slow.response.then(r => r.text()), fast.response.then(r => r.text())]);
  assert.equal(slowBody, String(256 * 1024));
  assert.equal(fastBody, '6');
  for (const request of [slow, fast]) {
    const { bodySentMs, firstResponseHeadersMs } = request.snapshot();
    assert(typeof bodySentMs === 'number' && typeof firstResponseHeadersMs === 'number');
    assert(firstResponseHeadersMs >= bodySentMs);
  }
  assert(slow.snapshot().firstResponseHeadersMs! >= 90, 'server wait belongs in headers timing, not sending time');
  console.log('PASS real HTTP upload timing, delayed response and concurrent request isolation');
} finally {
  server.close();
  await once(server, 'close');
}
