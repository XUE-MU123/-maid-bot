import { LearningDirectory, LearningPages, LearningSources, learningObjectName } from '../components/LearningDirectory';
import type { LearningObject } from '../lib/types';
import { useRef, useState } from 'react';
import {
  Badge,
  BaseButton,
  Card,
  ConfirmButton,
  EmptyState,
  ErrorNotice,
  Field,
  Icon,
  Input,
  Select,
  StatCard,
  Modal,
  Textarea,
} from '../components/ui';
import { usePolling } from '../hooks/usePolling';
import { api, errorMessage } from '../lib/api';
import type { GroupSlangData, GroupSlangItem, Notify, SessionsData } from '../lib/types';

interface SlangDraft {
  id?: number;
  sessionKey: string;
  term: string;
  meaning: string;
  usage: string;
  status: 'active' | 'disabled';
}

function formatTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(ms);
}

export function GroupSlangSection({ notify, active = true }: { notify: Notify; active?: boolean }) {
  const [groupFilter, setGroupFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disabled'>('all');
  const [query, setQuery] = useState('');

  const [selected, setSelected] = useState<LearningObject>();
  const [detailPage, setDetailPage] = useState(1);
  const [page, setPage] = useState(1);
  const filters = `status=${encodeURIComponent(statusFilter)}&query=${encodeURIComponent(query.trim())}`;
  const list = usePolling<GroupSlangData>(`/api/slang?${filters}&sessionKey=${encodeURIComponent(groupFilter)}&grouped=1&page=${page}`, 10_000, active);
  const detailPath = `/api/slang?${filters}&sessionKey=${encodeURIComponent(selected?.key ?? '')}&page=${detailPage}`;
  const detail = usePolling<GroupSlangData>(detailPath, 0, active && !!selected);
  const detailData = detail.dataPath === detailPath ? detail.data : undefined;
  const sessions = usePolling<SessionsData>('/api/sessions', 30_000, active);
  const groupSessions = (sessions.data?.sessions ?? []).filter((s) => s.type === 'group');

  const [draft, setDraft] = useState<SlangDraft>();
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const writeLock = useRef(false);

  function openNew() {
    if (writeLock.current) return;
    setSaveError('');
    setDraft({
      sessionKey: groupFilter !== 'all' ? groupFilter : (groupSessions[0]?.key ?? ''),
      term: '',
      meaning: '',
      usage: '',
      status: 'active',
    });
  }

  function openEdit(item: GroupSlangItem) {
    if (writeLock.current) return;
    setSaveError('');
    setDraft({
      id: item.id,
      sessionKey: item.sessionKey,
      term: item.term,
      meaning: item.meaning,
      usage: item.usage,
      status: item.status,
    });
  }

  async function save() {
    if (!draft || writeLock.current) return;
    if (!draft.sessionKey || !draft.sessionKey.startsWith('g:')) {
      setSaveError('请先选择一个具体群聊（群黑话严格按群隔离）。');
      return;
    }
    if (!draft.term.trim()) {
      setSaveError('请填写黑话词条。');
      return;
    }
    if (draft.meaning.trim().length < 2) {
      setSaveError('请填写黑话在本群的意思（至少 2 个字）。');
      return;
    }
    writeLock.current = true;
    setBusy(true);
    setSaveError('');
    try {
      const isEdit = draft.id !== undefined;
      await api<{ ok: true; item: GroupSlangItem }>(
        isEdit ? `/api/slang/${draft.id}` : '/api/slang',
        {
          method: isEdit ? 'PUT' : 'POST',
          body: {
            sessionKey: draft.sessionKey,
            term: draft.term.trim(),
            meaning: draft.meaning.trim(),
            usage: draft.usage.trim(),
            status: draft.status,
          },
        },
      );
      setDraft(undefined);
      list.refresh();
      detail.refresh();
      notify(isEdit ? '群黑话已更新' : '新群黑话已加入常驻词典');
    } catch (err) {
      setSaveError(`保存失败：${errorMessage(err)}`);
    } finally {
      writeLock.current = false;
      setBusy(false);
    }
  }

  async function toggleStatus(item: GroupSlangItem) {
    if (writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    try {
      await api<{ ok: true; item: GroupSlangItem }>(`/api/slang/${item.id}/toggle`, {
        method: 'POST',
        body: {},
      });
      list.refresh();
      detail.refresh();
      notify(item.status === 'active' ? '已停用该条黑话（不再写入提示词）' : '已启用该条黑话（常驻写入本群提示词）');
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      writeLock.current = false;
      setBusy(false);
    }
  }

  async function remove(item: GroupSlangItem) {
    if (writeLock.current) return;
    writeLock.current = true;
    try {
      await api<{ ok: true }>(`/api/slang/${item.id}`, { method: 'DELETE' });
      if (draft?.id === item.id) setDraft(undefined);
      list.refresh();
      detail.refresh();
      notify(`已删除群黑话「${item.term}」`);
    } catch (err) {
      notify(errorMessage(err), 'error');
      throw err;
    } finally {
      writeLock.current = false;
    }
  }

  const stats = list.data?.stats ?? { total: 0, activeCount: 0, disabledCount: 0, groupCount: 0 };


  return (
    <div className="page-stack">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <StatCard label="群黑话总数" value={stats.total} hint="各群累计学到的黑话与内部梗" icon="database" tone="primary" />
        <StatCard label="常驻生效中" value={stats.activeCount} hint="直接常驻在对应群的提示词内" icon="sparkles" tone="success" />
        <StatCard label="已停用词条" value={stats.disabledCount} hint="停用后不再主动使用" icon="shield" tone="warning" />
        <StatCard label="已覆盖群聊" value={stats.groupCount} hint="严格按群隔离，绝不跨群串梗" icon="users" tone="blue" />
      </div>

      {draft && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Card
            title={draft.id ? `编辑群黑话「${draft.term}」` : '手动教机器人一条群黑话'}
            description="启用中的词条会直接常驻在该群的系统提示词里，机器人在该群聊天时会主动自然地用起来。"
            action={
              <div className="flex gap-2">
                <BaseButton disabled={busy} onClick={() => setDraft(undefined)}>取消</BaseButton>
                <BaseButton type="submit" variant="primary" busy={busy}>
                  <Icon name="save" size={15} />
                  保存词条
                </BaseButton>
              </div>
            }
          >
            {saveError && <ErrorNotice message={saveError} />}
            <div className="form-grid">
              <Field label="所属群聊" hint="在哪个群就只写哪个群的黑话">
                <Select
                  disabled={draft.id !== undefined}
                  value={draft.sessionKey}
                  onChange={(e) => setDraft({ ...draft, sessionKey: e.target.value })}
                >
                  <option value="">请选择群聊…</option>
                  {groupSessions.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.name || s.targetId} ({s.key})
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="黑话词条 / 内部梗" hint="例如：开摆、牢大、吃席">
                <Input
                  maxLength={40}
                  placeholder="填写群里常用的黑话或外号"
                  value={draft.term}
                  onChange={(e) => setDraft({ ...draft, term: e.target.value })}
                />
              </Field>

              <Field label="在本群的意思" hint="用大白话写清楚这个词在本群指什么" wide>
                <Textarea
                  rows={2}
                  maxLength={160}
                  placeholder="例如：指群主一到周五就准时摸鱼打游戏"
                  value={draft.meaning}
                  onChange={(e) => setDraft({ ...draft, meaning: e.target.value })}
                />
              </Field>

              <Field label="怎么主动用（可选）" hint="告诉机器人什么语境下顺嘴用这个词" wide>
                <Input
                  maxLength={120}
                  placeholder="例如：有人喊加班或不想干活时顺嘴调侃一句"
                  value={draft.usage}
                  onChange={(e) => setDraft({ ...draft, usage: e.target.value })}
                />
              </Field>
            </div>
          </Card>
        </form>
      )}

      <Card
        title="本群黑话词典（常驻提示词）"
        description="每个群新增 300 条消息会在后台自动旁听学习新黑话，也会按群直接常驻写入提示词让机器人主动玩梗。"
        action={
          <div className="flex gap-2">
            <BaseButton size="small" onClick={() => list.refresh()}>
              <Icon name="refresh" size={14} />
              刷新
            </BaseButton>
            <BaseButton size="small" variant="primary" disabled={!!draft} onClick={openNew}>
              + 手动加黑话
            </BaseButton>
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <Select
            aria-label="按群聊筛选"
            value={groupFilter}
            onChange={(e) => { setGroupFilter(e.target.value); setPage(1); }}
          >
            <option value="all">全部群聊</option>
            {groupSessions.map((s) => (
              <option key={s.key} value={s.key}>
                {s.name || s.targetId}
              </option>
            ))}
          </Select>

          <Select
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value as 'all' | 'active' | 'disabled'); setPage(1); }}
          >
            <option value="all">全部状态</option>
            <option value="active">常驻生效中</option>
            <option value="disabled">已停用</option>
          </Select>

          <Input
            placeholder="搜黑话词条或释义…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPage(1); }}
            style={{ maxWidth: '220px' }}
          />
        </div>

        {list.error && <ErrorNotice message={`读取群黑话失败：${list.error}`} onRetry={list.refresh} />}

        {list.data?.groups?.length ? (
          <LearningDirectory items={list.data.groups} onOpen={item => { setSelected(item); setDetailPage(1); }}/>
        ) : !list.error && <EmptyState>{list.loading ? '正在读取…' : '暂无符合条件的记录'}</EmptyState>}
        <LearningPages page={page} total={list.data?.total ?? 0} onPage={setPage}/>
        <Modal open={active && !!selected && !draft} title={selected ? learningObjectName(selected) : ''} onClose={() => setSelected(undefined)} wide>
          {detail.error && <ErrorNotice message={detail.error} onRetry={detail.refresh}/>}
          {!detail.error && !detailData?.items.length && <EmptyState>{detail.loading ? '正在读取…' : '暂无记录'}</EmptyState>}
          <div className="grid gap-3">{detailData?.items.map(item => <article key={item.id} className="ui-card">
            <div className="flex flex-wrap items-center gap-2"><strong className="wrap-anywhere">{item.term}</strong><Badge tone={item.status === 'active' ? 'success' : 'neutral'}>{item.status === 'active' ? '已启用' : '已停用'}</Badge><span className="muted text-xs">{formatTime(item.updatedAt)}</span></div>
            <p className="mt-2 whitespace-pre-wrap wrap-anywhere">{item.meaning}</p>
            {item.usage && <p className="muted mt-1 text-xs wrap-anywhere">用法 {item.usage}</p>}
            <LearningSources sources={item.sources} manual={item.source === 'panel'}/>
            <div className="mt-3 flex flex-wrap gap-2">
              <BaseButton size="small" disabled={busy} onClick={() => void toggleStatus(item)}>{item.status === 'active' ? '停用' : '启用'}</BaseButton>
              <BaseButton size="small" disabled={busy} onClick={() => openEdit(item)}>编辑</BaseButton>
              <ConfirmButton title="删除黑话" message={`确定删除「${item.term}」？`} onConfirm={() => remove(item)}>删除</ConfirmButton>
            </div>
          </article>)}</div>
          <LearningPages page={detailPage} total={detailData?.total ?? 0} onPage={setDetailPage}/>
        </Modal>
      </Card>
    </div>
  );
}
