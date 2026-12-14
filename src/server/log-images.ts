import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadLogMedia } from '../core/log-media.ts';
import type { LogMediaBytes } from '../core/log-media.ts';

/** Cookie authentication is enforced by panel-auth-gateway before reaching panel. */
export async function serveLogImage(req: IncomingMessage, res: ServerResponse, url: URL,
  load: (id: string, signal?: AbortSignal) => Promise<LogMediaBytes | null> = loadLogMedia): Promise<void> {
  const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  const unavailable = () => {
    if (res.destroyed) return;
    res.writeHead(404, { ...headers, 'content-type': 'text/plain; charset=utf-8', 'content-length': 9 });
    res.end('Not found');
  };
  if (req.method !== 'GET') {
    res.writeHead(405, { ...headers, allow: 'GET', 'content-length': 0 }); res.end(); return;
  }
  const match = /^\/api\/log-images\/([a-f0-9]{64})$/.exec(url.pathname);
  // No URL/path query inputs; thumbnail is a display hint only. Return original bytes
  // rather than invoke native image decoders on untrusted compressed image dimensions.
  if (!match || [...url.searchParams.keys()].some(key => key !== 'thumb')
    || (url.search && (url.searchParams.getAll('thumb').length !== 1 || url.searchParams.get('thumb') !== '1'))) { unavailable(); return; }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  req.once('aborted', cancel); res.once('close', cancel);
  try {
    const image = await load(match[1]!, controller.signal);
    if (res.destroyed) return;
    if (!image) { unavailable(); return; }
    res.writeHead(200, { ...headers, 'content-type': image.mime, 'content-length': image.body.length });
    res.end(image.body);
  } catch { unavailable(); }
  finally { req.off('aborted', cancel); res.off('close', cancel); }
}
