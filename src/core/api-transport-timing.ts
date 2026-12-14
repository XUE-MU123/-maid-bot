import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';

interface Timing {
  url: URL;
  start: number;
  firstRequest?: object;
  bodySentMs?: number;
  firstResponseHeadersMs?: number;
}
interface UndiciEvent { request?: { origin?: string; path?: string }; response?: { statusCode?: number } }
const active = new AsyncLocalStorage<Timing>();
const requests = new WeakMap<object, Timing>();

channel('undici:request:create').subscribe(message => {
  const timing = active.getStore();
  const { request } = message as UndiciEvent;
  if (!timing || timing.firstRequest || !request || request.origin !== timing.url.origin
    || request.path !== timing.url.pathname + timing.url.search) return;
  timing.firstRequest = request;
  requests.set(request, timing);
});
channel('undici:request:bodySent').subscribe(message => {
  const { request } = message as UndiciEvent;
  const timing = request && requests.get(request);
  if (timing) timing.bodySentMs ??= Math.round(performance.now() - timing.start);
});
channel('undici:request:headers').subscribe(message => {
  const { request, response } = message as UndiciEvent;
  const timing = request && requests.get(request);
  if (timing && (response?.statusCode ?? 0) >= 200) {
    timing.firstResponseHeadersMs ??= Math.round(performance.now() - timing.start);
  }
});

/** Client-side timing: bodySent is a local write milestone, not a server receipt. */
export function timedApiFetch(url: string, init: RequestInit) {
  const timing: Timing = { url: new URL(url), start: performance.now() };
  const response = active.run(timing, () => fetch(url, init));
  return { response, snapshot: () => ({
    ...(timing.bodySentMs === undefined ? {} : { bodySentMs: timing.bodySentMs }),
    ...(timing.firstResponseHeadersMs === undefined ? {} : { firstResponseHeadersMs: timing.firstResponseHeadersMs }),
  }) };
}
