import { useEffect, useRef, useState } from 'react';
import { InteractiveBackground } from './components/InteractiveBackground';
import { useEffects } from './hooks/useEffects';
import { Dashboard } from './pages/Dashboard';
import { Sessions } from './pages/Sessions';
import { Memories } from './pages/Memories';
import { Favors } from './pages/Favors';
import { Ignores } from './pages/Ignores';
import { MemeWiki } from './pages/MemeWiki';
import { VisionGallery } from './pages/VisionGallery';
import { Stickers } from './pages/Stickers';
import { Reminders } from './pages/Reminders';
import { Settings } from './pages/Settings';
import { Logs } from './pages/Logs';
import { usePolling } from './hooks/usePolling';
import { Badge, BaseButton, ErrorNotice, Icon, Modal, Toast, type IconName } from './components/ui';
import { saveTheme } from './lib/theme';
import type { Config, Notify, Overview, Tab } from './lib/types';
import './styles/navigation.css';

const links: Record<Tab, [string, IconName, string]> = {
  overview: ['总览', 'dashboard', '机器人运行概况'],
  sessions: ['会话', 'message', '管理群聊、私聊与回复规则'],
  logs: ['日志', 'terminal', '运行事件与排错'],
  memories: ['记忆管理', 'database', '长期记忆、群黑话与对话记录'],
  favors: ['好感度', 'heart', '关系等级与手动调整'],
  ignores: ['不理名单', 'shield', '临时屏蔽与解除'],
  stickers: ['表情包', 'sticker', '情绪图库与发送设置'],
  'vision-gallery': ['识图图片', 'eye', '已成功识别的图片'],
  memewiki: ['梗百科', 'book', '本地词库与玩梗'],
  reminders: ['定时任务', 'clock', '按北京时间安排提醒和 AI 任务'],
  settings: ['设置', 'settings', '模型、人格与运行参数'],
};
const primary: Tab[] = ['overview', 'sessions', 'logs'];
const groups: [string, Tab[]][] = [
  ['运行管理', primary],
  ['人格与记忆', ['memories', 'favors', 'ignores']],
  ['内容管理', ['stickers', 'vision-gallery', 'memewiki']],
  ['系统管理', ['reminders', 'settings']],
];
function currentTab(): Tab {
  const key = window.location.hash.slice(1);
  return Object.hasOwn(links, key) ? key as Tab : 'overview';
}

