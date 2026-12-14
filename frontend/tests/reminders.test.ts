import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { emptyReminder, reminderBeijingInput, reminderDraft, reminderEditable, reminderPayload, reminderSchedule, reminderTimestamp, reminderValidation, Reminders } from '../src/pages/Reminders';
import type { ReminderTask } from '../src/lib/types';

const task: ReminderTask = { id: 'MOCK-task', sessionKey: 'group:MOCK', sessionName: 'MOCK会话', type: 'group', targetId: 'MOCK', content: '<script>MOCK</script>', kind: 'once', runAt: '2099-01-01T08:00:00', weekdays: [], status: 'active', nextRunAt: null, lastRunAt: null, lastResult: '', creatorKind: 'panel', creatorQq: null, createdAt: 0, updatedAt: 0, revision: 7 };
const keys = ['group:MOCK'];
describe('reminder wall-clock contract and safe lifecycle', () => {
  it('requires an explicit real session and nonblank content', () => {
    expect(emptyReminder().sessionKey).toBe('');
    expect(reminderValidation(emptyReminder(), keys)).toContain('已有');
    expect(reminderValidation({ ...reminderDraft(task), sessionKey: 'invented' }, keys)).toContain('真实');
    expect(reminderValidation({ ...reminderDraft(task), content: ' \n ' }, keys)).toContain('正文');
    expect(reminderValidation(reminderDraft(task), keys)).toBe('');
    expect(reminderValidation({ ...reminderDraft(task), content: '😀'.repeat(2000) }, keys)).toBe('');
    expect(reminderValidation({ ...reminderDraft(task), content: '😀'.repeat(2001) }, keys)).toContain('2000');
    expect(reminderValidation({ ...reminderDraft(task), content: '中'.repeat(2001) }, keys)).toContain('2000');
  });
  it('validates Shanghai dates without browser-local conversion, impossible dates, past times and time formats', () => {
    const draft = reminderDraft(task);
    expect(reminderValidation({ ...draft, runAt: '2026-11-11T08:00' }, keys, Date.parse('2026-11-11T00:00:01Z'))).toContain('未来');
    expect(reminderValidation({ ...draft, runAt: '2026-11-11T08:00:02' }, keys, Date.parse('2026-11-11T00:00:01Z'))).toBe('');
    for (const runAt of ['2099-02-30T12:00', '2099-13-01T12:00', '2099-01-01T24:00', '2099-01-01T12:00Z', 'bad']) expect(reminderValidation({ ...draft, runAt }, keys)).not.toBe('');
    expect(reminderValidation({ ...draft, kind: 'daily', time: '23:59:59' }, keys)).toBe('');
    for (const time of ['24:00', '9:00', '12:60', '12:00:99']) expect(reminderValidation({ ...draft, kind: 'daily', time }, keys)).toContain('HH:mm');
    expect(reminderTimestamp(Date.parse('2026-11-11T00:00:00Z'))).toBe('2026/11/11 08:00:00');
    expect(reminderTimestamp(null)).toBe('—');
  });
  it('sends only kind-specific fields, preserves literal content and uses ISO weekdays', () => {
    const draft = { ...reminderDraft(task), time: '08:09:10', weekdays: [7, 1] };
    expect(reminderPayload(draft)).toEqual({ sessionKey: task.sessionKey, mode: 'text', content: task.content, kind: 'once', runAt: task.runAt });
    expect(reminderPayload({ ...draft, kind: 'daily' })).toEqual({ sessionKey: task.sessionKey, mode: 'text', content: task.content, kind: 'daily', time: '08:09:10' });
    expect(reminderPayload({ ...draft, kind: 'weekly' })).toEqual({ sessionKey: task.sessionKey, mode: 'text', content: task.content, kind: 'weekly', time: '08:09:10', weekdays: [1, 7] });
    expect(reminderValidation({ ...draft, kind: 'weekly' }, keys)).toBe('');
    for (const weekdays of [[], [0], [8], [1, 1], [1.5]]) expect(reminderValidation({ ...draft, kind: 'weekly', weekdays }, keys)).toContain('每周');
    expect(reminderSchedule({ ...task, kind: 'weekly', time: '08:00', weekdays: [1, 7] })).toBe('每周 周一、周日 08:00');
    const copy = reminderDraft(task); copy.weekdays.push(2); expect(task.weekdays).toEqual([]);
  });
  it('supports generic AI instructions and exact fixed-second intervals without inheriting runtime state', () => {
    const source = { ...task, mode: 'ai' as const, kind: 'interval' as const, intervalSeconds: 90, runCount: 7, maxRuns: 10, anchorAt: 1234, ownerQq: 'MOCK', endAt: Date.parse('2099-01-03T01:02:03Z') };
    const draft = reminderDraft(source);
    expect(draft.mode).toBe('ai'); expect(draft.endAt).toBe('2099-01-03T09:02:03');
    expect(reminderValidation(draft, keys)).toBe('');
    expect(reminderPayload(draft)).toEqual({ sessionKey: task.sessionKey, mode: 'ai', content: task.content, kind: 'interval', intervalSeconds: 90, maxRuns: 10, endAt: '2099-01-03T09:02:03' });
    for (const field of ['runCount', 'anchorAt', 'ownerQq', 'revision', 'runAt', 'time', 'weekdays']) expect(reminderPayload(draft)).not.toHaveProperty(field);
    expect(reminderSchedule(source)).toBe('每隔 90 秒');
    expect(reminderSchedule({ ...source, intervalSeconds: 120 })).toBe('每隔 2 分钟');
    expect(reminderSchedule({ ...source, intervalSeconds: 7200 })).toBe('每隔 2 小时');
    for (const intervalSeconds of [undefined, 59, 60.5, 366 * 86400 + 1, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(reminderValidation({ ...draft, intervalSeconds }, keys)).toContain('固定间隔');
    for (const intervalSeconds of [60, 366 * 86400]) expect(reminderValidation({ ...draft, intervalSeconds }, keys)).toBe('');
    expect(reminderValidation({ ...draft, content: '' }, keys)).toContain('任务指令');
    expect(reminderDraft(task).mode).toBe('text');
  });
  it('validates independent run caps plus exactly one Beijing end or duration with exact boundaries', () => {
    const draft = { ...reminderDraft(task), kind: 'daily' as const, time: '08:00' };
    for (const maxRuns of [0, -1, 1.5, 1_000_001, NaN, Infinity]) expect(reminderValidation({ ...draft, maxRuns }, keys)).toContain('执行次数');
    for (const durationDays of [0, -1, 1.5, 3661, NaN, Infinity]) expect(reminderValidation({ ...draft, durationDays }, keys)).toContain('持续天数');
    for (const durationDays of [1, 3660]) expect(reminderValidation({ ...draft, maxRuns: 1_000_000, durationDays }, keys)).toBe('');
    expect(reminderValidation({ ...draft, endAt: '2099-01-01T08:00', durationDays: 1 }, keys)).toContain('二选一');
    for (const endAt of ['2099-02-30T08:00', '2099-01-01T08:00Z', '2026-11-11T08:00:00']) expect(reminderValidation({ ...draft, endAt }, keys, Date.parse('2026-11-11T00:00:00Z'))).toContain('截止');
    expect(reminderValidation({ ...draft, endAt: '2026-11-11T08:00:01', maxRuns: 2 }, keys, Date.parse('2026-11-11T00:00:00Z'))).toBe('');
    expect(reminderPayload({ ...draft, durationDays: 2, maxRuns: 3 })).toMatchObject({ durationDays: 2, maxRuns: 3 });
    expect(reminderPayload(draft)).not.toHaveProperty('endAt'); expect(reminderPayload(draft)).not.toHaveProperty('maxRuns');
    expect(reminderBeijingInput(Date.parse('2026-11-11T00:00:00Z'))).toBe('2026-11-11T08:00:00');
    expect(reminderBeijingInput(null)).toBe('');
  });
  it('terminal tasks are not editable/resumable and initial render is honest about unloaded data', () => {
    for (const status of ['completed', 'cancelled', 'missed', 'failed', 'uncertain'] as const) expect(reminderEditable({ ...task, status })).toBe(false);
    expect(reminderEditable(task)).toBe(true); expect(reminderEditable({ ...task, status: 'paused' })).toBe(true);
    const html = renderToStaticMarkup(createElement(Reminders, { notify: vi.fn() }));
    expect(html).toContain('尚未取得任务列表'); expect(html).not.toContain('共 0 条任务');
    expect(html).toContain('不由模型判断'); expect(html).toContain('不会自动重发'); expect(html).toContain('全局或会话停用'); expect(html).toContain('Asia/Shanghai');
    expect(html).not.toContain('立即执行</button>'); expect(html).not.toContain('删除任务</button>');
  });
});
