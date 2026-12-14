// Exact delivery source only. No gallery search, network, image recognition, or private reasoning extraction.
import { createHash } from 'node:crypto';
import type { DB } from '../core/db.ts';
import {
  MAX_GENERATED_CODE_BYTES, saveGeneratedImageCode, verifiedGeneratedDelivery,
  type GeneratedImageCode, type ImageOrigin,
} from './image-provenance.ts';
import { renderDraw } from './render/draw.ts';
import { renderSvg } from './render/svg.ts';

const hash = (code: string | Buffer): string => createHash('sha256').update(code).digest('hex');

/** Match draw.ts token boundaries exactly, so colors/text never count as SVG path commands. */
function drawTokens(line: string): Array<{text:string;quoted:boolean}> {
  const tokens: Array<{text:string;quoted:boolean}> = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    const ch = line[i]!;
    const quoted = ch === '"' || ch === '“' || ch === '”';
    let text = '';
    if (quoted) {
      const close = ch === '"' ? '"' : '”'; i++;
      while (i < line.length && line[i] !== close && line[i] !== '"') text += line[i++];
      i++;
    } else {
      while (i < line.length && !/\s/.test(line[i]!)) text += line[i++];
    }
    tokens.push({text,quoted});
  }
  return tokens;
}
function unsupportedDrawPath(line: string): boolean {
  const tokens = drawTokens(line);
  if (tokens[0]?.text.toUpperCase() !== 'D') return false;
  const rest = tokens.slice(1);
  const path = (rest.find(token => token.quoted) ?? rest[0])?.text ?? '';
  // buildSvgPath only faithfully implements M/L/H/V/C/Q/Z (including lowercase).
  // A incorrectly draws a full ellipse; S/T are silently skipped. They must not validate.
  return /[AaSsTt]/.test(path);
}