export function App({ username, onLogout }: { username?: string; onLogout?: () => Promise<void> }) {
  const { enabled: effects, toggle: toggleEffects } = useEffects();
  const [theme, setTheme] = useState(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const [loggingOut, setLoggingOut] = useState(false);
  const [toast, setToast] = useState<{message:string; kind:'success'|'error'}>();
  const notify: Notify = (message, kind = 'success') => setToast({ message, kind });
  const [tab, setTab] = useState(currentTab);
  const [visited, setVisited] = useState(() => new Set([tab]));
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [groupFilter, setGroupFilter] = useState('');
  const [onlyErrors, setOnlyErrors] = useState(false);
  const menuOpener = useRef<HTMLButtonElement>(null);
  function openNavigation(event: React.MouseEvent<HTMLButtonElement>) {
    menuOpener.current = event.currentTarget;
    setMobileOpen(true);
  }
  function dismissNavigation() {
    setMobileOpen(false);
    requestAnimationFrame(() => menuOpener.current?.focus({preventScroll: true}));
  }
  const mainRef = useRef<HTMLElement>(null);
  const [title, , subtitle] = links[tab];
  const overview = usePolling<Overview>(tab === 'overview' ? '/api/overview?activity=1' : '/api/overview', 5000);
  // Keep the settings editor mounted across tabs. Only fetch its initial data on first visit.
  const config = usePolling<Config>('/api/config', 0, visited.has('settings'));
  const known = !!overview.data && !overview.error;
  const online = known && overview.data?.status.onebotConnected;
  const connectionText = !known ? overview.error ? '连接状态未知' : '正在连接' : online ? 'OneBot 在线' : 'OneBot 离线';

  useEffect(() => {
    const sync = () => {
      const next = currentTab();
      setTab(next);
      setVisited(old => old.has(next) ? old : new Set([...old, next]));
      setMobileOpen(false);
      if (next !== 'logs') setOnlyErrors(false);
      if (next !== 'sessions') setGroupFilter('');
    };
    const desktop = window.matchMedia('(min-width: 768px)');
    const close = () => { if (desktop.matches) setMobileOpen(false); };
    window.addEventListener('hashchange', sync);
    desktop.addEventListener('change', close);
    return () => {
      window.removeEventListener('hashchange', sync);
      desktop.removeEventListener('change', close);
    };
  }, []);
  useEffect(() => {
    document.title = title + ' · 柚子控制台';
    // The sticker library restores the last visible item after switching pages.
    if (tab !== 'stickers') window.scrollTo(0, 0);
    mainRef.current?.focus({ preventScroll: true });
  }, [tab, title]);
  function navigate(next: Tab) {
    setMobileOpen(false);
    if (tab === next) window.scrollTo(0, 0);
    else window.location.hash = next;
  }
  async function logout() {
    if (loggingOut || !onLogout) return;
    setLoggingOut(true);
    try { await onLogout(); } catch { notify('退出未完成，请重试。', 'error'); }
    finally { setLoggingOut(false); }
  }
  const nav = (rail: boolean) => <nav className="nav-items" aria-label="主导航">
    {groups.map(([name, items]) => <section key={name}>
      <h2 className="nav-label">{name}</h2>
      {items.map(id => <button key={id} type="button" className={`nav-item ${tab === id ? 'active' : ''}`}
        title={rail ? links[id][0] : undefined} aria-label={links[id][0]} aria-current={tab === id ? 'page' : undefined}
        onClick={() => navigate(id)}><Icon name={links[id][1]} size={17}/><span className="nav-text">{links[id][0]}</span></button>)}
    </section>)}
  </nav>;
  return <div className={`app-shell ${collapsed ? 'is-collapsed' : ''}`}>
    <InteractiveBackground enabled={effects} fixedViewport className="panel-starfield"/>
    <aside id="main-sidebar" className={`sidebar ${collapsed ? 'collapsed' : ''}`}>
      <div className="brand">
        <div className="brand-mark">柚</div>
        <div className="brand-copy"><div className="brand-title">女仆大总管</div><div className="brand-subtitle">MAID BOT CONSOLE</div></div>
        <BaseButton className="brand-menu" size="icon" variant="ghost" aria-label={collapsed ? '展开侧栏' : '收起侧栏'} aria-controls="main-sidebar" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
          <span className="rail-brand-mark" aria-hidden="true">柚</span><Icon name="panel" size={19}/>
        </BaseButton>
      </div>
      {nav(collapsed)}
      <div className="nav-spacer"/>
      <div className="sidebar-footer"><Icon name="user" size={17}/><span>{username || '管理账号'}</span><small>v{overview.data?.version || '—'}</small></div>
    </aside>
    <Modal open={mobileOpen} onClose={dismissNavigation} title="女仆大总管" className="mobile-navigation">
      {nav(false)}
    </Modal>
    <main className="main-canvas" tabIndex={-1} ref={mainRef}>
      <header className="topbar">
        <div className="topbar-heading">
          <BaseButton size="icon" className="mobile-menu" variant="ghost" aria-label="打开导航" aria-haspopup="dialog" aria-expanded={mobileOpen} onClick={openNavigation}><Icon name="menu" size={21}/></BaseButton>
          <div><h1 className="topbar-title">{title}</h1><div className="topbar-subtitle">{subtitle}</div></div>
        </div>
        <div className="topbar-tools">
          {tab !== 'overview' && <><span className="topbar-online"><Badge tone={!known ? 'warning' : online ? 'success' : 'danger'}><Icon name={online ? 'wifi' : 'power'} size={12}/>{connectionText}</Badge></span><span className="topbar-separator"/></>}
          <BaseButton variant="ghost" size="icon" aria-label={effects ? '关闭背景动效' : '开启背景动效'} aria-pressed={effects} title={effects ? '关闭背景动效' : '开启背景动效'} onClick={toggleEffects}><Icon name="sparkles" size={17}/></BaseButton>
          <BaseButton variant="ghost" size="icon" aria-label="切换主题" title="切换浅色 / 深色" onClick={() => { const next = theme === 'dark' ? 'light' : 'dark'; saveTheme(next); setTheme(next); }}><Icon name={theme === 'dark' ? 'sun' : 'moon'} size={17}/></BaseButton>
          {onLogout && <BaseButton variant="ghost" size="icon" busy={loggingOut} aria-label="退出登录" title="退出登录" onClick={() => void logout()}><Icon name="logout" size={17}/></BaseButton>}
        </div>
      </header>
      <section className="page-content">
        {tab === 'overview' && <Dashboard notify={notify} overview={overview} onTab={navigate}
          onGroup={key => { setGroupFilter(key); navigate('sessions'); }}
          onErrors={() => { setOnlyErrors(true); navigate('logs'); }}
          onReply={enabled => config.setData(old => old && ({...old, bot: {...old.bot, globalAutoReply: enabled}}))}/>}
        {tab === 'sessions' && <Sessions notify={notify} initialQuery={groupFilter}/>}
        {tab === 'logs' && <Logs onlyErrors={onlyErrors}/>}
        {tab === 'favors' && <Favors notify={notify}/>}
        {tab === 'ignores' && <Ignores notify={notify}/>}
        <div hidden={tab !== 'memories'}>{visited.has('memories') && <Memories notify={notify} active={tab === 'memories'}/>}</div>
        <div hidden={tab !== 'vision-gallery'}>{visited.has('vision-gallery') && <VisionGallery active={tab === 'vision-gallery'}/>}</div>
        <div hidden={tab !== 'stickers'}>{visited.has('stickers') && <Stickers active={tab === 'stickers'} notify={notify}/>}</div>
        <div hidden={tab !== 'reminders'}>{visited.has('reminders') && <Reminders notify={notify} active={tab === 'reminders'}/>}</div>
        <div hidden={tab !== 'memewiki'}>{visited.has('memewiki') && <MemeWiki notify={notify} active={tab === 'memewiki'}/>}</div>
        <div hidden={tab !== 'settings'}>
          {config.error && <ErrorNotice message={`设置读取失败：${config.error}`} onRetry={config.refresh}/>}
          {config.data ? <Settings config={config.data} onConfig={config.setData} notify={notify}/> : !config.error && <div className="empty-state">正在读取设置…</div>}
        </div>
      </section>
    </main>
    <nav className="mobile-tabs" aria-label="快捷导航">
      {primary.map(id => <button key={id} type="button" onClick={() => navigate(id)} aria-current={tab === id ? 'page' : undefined}><Icon name={links[id][1]} size={19}/>{links[id][0]}</button>)}
      <button type="button" aria-haspopup="dialog" aria-expanded={mobileOpen} aria-current={!primary.includes(tab) ? 'page' : undefined} onClick={openNavigation}><Icon name="more" size={19}/>更多</button>
    </nav>
    {toast && <div className="toasts"><Toast message={toast.message} kind={toast.kind} onClose={() => setToast(undefined)}/></div>}
  </div>;
}
