import { randomUUID } from 'node:crypto';
import {
  constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, opendirSync, realpathSync, statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const RECORD_BYTES = 128 * 1024;
const DETAILS_BYTES = 12 * 1024;
const STORE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 512;
const MIN_FREE_BYTES = 32 * 1024 * 1024;
const OWN_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;
const OMIT_KEY = /reasoning|thinking|analysis|authorization|authentication|credential|password|passwd|secret|^(?:token|accesstoken|refreshtoken|authtoken|bearertoken|idtoken)$|apikey|accesskey|privatekey|cookie|^(?:messages|prompt|input|headers)$/i;
const TRUNCATED = '[truncated]';
let configuration: { dir: string; keepDays: number } | undefined;

/** Configure a dedicated private directory. Failure disables disk writes, not diagnostics. */
export function configureDiagnostics(dir: string, keepDays: number): void {
  configuration = undefined;
  try {
    const target = resolve(dir);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    if (realpathSync(target) !== target || lstatSync(target).isSymbolicLink()) return;
    const fd = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return;
      fchmodSync(fd, 0o700);
    } finally { closeSync(fd); }
    configuration = { dir: target, keepDays: Math.min(14, Math.max(1, Number.isFinite(keepDays) ? keepDays : 7)) };
    cleanup(target, configuration.keepDays, 0);
  } catch { /* Diagnostics must never break the caller. */ }
}

function privateDirectory(dir: string): boolean {
  const stat = lstatSync(dir);
  return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(dir) === dir
    && (stat.mode & 0o777) === 0o700 && (!process.getuid || stat.uid === process.getuid());
}

function clip(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  return Buffer.from(text).subarray(0, Math.max(0, bytes - 32)).toString('utf8') + TRUNCATED;
}

