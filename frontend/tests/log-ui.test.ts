import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LogEntry } from '../src/components/LogEntry';
import { LOG_LEVELS, LOG_LEVEL_LABELS, parseLogLine } from '../src/lib/logs';

describe('shared recent and full log presentation', () => {
  it('uses a stable accessible button controlling a hidden body, reserving native details for raw only', () => {
    const html = renderToStaticMarkup(createElement(LogEntry, { row: parseLogLine('2026-11-07 19:00:00 [INFO] [test] MOCK body', '1') }));
    const button = html.match(/<button type="button" class="log-details-toggle" aria-expanded="false" aria-controls="([^"]+)"/);
    expect(button).not.toBeNull();
    expect(html).toContain(`<div class="log-details" id="${button![1]}" hidden="">`);
    expect(html).not.toContain('<details class="log-details"');
    expect(html).toContain('<details class="log-raw"><summary>原始日志 · 1 条</summary>');
  });
  it.each(LOG_LEVELS)('renders %s with Chinese text and semantic severity class', level => {
    const row = parseLogLine(`2026-11-07 19:00:00 [${level}] [test] synthetic message`, level);
    const html = renderToStaticMarkup(createElement(LogEntry, { row }));
    expect(html).toContain(`log-severity-${level}`);
    expect(html).toContain(`>${LOG_LEVEL_LABELS[level]}</span>`);
    expect(html).not.toContain(`>${level}</span>`);
  });
  it('escapes message markup and preserves module and time without translating backend raw content', () => {
    const row = parseLogLine('2026-11-07 19:00:00 [ERROR] [test] <img src=x onerror=alert(1)>', '1');
    const html = renderToStaticMarkup(createElement(LogEntry, { row }));
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('<img');
    expect(html).toContain('[test]');
    expect(html).toContain('19:00:00');
  });
  it('styles six distinct semantic palettes in both themes without the old reply override', () => {
    const css = readFileSync(new URL('../src/styles/theme.css', import.meta.url), 'utf8');
    for (const level of LOG_LEVELS) expect(css).toContain(`.log-severity-${level}`);
    for (const name of ['trace', 'debug', 'info', 'success', 'warn', 'error']) {
      expect(css.match(new RegExp(`--log-${name}:`, 'g'))).toHaveLength(2);
    }
    expect(css).not.toContain('.log-reply {');
    expect(css).toContain('box-shadow: inset 3px 0 var(--log-ink');
  });
  it('keeps debug neutral and transparent without a colored stripe in either theme', () => {
    const css = readFileSync(new URL('../src/styles/theme.css', import.meta.url), 'utf8');
    expect(css).toContain('--log-debug: #626262; --log-debug-bg: transparent; --log-debug-badge: transparent;');
    expect(css).toContain('--log-debug: #bababa; --log-debug-bg: transparent; --log-debug-badge: transparent;');
    expect(css).toContain('.log-row.log-severity-DEBUG { background: transparent; box-shadow: none; }');
    expect(css).toContain('border-color: transparent; color: var(--log-debug)');
  });
  it('uses vivid distinct cyan, blue, green, orange and red accents with readable badges', () => {
    const css = readFileSync(new URL('../src/styles/theme.css', import.meta.url), 'utf8');
    const pairs = [...css.matchAll(/--log-(trace|info|success|warn|error): (#[a-f0-9]{6}); --log-\1-bg: (#[a-f0-9]{6}); --log-\1-badge: (#[a-f0-9]{6});/g)];
    expect(pairs).toHaveLength(10);
    const luminance = (hex: string) => {
      const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
    };
    for (const pair of pairs) {
      const a = luminance(pair[2]), b = luminance(pair[4]);
      expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
    expect(new Set(pairs.slice(0, 5).map(pair => pair[2])).size).toBe(5);
    expect(new Set(pairs.slice(5).map(pair => pair[2])).size).toBe(5);
  });
  it('defines global two-axis rounded scrollbars, no arrow buttons and Firefox thin fallback', () => {
    const css = readFileSync(new URL('../src/styles/theme.css', import.meta.url), 'utf8');
    expect(css).toContain('html::-webkit-scrollbar, *::-webkit-scrollbar');
    expect(css).toMatch(/width: 9px;\s*height: 9px;/);
    expect(css).toContain('html::-webkit-scrollbar-thumb, *::-webkit-scrollbar-thumb');
    expect(css).toMatch(/::-webkit-scrollbar-button[^{}]*\{\s*display: none;/);
    expect(css).toContain('scrollbar-width: thin');
    expect(css).not.toContain('scrollbar-width: none');
    expect(css).toContain('@supports not selector(::-webkit-scrollbar)');
  });
});
