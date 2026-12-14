import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { IgnoreItem } from '../src/lib/types';
import { Ignores } from '../src/pages/Ignores';

const fixture = vi.hoisted(() => ({ ignores: [] as IgnoreItem[] }));
vi.mock('../src/hooks/usePolling', () => ({ usePolling: (path: string) => ({ data: path === '/api/ignores' ? fixture : { sessions: [], counts: {} }, loading: false, error: '', refresh: vi.fn(), setData: vi.fn() }) }));
const legacy: IgnoreItem = { qq: '990002', nickname: 'MOCK 旧成员', avatar: '', sessionKey: 'g:990001', sessionName: 'MOCK 群', remainText: '10分钟', untilText: 'MOCK', times: 0 };
const render = () => renderToStaticMarkup(createElement(Ignores, { notify: vi.fn() }));

describe('ignore list reason/source rendering', () => {
  it('keeps old missing reasons and actors explicit, never inventing either', () => {
    fixture.ignores = [legacy]; const html = render();
    expect(html).toContain('旧记录未保存理由'); expect(html).toContain('旧记录未保存来源');
    expect(html).not.toContain('AI自主添加'); expect(html).not.toContain('控制台添加');
  });
  it('preserves panel zero AI count and renders bot/panel sources', () => {
    fixture.ignores = [{ ...legacy, actorKind: 'panel', reason: 'MOCK 面板理由' }, { ...legacy, qq: '990003', actorKind: 'bot', times: 4, reason: 'MOCK AI理由' }]; const html = render();
    expect(html).toContain('控制台添加'); expect(html).toContain('AI自主添加');
    expect(html).toMatch(/AI累计不理(?:<!-- -->)?0(?:<!-- -->)?次/); expect(html).toMatch(/AI累计不理(?:<!-- -->)?4(?:<!-- -->)?次/);
  });
  it('escapes long HTML-looking reasons while retaining complete text', () => {
    const reason = '<img src=x onerror="alert(1)">' + 'LONG'.repeat(200);
    fixture.ignores = [{ ...legacy, reason }]; const html = render();
    expect(html).toContain('&lt;img'); expect(html).toContain('LONG'.repeat(200)); expect(html).not.toContain('<img');
  });
  it('shows shared scope warning without naming it as a single group', () => {
    fixture.ignores = [{ ...legacy, sessionKey: 'shared', sessionName: '共享作用域（不是单一群）', scopeWarning: 'MOCK 影响同一共享记忆组', scopeSessionKeys: [] }]; const html = render();
    expect(html).toContain('共享作用域（不是单一群）'); expect(html).toContain('MOCK 影响同一共享记忆组');
  });
});
