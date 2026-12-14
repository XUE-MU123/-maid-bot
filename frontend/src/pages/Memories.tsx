import '../styles/feature-dashboard.css';
import { LearningDirectory, LearningPages, LearningSources, learningObjectName } from '../components/LearningDirectory';
import type { LearningObject } from '../lib/types';
import { useEffect, useRef, useState } from 'react';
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
  Modal,
  Textarea,
  Toggle,
} from '../components/ui';
import { usePolling } from '../hooks/usePolling';
import { api, errorMessage } from '../lib/api';
import type {
  MemoriesData,
  MemoryCategory,
  MemoryPoint,
  MemoryScope,
  Notify,
  SessionsData,
} from '../lib/types';
import { GroupSlangSection } from './GroupSlangSection';

const PAGE_SIZE = 20;

const SCOPE_LABELS: Record<MemoryScope, string> = {
  profile: '人物专属卡',
  session: '群置顶备忘',
  episodic: '老黄历故事',
};

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: '人设身份',
  preference: '喜好习惯',
  promise: '重要约定',
  rule: '群规叮嘱',
  event: '发生趣事',
  fact: '日常备忘',
};

const CREATOR_LABELS: Record<MemoryPoint['creatorKind'], string> = {
  bot: '聊天顺手记',
  master: '老大叮嘱',
  panel: '后台手写',
  digest: '自动提炼',
};

interface MemoryDraft {
  id?: number;
  scope: MemoryScope;
  sessionKey: string;
  targetQq: string;
  targetName: string;
  category: MemoryCategory;
  content: string;
  keywords: string;
  importance: number;
  pinned: boolean;
}

const emptyDraft = (): MemoryDraft => ({
  scope: 'profile',
  sessionKey: 'shared',
  targetQq: '',
  targetName: '',
  category: 'preference',
  content: '',
  keywords: '',
  importance: 4,
  pinned: false,
});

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

function scopeTone(scope: MemoryScope): 'primary' | 'success' | 'warning' {
  if (scope === 'profile') return 'primary';
  if (scope === 'session') return 'success';
  return 'warning';
}