// Static preflight is mandatory: Promise timeouts cannot interrupt synchronous native rendering.
// These are intentionally conservative replay limits, not changes to the normal renderer.
function replayBudget(kind: 'draw' | 'svg', code: string): boolean {
  const lines = code.split('\n');
  if (lines.length > 2000 || /\b(?:Infinity|NaN)\b/.test(code)) return false;
  // Includes scientific and alternate JS numeric forms, including inside SVG path attributes.
  // Check every lexical numeric occurrence; never parseFloat('1e12') as the harmless number 1.
  const numeric = /[-+]?(?:0[xX][\da-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  let numbers = 0;
  for (const match of code.replace(/#[\da-fA-F]{3,8}\b/g, '').matchAll(numeric)) {
    if (++numbers > 20000 || !Number.isFinite(Number(match[0])) || Math.abs(Number(match[0])) > 16384) return false;
  }
  if (kind === 'draw') {
    let work = 0;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('//') || line.startsWith('#!') || line.startsWith('```')) continue;
      const tokens = drawTokens(line), cmd = tokens[0]?.text.toUpperCase() ?? '';
      const args = tokens.slice(1);
      work += 32;
      if (work > 20000 || tokens.some(token => token.text.length > 8192)) return false;
      if (['TAG','BUBBLE','PROGRESS'].includes(cmd)) {
        const height = Number(args[1]?.text.split(',')[1]);
        if (!Number.isFinite(height) || Math.abs(height) > 512) return false;
      }
      if (cmd === 'STAMP' && Math.abs(Number(args[1]?.text)) > 512) return false;
      if (['T','TB','TAG','PROGRESS','BUBBLE','STAMP'].includes(cmd)) {
        // Font arguments live after the first quoted text; reject enormous native glyph work.
        const textIndex = args.findIndex(token => token.quoted);
        if (textIndex >= 0 && args.slice(textIndex + 1).some(token => /^\d+(?:\.\d+)?$/.test(token.text) && Number(token.text) > 256)) return false;
      }
      if (line.startsWith('@')) {
        const size = /^@(\d+)[xX*×](\d+)(?:\s|$)/.exec(line);
        if (!size || Number(size[1]) < 1 || Number(size[2]) < 1 || Number(size[1]) > 4096 || Number(size[2]) > 4096
          || Math.max(Number(size[1]),Number(size[2])) * Math.max(1,200/Math.min(Number(size[1]),Number(size[2]))) > 4096) return false;
      }
      if (cmd === 'REGPOLY') {
        const sides = Number(args[2]?.text);
        if (!Number.isFinite(sides) || sides < 3 || sides > 360) return false;
        work += Math.ceil(sides);
      }
      if (cmd === 'STAR') {
        const pair = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(args[2]?.text ?? '');
        const scalar = Number(args[2]?.text);
        const points = pair ? Number(pair[2]) : scalar > 2 && scalar <= 20 ? Math.round(scalar) : 5;
        if (!Number.isFinite(points) || points < 3 || points > 360) return false;
        work += Math.ceil(points) * 2;
      }
      if (cmd === 'W') {
        const pair = (token: string | undefined): number[] | null => {
          const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(token ?? '');
          return m ? [Number(m[1]),Number(m[2])] : null;
        };
        const start = pair(args[0]?.text), end = pair(args[1]?.text);
        if (!start || !end) return false;
        const steps = Math.max(24,Math.round(Math.hypot(end[0]!-start[0]!,end[1]!-start[1]!)/6));
        if (steps > 4096) return false;
        work += steps;
      }
      if (cmd === 'D') {
        const path = (args.find(token => token.quoted) ?? args[0])?.text ?? '';
        const commands = path.match(/[a-z]/gi)?.length ?? 0;
        if (commands > 2048) return false;
        work += commands;
      }
      if (['RADAR','PIE','BAR','LINECHART'].includes(cmd)) {
        const items = args.find(token => token.quoted)?.text.split(/[,，]/).length ?? 0;
        if (items > 128) return false;
        work += items * 8;
      }
      if (work > 20000) return false;
    }
    return true;
  }
  // SVG's graph features can amplify tiny sources exponentially (use/gradient href chains,
  // filters, patterns, masks). Replay accepts a bounded flat primitive/text/gradient subset.
  const allowed = new Set(['svg','g','defs','linearGradient','radialGradient','stop','rect','circle','ellipse','line','polyline','polygon','path','text','tspan','title','desc']);
  const stack: string[] = [];
  let elements = 0, pathCommands = 0;
  const tags = /<\s*(\/?)\s*([\w:.-]+)([^<>]*)>/g;
  for (const match of code.matchAll(tags)) {
    const name = match[2]!;
    if (!allowed.has(name)) return false;
    if (match[1]) { if (stack.pop() !== name) return false; continue; }
    if (++elements > 1000 || /\b(?:[\w.-]+:)?href\s*=|\b(?:style|filter|mask|clip-path|transform|gradientTransform|patternTransform)\s*=/i.test(match[3]!)) return false;
    if (name === 'svg' && elements !== 1) return false;
    for (const fontSize of match[3]!.matchAll(/\bfont-size\s*=\s*(["'])(.*?)\1/g)) {
      const value = Number(fontSize[2]!.replace(/px$/, ''));
      if (!Number.isFinite(value) || value <= 0 || value > 256) return false;
    }
    if (name === 'svg' && !/\bviewBox\s*=/.test(match[3]!)) {
      const dimensions = [...match[3]!.matchAll(/\b(width|height)\s*=\s*(["'])(.*?)\2/g)];
      if (dimensions.length !== 2) return false;
      const values = dimensions.map(attr => Number(attr[3]!.replace(/px$/, '')));
      if (values.some(v => !Number.isFinite(v) || v <= 0) || Math.max(...values) / Math.min(...values) > 32) return false;
    }
    for (const attr of match[3]!.matchAll(/\b(width|height|viewBox)\s*=\s*(["'])(.*?)\2/g)) {
      if (attr[1] === 'viewBox') {
        const values = attr[3]!.trim().split(/[\s,]+/).map(Number);
        if (values.length !== 4 || values.some(v => !Number.isFinite(v)) || values[2]! <= 0 || values[3]! <= 0
          || values[2]! / values[3]! > 32 || values[3]! / values[2]! > 32) return false;
      } else {
        const value = Number(attr[3]!.replace(/px$/, ''));
        if (!Number.isFinite(value) || value < 0 || value > 4096) return false;
      }
    }
    if (name === 'path') {
      const d = /\bd\s*=\s*(["'])(.*?)\1/.exec(match[3]!);
      pathCommands += d?.[2]?.match(/[a-z]/gi)?.length ?? 0;
      if (pathCommands > 4096) return false;
    }
    if (!/\/\s*$/.test(match[3]!)) stack.push(name);
    if (stack.length > 32) return false;
  }
  return elements > 0 && stack.length === 0;
}

/** Strict local replay: assets are forbidden, not merely unavailable. Never writes cache files. */
export async function renderGeneratedCode(kind: 'draw' | 'svg', code: string): Promise<Buffer | null> {
  if (typeof code !== 'string' || !code.trim() || Buffer.byteLength(code, 'utf8') > MAX_GENERATED_CODE_BYTES) return null;
  try {
    if (!replayBudget(kind, code)) return null;
    if (kind === 'draw') {
      // Tokenized/quoted command spellings must not bypass the resource ban.
      if (code.split('\n').some(line => /^[\s"“”]*(?:I|AVATAR)(?:[\s"“”]|$)/i.test(line) || unsupportedDrawPath(line))) return null;
      const deny = async (): Promise<null> => { throw new Error('Resources forbidden'); };
      const rendered = await renderDraw(code, {image:deny, avatar:deny});
      return rendered.failed.length ? null : rendered.png;
    }
    if (kind !== 'svg') return null;
    // Fail closed on XML entities/DTD, embedding, stylesheet/import mechanisms and obfuscated
    // references. Only plain SVG attributes and local #fragment references may reach resvg.
    if (/<!|<\?|&|\\|<\s*\/?\s*(?:[\w.-]+:)?(?:image|feImage|foreignObject|script|style|iframe|object|embed)\b/i.test(code)
      || /\b(?:src|xml:base|on\w+)\s*=|@import|@font-face|(?:https?|file|ftp|qq|data):|\/\//i.test(code)) {
      // The standard SVG xmlns URL is metadata, not a fetched resource.
      const withoutNamespace = code.replace(/\s+xmlns(?::[\w.-]+)?\s*=\s*(["'])http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)\1/g, '');
      if (/<!|<\?|&|\\|<\s*\/?\s*(?:[\w.-]+:)?(?:image|feImage|foreignObject|script|style|iframe|object|embed)\b|\b(?:src|xml:base|on\w+)\s*=|@import|@font-face|(?:https?|file|ftp|qq|data):|\/\//i.test(withoutNamespace)) return null;
    }
    const href = /\b(?:[\w.-]+:)?href\s*=\s*(["'])([^"']*)\1/gi;
    for (const match of code.matchAll(href)) if (!/^#[A-Za-z_][\w.:-]*$/.test(match[2]!)) return null;
    // Disallow malformed/unquoted href attributes rather than relying on parser recovery.
    if ((code.match(/\bhref\s*=/gi)?.length ?? 0) !== [...code.matchAll(href)].length) return null;
    for (const match of code.matchAll(/url\s*\(([^)]*)\)/gi)) {
      if (!/^\s*(["']?)#[A-Za-z_][\w.:-]*\1\s*$/.test(match[1]!)) return null;
    }
    return renderSvg(code, {expandPathImage:false}).png;
  } catch { return null; }
}

interface ProtocolRow { assistant_id: number; messages_json: string }

/** Only the unique real user with the exact source message in this origin may authorize recovery. */
function exactProtocols(db: DB, origin: ImageOrigin, sourceMessageId: string): ProtocolRow[] | null {
  if (!/^[gp]:\d+$/.test(origin.sessionKey) || !/^-?[1-9]\d*$/.test(sourceMessageId)
    || !Number.isSafeInteger(Number(sourceMessageId))) return null;
  try {
    const columns = new Set((db.prepare('PRAGMA table_info(messages)').all() as Array<{name:string}>).map(c => c.name));
    const hasOrigin = columns.has('origin_session_key');
    const location = (alias: string): string => hasOrigin
      ? `(${alias}.origin_session_key=? OR (${alias}.origin_session_key IS NULL AND ${alias}.session_key=?))`
      : `${alias}.session_key=?`;
    const originArgs = hasOrigin ? [origin.sessionKey,origin.sessionKey] : [origin.sessionKey];
    const visible = columns.has('chat_visible') ? ' AND chat_visible=1' : '';
    const users = db.prepare(`SELECT id,session_key FROM messages u WHERE role='user' AND msg_id=?
      AND u.session_key IN (?,'shared') AND sender_id IS NOT NULL AND sender_id<>'' AND ${location('u')}${visible} LIMIT 2`)
      .all(sourceMessageId,origin.sessionKey,...originArgs) as Array<{id:number;session_key:string}>;
    if (users.length !== 1) return null;
    const user = users[0]!;
    const rows = db.prepare(`SELECT a.id AS assistant_id,p.messages_json FROM messages a
      JOIN assistant_protocols p ON p.assistant_id=a.id
      WHERE a.role='assistant' AND a.reply_to_id=? AND a.session_key=? AND ${location('a')}
      ${columns.has('chat_visible') ? 'AND a.chat_visible=1' : ''} ORDER BY a.id LIMIT 17`)
      .all(user.id,user.session_key,...originArgs) as unknown as ProtocolRow[];
    return rows.length && rows.length <= 16 ? rows : null;
  } catch { return null; }
}

/** Saved sources win; legacy sources require exact local PNG SHA-256 equality with delivery proof. */
export async function resolveGeneratedImageCode(db: DB, origin: ImageOrigin, selfIds: readonly string[]): Promise<GeneratedImageCode | null> {
  const delivery = verifiedGeneratedDelivery(db, origin, selfIds);
  if (!delivery) return null;
  if (delivery.sourceCode !== undefined && delivery.sourceCodeHash !== undefined) {
    return {kind:delivery.kind,sourceCode:delivery.sourceCode,sourceCodeHash:delivery.sourceCodeHash};
  }
  const protocols = exactProtocols(db, origin, delivery.sourceMessageId);
  if (!protocols) return null;
  const candidates = new Map<string, GeneratedImageCode>();
  let totalBytes = 0;
  for (const row of protocols) {
    totalBytes += Buffer.byteLength(row.messages_json, 'utf8');
    if (totalBytes > 2 * 1024 * 1024) return null;
    let messages: unknown;
    try { messages = JSON.parse(row.messages_json); } catch { return null; }
    if (!Array.isArray(messages) || messages.length > 128) return null;
    for (const message of messages) {
      if (!message || message.role !== 'assistant' || typeof message.content !== 'string') continue;
      // No stringify/traversal: reasoning_content, tool_calls, user/tool content are never read.
      const fence = /```(draw|svg)[\t ]*\r?\n([\s\S]*?)```/gi;
      for (const match of message.content.matchAll(fence)) {
        const kind = match[1]!.toLowerCase() as 'draw' | 'svg';
        const sourceCode = match[2]!;
        if (kind !== delivery.kind) continue;
        if (Buffer.byteLength(sourceCode, 'utf8') > MAX_GENERATED_CODE_BYTES) return null;
        candidates.set(kind + ':' + sourceCode, {kind,sourceCode,sourceCodeHash:hash(sourceCode)});
        if (candidates.size > 16) return null;
      }
    }
  }
  let accepted: GeneratedImageCode | null = null;
  for (const candidate of candidates.values()) {
    const png = await renderGeneratedCode(candidate.kind, candidate.sourceCode);
    if (!png || hash(png) !== delivery.contentHash) continue;
    // A second code producing identical delivered pixels is still ambiguous source evidence.
    if (accepted && accepted.sourceCode !== candidate.sourceCode) return null;
    accepted = candidate;
  }
  if (!accepted) return null;
  // Rendering yields: do not cache against proof or protocol rows changed/deleted meanwhile.
  const current = verifiedGeneratedDelivery(db, origin, selfIds);
  if (!current || current.contentHash !== delivery.contentHash || current.kind !== delivery.kind
    || current.sourceMessageId !== delivery.sourceMessageId
    || JSON.stringify(exactProtocols(db, origin, delivery.sourceMessageId)) !== JSON.stringify(protocols)) return null;
  saveGeneratedImageCode(db, origin, {...delivery,...accepted});
  const saved = verifiedGeneratedDelivery(db, origin, selfIds);
  return saved?.sourceCode === accepted.sourceCode && saved.sourceCodeHash === accepted.sourceCodeHash ? accepted : null;
}
