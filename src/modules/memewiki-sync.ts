// Network-only helpers. Never imported/executed upstream code; no configurable endpoints.
export const PUBLIC_API = 'https://cnmeme.wiki/api/v1/public/memes';
export const VERSION_URL = 'https://raw.githubusercontent.com/thawline/dsh-memewiki/main/package.json';
export const REPOSITORY = 'https://github.com/thawline/dsh-memewiki';
export type NetworkFetch = typeof globalThis.fetch;
export class MemeWikiError extends Error {
  status: number;
  constructor(status: number, category: string) { super(category); this.name = 'MemeWikiError'; this.status = status; }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MemeWikiError(400, 'invalid_object');
  return value as Record<string, unknown>;
}
export function validSlug(value: string): boolean {
  return value.length > 0 && value.length <= 256 && value !== '.' && value !== '..' && !/[\u0000-\u001f\u007f/\\?#]/u.test(value);
}
export class PublicReader {
  fetcher: NetworkFetch;
  bytes = 0;
  deadline: number;
  constructor(fetcher: NetworkFetch, deadline = Date.now() + 600_000) { this.fetcher = fetcher; this.deadline = deadline; }
  async json(url: string): Promise<Record<string, unknown>> {
    const u = new URL(url);
    const publicPath = u.origin === 'https://cnmeme.wiki' && (u.pathname === '/api/v1/public/memes' || /^\/api\/v1\/public\/memes\/[^/]+$/.test(u.pathname));
    if ((!publicPath && url !== VERSION_URL) || u.username || u.password || u.hash) throw new MemeWikiError(502, 'network_policy');
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw new MemeWikiError(502, 'network_timeout');
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new MemeWikiError(502, 'network_timeout')); }, Math.min(12_000, remaining)); });
      try {
        return await Promise.race([timeout, (async () => {
          const response = await this.fetcher(url, { method: 'GET', redirect: 'error', signal: controller.signal, headers: { 'accept': 'application/json', 'user-agent': 'maid-bot-memewiki/0.1.20' } });
          if (response.redirected || (response.url && response.url !== url)) throw new MemeWikiError(502, 'network_redirect');
          if (!response.ok) throw new MemeWikiError(502, response.status === 429 || response.status >= 500 ? 'network_retry' : 'network_http');
          const limit = url === VERSION_URL ? 32_768 : 2_097_152;
          const length = Number(response.headers.get('content-length'));
          if (Number.isFinite(length) && length > limit) { await response.body?.cancel(); throw new MemeWikiError(502, 'network_size'); }
          const reader = response.body?.getReader();
          if (!reader) throw new MemeWikiError(502, 'network_data');
          const chunks: Uint8Array[] = []; let size = 0;
          try {
            for (;;) {
              const chunk = await reader.read(); if (chunk.done) break;
              size += chunk.value.length; this.bytes += chunk.value.length;
              if (size > limit || this.bytes > 67_108_864) throw new MemeWikiError(502, 'network_size');
              chunks.push(chunk.value);
            }
          } finally { try { await reader.cancel(); } catch { /* no remote text */ } }
          try { return object(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { throw new MemeWikiError(502, 'network_data'); }
        })()]);
      } catch (error) {
        const category = error instanceof MemeWikiError ? error.message : 'network_unavailable';
        if (attempt === 2 || !['network_retry', 'network_unavailable', 'network_timeout'].includes(category)) throw new MemeWikiError(502, category);
        // Small bounded backoff; never use server-provided Retry-After or URLs.
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      } finally { if (timer) clearTimeout(timer); controller.abort(); }
    }
    throw new MemeWikiError(502, 'network_unavailable');
  }
}
function decode(text: string): string {
  return text.replace(/&#(x[0-9a-f]+|\d+);/gi, (_, raw: string) => {
    const n = raw[0].toLowerCase() === 'x' ? parseInt(raw.slice(1), 16) : Number(raw);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd';
  }).replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function inline(html: string): string { return decode(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim(); }
function block(html: string): string {
  return inline(html.replace(/<\/(?:p|li|ul|ol|blockquote|pre)>/gi, '\n\n').replace(/<li[^>]*>/gi, '- ')).replace(/\n{3,}/g, '\n\n');
}
export function remoteFields(item: Record<string, unknown>): Record<string, unknown> {
  if (typeof item.content_html !== 'string' || item.content_html.length > 300_000) throw new MemeWikiError(502, 'network_data');
  const sections = [...item.content_html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|$)/gi)].map(m => ({ title: inline(m[1]), text: block(m[2]) }));
  const strings = (v: unknown, separator: string): string => {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && v.length <= 100 && v.every(s => typeof s === 'string')) return v.join(separator);
    throw new MemeWikiError(502, 'network_data');
  };
  return { title: item.title, slug: item.slug, tags: strings(item.tags, '、'), aliases: strings(item.aliases, ','), summary: strings(item.summary, ''), origin: sections.find(s => s.title === '来源')?.text || '', usage: sections.find(s => s.title === '用法')?.text || '', other: sections.filter(s => s.title !== '来源' && s.title !== '用法').map(s => `${s.title}\n${s.text}`).join('\n\n') };
}