function ClearAllConversations({ notify, disabled }: {notify: Notify; disabled: boolean}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [accepted, setAccepted] = useState(false);
  const pending = useRef(false);
  function close() {
    if (pending.current) return;
    setOpen(false);
    setError('');
    setAccepted(false);
  }
  async function clear() {
    if (!accepted || disabled || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await api<{ removed: number }>('/api/memory/clear', {method: 'POST', body: {}});
      notify(`已清空所有会话的对话记录，共 ${response.removed.toLocaleString()} 条`);
      setOpen(false);
      setAccepted(false);
    } catch (cause) {
      setError('清空失败：' + errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <div className="conversation-danger">
    <div><h2>危险操作</h2><p>包括所有群聊、私聊和互通会话。保留长期记忆、群黑话和好感度。</p></div>
    <BaseButton variant="danger" disabled={disabled || busy} onClick={() => setOpen(true)}>清空所有会话的对话记录</BaseButton>
    <Modal open={open} title="清空所有会话的对话记录" description="此操作不可撤销。所有群聊、私聊和共享对话记录都会被删除，长期记忆、群黑话和好感度保留。" onClose={close}>
      <label className="confirm-conversations"><input type="checkbox" disabled={busy} checked={accepted} onChange={e => setAccepted(e.target.checked)}/>我确认要删除所有会话的对话记录</label>
      {error && <ErrorNotice message={error}/>}
      <div className="modal-actions"><BaseButton disabled={busy} onClick={close}>取消</BaseButton><BaseButton variant="danger" busy={busy} disabled={!accepted || disabled} onClick={() => void clear()}>确认清空记录</BaseButton></div>
    </Modal>
  </div>;
}

export function Memories({ notify, active = true }: { notify: Notify; active?: boolean }) {
  const [subTab, setSubTab] = useState<'memory' | 'slang'>('memory');
  const [scopeFilter, setScopeFilter] = useState<'all' | MemoryScope>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | MemoryCategory>('all');
  const [targetQqFilter, setTargetQqFilter] = useState('');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);

  const [selected, setSelected] = useState<LearningObject>();
  const [detailPage, setDetailPage] = useState(1);
  const filters = `/api/memories?scope=${encodeURIComponent(scopeFilter)}&category=${encodeURIComponent(categoryFilter)}&targetQq=${encodeURIComponent(targetQqFilter.trim())}&pinned=${pinnedOnly ? '1' : '0'}&query=${encodeURIComponent(query.trim())}`;
  const path = `${filters}&grouped=1&page=${page}&pageSize=${PAGE_SIZE}`;
  const list = usePolling<MemoriesData>(path, 10_000, active && subTab === 'memory');
  const detailPath = `${filters}&objectKey=${encodeURIComponent(selected?.key ?? '')}&page=${detailPage}&pageSize=${PAGE_SIZE}`;
  const detail = usePolling<MemoriesData>(detailPath, 0, active && subTab === 'memory' && !!selected);
  const detailData = detail.dataPath === detailPath ? detail.data : undefined;
  const sessions = usePolling<SessionsData>('/api/sessions', 30_000, active);

  const [draft, setDraft] = useState<MemoryDraft>();
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const writeLock = useRef(false);
  const editorRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (draft) editorRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [draft]);

  useEffect(() => {
    if (!list.data || list.loading || list.error) return;
    const pages = Math.max(1, Math.ceil(list.data.total / PAGE_SIZE));
    if (page > pages) setPage(pages);
  }, [list.data, list.loading, list.error, page]);

  function openNew(presetScope: MemoryScope = 'profile') {
    if (writeLock.current) return;
    setSaveError('');
    setDraft({
      ...emptyDraft(),
      scope: presetScope,
      category: presetScope === 'session' ? 'rule' : presetScope === 'episodic' ? 'event' : 'preference',
      pinned: presetScope === 'session',
    });
  }

  function openEdit(item: MemoryPoint) {
    if (writeLock.current) return;
    setSaveError('');
    setDraft({
      id: item.id,
      scope: item.scope,
      sessionKey: item.sessionKey || 'shared',
      targetQq: item.targetQq,
      targetName: item.targetName,
      category: item.category,
      content: item.content,
      keywords: item.keywords,
      importance: item.importance,
      pinned: item.pinned,
    });
  }

  async function save() {
    if (!draft || writeLock.current) return;
    const trimmedContent = draft.content.trim();
    if (trimmedContent.length < 2) {
      setSaveError('请填写要记住的具体内容（至少 2 个字，最多 240 字）。');
      return;
    }
    if (draft.targetQq.trim() && !/^\d{1,15}$/.test(draft.targetQq.trim())) {
      setSaveError('关联 QQ 号必须是纯数字（若为群公共备忘可留空）。');
      return;
    }
    writeLock.current = true;
    setBusy(true);
    setSaveError('');
    try {
      const isEdit = draft.id !== undefined;
      await api<{ ok: true; item: MemoryPoint }>(
        isEdit ? `/api/memories/${draft.id}` : '/api/memories',
        {
          method: isEdit ? 'PUT' : 'POST',
          body: {
            scope: draft.scope,
            sessionKey: draft.sessionKey || 'shared',
            targetQq: draft.targetQq.trim(),
            targetName: draft.targetName.trim(),
            category: draft.category,
            content: trimmedContent,
            keywords: draft.keywords.trim(),
            importance: draft.importance,
            pinned: draft.pinned,
          },
        },
      );
      setDraft(undefined);
      list.refresh();
      detail.refresh();
      notify(isEdit ? '记忆条目已更新' : '新记忆已记入小本本');
    } catch (err) {
      setSaveError(`保存失败：${errorMessage(err)}`);
    } finally {
      writeLock.current = false;
      setBusy(false);
    }
  }

  async function togglePin(item: MemoryPoint) {
    if (writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    try {
      await api<{ ok: true; item: MemoryPoint }>(`/api/memories/${item.id}/pin`, {
        method: 'POST',
        body: { pinned: !item.pinned },
      });
      list.refresh();
      detail.refresh();
      notify(!item.pinned ? '已设为常驻置顶记忆' : '已取消常驻置顶');
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      writeLock.current = false;
      setBusy(false);
    }
  }

  async function remove(item: MemoryPoint) {
    if (writeLock.current) return;
    writeLock.current = true;
    try {
      await api<{ ok: true }>(`/api/memories/${item.id}`, { method: 'DELETE' });
      if (draft?.id === item.id) setDraft(undefined);
      list.refresh();
      detail.refresh();
      notify(`已删除记忆 #${item.id}`);
    } catch (err) {
      notify(errorMessage(err), 'error');
      throw err;
    } finally {
      writeLock.current = false;
    }
  }

  const stats = list.data?.stats ?? {
    total: 0,
    profileCount: 0,
    sessionCount: 0,
    episodicCount: 0,
    pinnedCount: 0,
  };


  return (
    <div className="page-stack feature-page memories-page">
      <div className="section-tabs feature-tabs" role="tablist" aria-label="记忆与黑话切换" onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'memory' : event.key === 'End' ? 'slang' : subTab === 'memory' ? 'slang' : 'memory';
        setSubTab(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`#learning-tab-${next}`)?.focus();
      }}>
        <button type="button" role="tab" id="learning-tab-memory" aria-controls="learning-panel-memory" aria-selected={subTab === 'memory'} tabIndex={subTab === 'memory' ? 0 : -1} onClick={() => setSubTab('memory')}>
          <Icon name="database" size={16}/>长期记忆小本本
        </button>
        <button type="button" role="tab" id="learning-tab-slang" aria-controls="learning-panel-slang" aria-selected={subTab === 'slang'} tabIndex={subTab === 'slang' ? 0 : -1} onClick={() => setSubTab('slang')}>
          <Icon name="message" size={16}/>群黑话词典（常驻提示词）
        </button>
      </div>

      <div className="memory-slang" role="tabpanel" id="learning-panel-slang" aria-labelledby="learning-tab-slang" hidden={subTab !== 'slang'}>
        {subTab === 'slang' && <GroupSlangSection notify={notify} active={active}/>}
      </div>
      <div className="memory-workspace" role="tabpanel" id="learning-panel-memory" aria-labelledby="learning-tab-memory" hidden={subTab !== 'memory'}>
        {subTab === 'memory' && <>
      <dl className="memory-summary" aria-label="记忆统计">
        <div><dt>记忆总数</dt><dd>{stats.total} <small>置顶 {stats.pinnedCount} 条</small></dd></div>
        <div><dt>人物印象</dt><dd>{stats.profileCount}</dd></div>
        <div><dt>群备忘</dt><dd>{stats.sessionCount}</dd></div>
        <div><dt>往事</dt><dd>{stats.episodicCount}</dd></div>
      </dl>

      {draft && (
        <form
          ref={editorRef}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Card
            className="feature-panel memory-editor"
            title={draft.id ? `编辑记忆 #${draft.id}` : '亲手给小本本写一条新记忆'}
            description="第一格（人物专属卡）绑定 QQ 号自动挂载；第二格（群置顶备忘）按群常驻；第三格（老黄历）按关键词唤醒。"
            action={
              <div className="flex gap-2">
                <BaseButton disabled={busy} onClick={() => setDraft(undefined)}>
                  取消
                </BaseButton>
                <BaseButton type="submit" variant="primary" busy={busy}>
                  <Icon name="save" size={15} />
                  保存记忆
                </BaseButton>
              </div>
            }
          >
            {saveError && <ErrorNotice message={saveError} />}
            <div className="form-grid">
              <Field label="放在哪一格（记忆抽屉）" hint="决定机器人什么时候会翻看这条记忆">
                <Select
                  value={draft.scope}
                  onChange={(e) =>
                    setDraft({ ...draft, scope: e.target.value as MemoryScope })
                  }
                >
                  <option value="profile">第一格：人物专属印象卡（按人自动挂载）</option>
                  <option value="session">第二格：群置顶备忘录（本群常驻提醒）</option>
                  <option value="episodic">第三格：老黄历故事本（按关键词唤醒）</option>
                </Select>
              </Field>

              <Field label="记忆分类" hint="方便按喜好、约定、群规分类整理">
                <Select
                  value={draft.category}
                  onChange={(e) =>
                    setDraft({ ...draft, category: e.target.value as MemoryCategory })
                  }
                >
                  <option value="profile">人设身份（是谁/什么外号/特点）</option>
                  <option value="preference">喜好习惯（喜欢什么/讨厌什么）</option>
                  <option value="promise">重要约定（生日/待办/承诺）</option>
                  <option value="rule">群规叮嘱（规矩/注意事项）</option>
                  <option value="event">发生趣事（群史/名场面）</option>
                  <option value="fact">日常备忘（其他事实）</option>
                </Select>
              </Field>

              <Field label="关联人物 QQ 号" hint="人物专属卡必填；群公共备忘可留空">
                <Input
                  placeholder="例如老大的 QQ 号，公共备忘可留空"
                  value={draft.targetQq}
                  onChange={(e) => setDraft({ ...draft, targetQq: e.target.value })}
                />
              </Field>

              <Field label="人物称呼/备注名（可选）" hint="方便在列表中一眼认出是谁">
                <Input
                  placeholder="例如：老大 / 小明"
                  value={draft.targetName}
                  onChange={(e) => setDraft({ ...draft, targetName: e.target.value })}
                />
              </Field>

              <Field label="生效会话范围" hint="选「全局共享」则所有开启记忆共享的会话都认得">
                <Select
                  value={draft.sessionKey}
                  onChange={(e) => setDraft({ ...draft, sessionKey: e.target.value })}
                >
                  <option value="shared">全局/共享记忆桶 (shared)</option>
                  {(sessions.data?.sessions ?? []).map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.type === 'group' ? `群聊：${s.name || s.targetId}` : `私聊：${s.name || s.targetId}`} ({s.key})
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="重要程度（1~5 星）" hint="星级越高越优先排在前面，5 星默认置顶">
                <Select
                  value={String(draft.importance)}
                  onChange={(e) => {
                    const imp = Number(e.target.value);
                    setDraft({
                      ...draft,
                      importance: imp,
                      pinned: imp >= 5 ? true : draft.pinned,
                    });
                  }}
                >
                  <option value="5">★★★★★ (5星 · 核心铁律/置顶)</option>
                  <option value="4">★★★★☆ (4星 · 重要偏好/约定)</option>
                  <option value="3">★★★☆☆ (3星 · 常规印象)</option>
                  <option value="2">★★☆☆☆ (2星 · 次要细节)</option>
                  <option value="1">★☆☆☆☆ (1星 · 随手闲聊)</option>
                </Select>
              </Field>

              <Field
                label="记忆内容（人话写清楚即可，2~240 字）"
                hint="例如：老大是学生，不喜欢看一堆英文单词，讲技术要用大白话比喻。"
                wide
              >
                <Textarea
                  rows={3}
                  maxLength={240}
                  placeholder="写下希望女仆长期记住的关键事实、喜好或约定…"
                  value={draft.content}
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                />
              </Field>

              <Field
                label="触发关键词（可选，空格分隔）"
                hint="留空会自动从内容里提取；聊到这些词时会优先唤醒这条记忆"
              >
                <Input
                  placeholder="留空自动提取，或手填如：生日 奶茶 期末考"
                  value={draft.keywords}
                  onChange={(e) => setDraft({ ...draft, keywords: e.target.value })}
                />
              </Field>

              <Field label="常驻置顶开关" hint="开启后每次相关对话都会优先带入小抄">
                <Toggle
                  checked={draft.pinned}
                  onChange={(checked) => setDraft({ ...draft, pinned: checked })}
                  label="常驻置顶（优先注入提示词）"
                />
              </Field>
            </div>
          </Card>
        </form>
      )}

      <Card
        className="feature-panel memory-directory"
        title="记忆账目"
        description="机器人在聊天中顺手贴 [记住 ...] 纸条或调用记忆工具记下的内容都在这里，老大可随时增删改或一键置顶。"
        action={
          <div className="flex flex-wrap gap-2">
            <BaseButton size="small" onClick={() => list.refresh()}>
              <Icon name="refresh" size={14} />
              刷新
            </BaseButton>
            <BaseButton
              size="small"
              variant="secondary"
              disabled={!!draft}
              onClick={() => openNew('session')}
            >
              + 记群备忘
            </BaseButton>
            <BaseButton
              size="small"
              variant="primary"
              disabled={!!draft}
              onClick={() => openNew('profile')}
            >
              + 记人物印象
            </BaseButton>
          </div>
        }
      >
        <div className="feature-filterbar memory-filters">
          <Select
            aria-label="按抽屉分格筛选"
            value={scopeFilter}
            onChange={(e) => {
              setScopeFilter(e.target.value as 'all' | MemoryScope);
              setPage(1);
            }}
          >
            <option value="all">全部分格（三格汇总）</option>
            <option value="profile">第一格：人物专属卡</option>
            <option value="session">第二格：群置顶备忘</option>
            <option value="episodic">第三格：老黄历故事</option>
          </Select>

          <Select
            aria-label="按分类筛选"
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value as 'all' | MemoryCategory);
              setPage(1);
            }}
          >
            <option value="all">全部分类</option>
            <option value="profile">人设身份</option>
            <option value="preference">喜好习惯</option>
            <option value="promise">重要约定</option>
            <option value="rule">群规叮嘱</option>
            <option value="event">发生趣事</option>
            <option value="fact">日常备忘</option>
          </Select>

          <Input
            aria-label="按 QQ 号筛选"
            placeholder="按 QQ 号筛选…"
            value={targetQqFilter}
            onChange={(e) => {
              setTargetQqFilter(e.target.value);
              setPage(1);
            }}
          />

          <Input
            type="search"
            aria-label="搜索记忆"
            placeholder="搜记忆内容或关键词…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
          />

          <Toggle
            checked={pinnedOnly}
            onChange={(checked) => {
              setPinnedOnly(checked);
              setPage(1);
            }}
            label="只看置顶"
          />
        </div>

        {list.error && <ErrorNotice message={`读取长期记忆失败：${list.error}`} onRetry={list.refresh} />}

        {list.data?.groups?.length ? (
          <LearningDirectory items={list.data.groups} onOpen={item => { setSelected(item); setDetailPage(1); }}/>
        ) : !list.error && <EmptyState>{list.loading ? '正在读取…' : '暂无符合条件的记录'}</EmptyState>}
        <LearningPages page={page} total={list.data?.total ?? 0} onPage={setPage}/>
        <Modal className="feature-dialog memory-details" open={active && !!selected && !draft} title={selected ? learningObjectName(selected) : ''} onClose={() => setSelected(undefined)} wide>
          {detail.error && <ErrorNotice message={detail.error} onRetry={detail.refresh}/>}
          {!detail.error && !detailData?.items.length && <EmptyState>{detail.loading ? '正在读取…' : '暂无记录'}</EmptyState>}
          <div className="grid gap-3">{detailData?.items.map(item => <article key={item.id} className="ui-card">
            <div className="flex flex-wrap items-center gap-2"><Badge tone={scopeTone(item.scope)}>{SCOPE_LABELS[item.scope]}</Badge><Badge>{CATEGORY_LABELS[item.category]}</Badge>{item.pinned && <Badge tone="primary">置顶</Badge>}<span className="muted text-xs">{item.importance} 星 · {CREATOR_LABELS[item.creatorKind]} · 唤醒 {item.hitCount} 次 · {formatTime(item.updatedAt)}</span></div>
            <p className="mt-2 whitespace-pre-wrap wrap-anywhere">{item.content}</p>
            {item.keywords && <p className="muted mt-1 text-xs">关键词 {item.keywords}</p>}
            <LearningSources sources={item.sources} messageId={item.sourceMsgId} manual={item.creatorKind === 'panel'}/>
            <div className="mt-3 flex flex-wrap gap-2">
              <BaseButton size="small" disabled={busy} onClick={() => void togglePin(item)}>{item.pinned ? '取消置顶' : '置顶'}</BaseButton>
              <BaseButton size="small" disabled={busy} onClick={() => openEdit(item)}>编辑</BaseButton>
              <ConfirmButton title="删除记忆" message={`确定删除记忆 #${item.id}？`} onConfirm={() => remove(item)}>删除</ConfirmButton>
            </div>
          </article>)}</div>
          <LearningPages page={detailPage} total={detailData?.total ?? 0} onPage={setDetailPage}/>
        </Modal>
      </Card>
      {active && <ClearAllConversations notify={notify} disabled={busy || !!draft}/>}
        </>}
      </div>
    </div>
  );
}