function sanitize(record: unknown, secrets: string[]): { value: unknown; truncated: boolean } {
  const exact = [...new Set(secrets.filter(s => typeof s === 'string' && s.length > 0))].sort((a, b) => b.length - a.length);
  let nodes = 0;
  let truncated = false;
  const seen = new WeakSet<object>();
  const redact = (text: string): string => {
    // Exact replacement always precedes clipping, including keys and embedded JSON.
    for (const secret of exact) text = text.split(secret).join('[redacted]');
    return text
      .replace(/\\\//g, '/')
      .replace(/https?:\/\/[^\s<>"'`]+/gi, '[url omitted]')
      .replace(/data\s*:\s*image\/[^;,\s]+(?:;[^,\s]*)?,\s*[a-z0-9+/=_\s-]*/gi, '[image omitted]')
      .replace(/\bbearer\s+[^\s<>"',;]+/gi, 'Bearer [redacted]')
      .replace(/\b(?:api[_ -]?key|(?:access[_ -]?|refresh[_ -]?)?token|password|passwd|secret|authorization|(?:set[_-]?)?cookie)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s<>"',;]+)/gi, '[credential omitted]')
      .replace(/\bsk-[a-z0-9_-]+/gi, '[redacted]');
  };
  const visit = (value: unknown, depth: number): unknown => {
    if (++nodes > 2048 || depth > 16) { truncated = true; return TRUNCATED; }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'string') {
      // Raw provider responses often contain JSON serialized inside a field.
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { return visit(JSON.parse(value), depth + 1); } catch { /* HTML/plain text below. */ }
      }
      // Do not try to salvage malformed/streaming reasoning JSON or reasoning blocks.
      if (/(?:["']?(?:reasoning(?:_content)?|thinking|analysis)["']?\s*:|<\/?(?:think|thinking|analysis|reasoning)\b|\[\/?(?:analysis|thinking|reasoning)\])/i.test(value)) {
        return '[raw reasoning response omitted]';
      }
      if (/["'](?:api[_-]?key|access[_-]?token|password|authorization|cookie|secret)["']\s*:/i.test(value)) {
        return '[raw credential response omitted]';
      }
      const clean = redact(value);
      if (Buffer.byteLength(clean) > 64 * 1024) truncated = true;
      return clip(clean, 64 * 1024);
    }
    if (typeof value !== 'object') return '[unsupported value]';
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      const length = Math.min(value.length, 64);
      for (let i = 0; i < length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        result.push(descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1) : '[accessor omitted]');
      }
      if (value.length > length) { result.push(TRUNCATED); truncated = true; }
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    let count = 0;
    for (const key of Object.keys(value)) {
      if (OMIT_KEY.test(key.replace(/[^a-z0-9]/gi, ''))) continue;
      if (++count > 64) { result._truncated = true; truncated = true; break; }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      const cleanKey = clip(redact(key), 256);
      result[cleanKey] = descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1) : '[accessor omitted]';
    }
    return result;
  };
  return { value: visit(record, 0), truncated };
}

type ErrorFields = { code?: string; type?: string; message?: string; param?: string; request_id?: string };

/** Project only standard error fields. Never return an HTML page, request echo or arbitrary response object. */
export function publicModelError(response: unknown, secrets: string[], privateTexts: string[] = []): ErrorFields | undefined {
  const source = response && typeof response === 'object' && !Array.isArray(response) ? response as Record<string, unknown> : undefined;
  if (!source) return;
  const rawError = source.error;
  const nested = rawError && typeof rawError === 'object' && !Array.isArray(rawError) ? rawError as Record<string, unknown> : undefined;
  const identifier = (value: unknown): string | undefined => {
    if (typeof value !== 'string' && typeof value !== 'number') return;
    const text = String(value).trim();
    return /^[a-z\d_.:\[\]-]{1,128}$/i.test(text) && !/^sk-/i.test(text) && !secrets.some(secret => secret && text.includes(secret)) ? text : undefined;
  };
  const code = identifier(nested?.code) ?? identifier(source.code) ?? identifier(rawError) ?? identifier(nested?.status) ?? identifier(source.status);
  const type = identifier(nested?.type ?? source.type);
  const param = identifier(nested?.param ?? source.param);
  const request_id = identifier(nested?.request_id ?? source.request_id ?? source.requestId);
  // A string error that is not a code is commonly the entire explanatory message.
  const rawMessage = nested?.message ?? source.message ?? (typeof rawError === 'string' && !code ? rawError : undefined);
  let message: string | undefined;
  if (typeof rawMessage === 'string') {
    const text = rawMessage.trim();
    const hidden = text.startsWith('{') || text.startsWith('[') || /<\/?[a-z][^>]*>|data\s*:\s*image|(?:["']?(?:prompt|messages|reasoning_content|request[_ -]?body|input|headers)["']?\s*[:=])/i.test(text)
      || privateTexts.some(value => {
        const target = value.trim();
        return target.length >= 24 && (text.includes(target.slice(0, 48)) || text.includes(target.slice(-48)));
      });
    if (text && !hidden) {
      const clean = sanitize(text, secrets).value;
      if (typeof clean === 'string' && !/^\[raw .* omitted\]$/.test(clean)) message = clip(clean.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ''), 4096);
    }
  }
  return code || type || message || param || request_id ? {
    ...(code ? { code } : {}), ...(type ? { type } : {}), ...(message ? { message } : {}),
    ...(param ? { param } : {}), ...(request_id ? { request_id } : {}),
  } : undefined;
}

function boundedJSON(envelope: Record<string, unknown>, limit: number): string {
  const json = JSON.stringify(envelope);
  if (Buffer.byteLength(json) <= limit) return json;
  // Preserve structured evidence even when choices/content consume the size budget.
  // Only sanitized values enter this compactor and its optional text preview.
  const priority = /^(?:usage|error|model|id|status|statusCode|finish_reason|request|response|raw|metadata|context)$/;
  const compact = (value: unknown, depth: number, stringBytes: number): unknown => {
    if (typeof value === 'string') return clip(value, stringBytes);
    if (!value || typeof value !== 'object') return value;
    if (depth > 6) return TRUNCATED;
    if (Array.isArray(value)) return value.slice(0, 4).map(item => compact(item, depth + 1, stringBytes));
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = Object.create(null);
    const keys = Object.keys(source).sort((a, b) => Number(priority.test(b)) - Number(priority.test(a)));
    for (const key of keys.slice(0, 32)) {
      if (key === 'choices' && Array.isArray(source[key])) {
        result.choices = source[key].slice(0, 4).map(choice => {
          if (!choice || typeof choice !== 'object') return TRUNCATED;
          const item = choice as Record<string, unknown>;
          return { index: item.index, finish_reason: compact(item.finish_reason, depth + 1, stringBytes) };
        });
      } else result[key] = compact(source[key], depth + 1, stringBytes);
    }
    return result;
  };
  let reduced: Record<string, unknown> = {};
  for (const stringBytes of [256, 128, 64, 32]) {
    reduced = { id: envelope.id, createdAt: envelope.createdAt, truncated: true,
      record: compact(envelope.record, 0, stringBytes) };
    const result = JSON.stringify(reduced);
    if (Buffer.byteLength(result) <= limit) {
      const withPreview = { ...reduced, preview: clip(JSON.stringify(envelope.record), Math.floor(limit / 8)) };
      const previewJSON = JSON.stringify(withPreview);
      return Buffer.byteLength(previewJSON) <= limit ? previewJSON : result;
    }
  }
  // Pathological metadata still obeys the hard byte limit without exposing raw data.
  return JSON.stringify({ id: envelope.id, createdAt: envelope.createdAt, truncated: true,
    record: { preview: clip(JSON.stringify(reduced.record), Math.floor(limit / 8)) } });
}

/** Delete only regular, single-link UUID-v4 JSON files inside our verified directory. */
function cleanup(dir: string, keepDays: number, incoming: number): boolean {
  if (!privateDirectory(dir)) return false;
  const entries: { path: string; size: number; time: number }[] = [];
  const directory = opendirSync(dir);
  try {
    let scanned = 0;
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (++scanned > 4096) return false; // Refuse writes rather than scan an unbounded directory.
      if (!OWN_FILE.test(entry.name)) continue;
      const path = resolve(dir, entry.name);
      if (dirname(path) !== dir || path !== join(dir, entry.name)) return false;
      const stat = lstatSync(path);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) entries.push({ path, size: stat.size, time: stat.mtimeMs });
    }
  } finally { directory.closeSync(); }
  entries.sort((a, b) => a.time - b.time);
  let total = entries.reduce((sum, item) => sum + item.size, 0);
  let count = entries.length;
  const cutoff = Date.now() - keepDays * 86400_000;
  for (const entry of entries) {
    if (entry.time >= cutoff && total + incoming <= STORE_BYTES && count + (incoming > 0 ? 1 : 0) <= MAX_FILES) continue;
    // Reconfirm the resolved target and directory immediately before every unlink.
    if (dirname(resolve(entry.path)) !== dir || !OWN_FILE.test(entry.path.slice(dir.length + 1)) || !privateDirectory(dir)) return false;
    const stat = lstatSync(entry.path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
    unlinkSync(entry.path);
    total -= entry.size;
    count--;
  }
  return total + incoming <= STORE_BYTES && count + (incoming > 0 ? 1 : 0) <= MAX_FILES;
}

/** Synchronous, bounded best effort. Does not import logger, config, database, or network. */
export function recordLLMDiagnostic(record: unknown, secrets: string[]): { id: string; archive?: string; details: string } {
  let id: string;
  try { id = randomUUID(); } catch { return { id: 'unavailable', details: '{"record":"[diagnostic unavailable]"}' }; }
  let envelope: Record<string, unknown>;
  try {
    const sanitized = sanitize(record, secrets);
    envelope = { id, createdAt: new Date().toISOString(), record: sanitized.value, ...(sanitized.truncated ? { truncated: true } : {}) };
  } catch { envelope = { id, record: '[diagnostic sanitization failed]' }; }
  const details = boundedJSON(envelope, DETAILS_BYTES);
  let archive: string | undefined;
  try {
    const config = configuration;
    if (config) {
      const data = boundedJSON(envelope, RECORD_BYTES);
      const bytes = Buffer.byteLength(data);
      if (cleanup(config.dir, config.keepDays, bytes)) {
        const disk = statfsSync(config.dir);
        if (disk.bavail * disk.bsize >= MIN_FREE_BYTES && privateDirectory(config.dir)) {
          const path = resolve(config.dir, `${id}.json`);
          if (dirname(path) === config.dir) {
            const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try { fchmodSync(fd, 0o600); writeFileSync(fd, data, 'utf8'); fsyncSync(fd); archive = path; }
            finally { closeSync(fd); }
          }
        }
      }
    }
  } catch { /* Disk-full, permissions, symlinks and malformed input cannot escape. */ }
  return { id, ...(archive ? { archive } : {}), details };
}
