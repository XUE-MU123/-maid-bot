// 仅模拟React ref/effect调度和scroll容器，验证跟随状态；不代替真实浏览器几何测试。
import { beforeEach, describe, expect, it, vi } from 'vitest';
const runtime = vi.hoisted(() => ({ refs: [] as any[], cursor: 0, deps: [] as unknown[][], effectCursor: 0, effects: [] as (() => void)[], cleanups: [] as any[] }));
vi.mock('react', () => ({
  useRef: (value: unknown) => runtime.refs[runtime.cursor++] ??= { current: value },
  useLayoutEffect: (effect: () => void, deps: unknown[]) => {
    const index = runtime.effectCursor++, previous = runtime.deps[index];
    if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) runtime.effects.push(() => {
      runtime.cleanups[index]?.(); runtime.cleanups[index] = effect();
    });
    runtime.deps[index] = deps;
  },
}));
import { useLogTail } from '../src/hooks/useLogTail';
function render(revision: unknown, node: any, enabled = true, onReadDetails?: () => void) {
  runtime.cursor = 0; runtime.effectCursor = 0; runtime.effects = [];
  const result = useLogTail(revision, enabled, onReadDetails);
  result.ref.current = node; runtime.effects.forEach(effect => effect());
  return result;
}
function container() {
  let position = 0;
  const events = new EventTarget();
  return { clientHeight: 276, scrollHeight: 100,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    get scrollTop() { return position; },
    set scrollTop(value: number) { position = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
  };
}
beforeEach(() => { runtime.cleanups.forEach(cleanup => cleanup?.()); runtime.refs = []; runtime.cursor = 0; runtime.deps = []; runtime.cleanups = []; });
describe('log container follow state', () => {
  it('freezes pinned details before height changes and polling, until manual bottom return', () => {
    const node = container(); node.scrollHeight = 1200;
    const freeze = vi.fn(); let hook = render(['initial'], node, true, freeze);
    node.dispatchEvent(new Event('log-details-toggle'));
    expect(freeze).toHaveBeenCalledOnce();
    // No-op synthetic/native scroll at the old bottom must not release the snapshot.
    expect(hook.onScroll()).toBe(false);
    node.scrollHeight = 1700; hook = render(['poll'], node, true, freeze);
    expect(node.scrollTop).toBe(924);
    node.scrollTop = node.scrollHeight; expect(hook.onScroll()).toBe(true);
    node.scrollHeight = 1800; render(['resumed'], node);
    expect(node.scrollTop).toBe(1524);
  });
  it('keeps details paused even when expansion fits, and explicit latest resumes', () => {
    const node = container(); let hook = render(['short'], node);
    node.dispatchEvent(new Event('log-details-toggle'));
    expect(hook.onScroll()).toBe(false);
    node.scrollHeight = 1200; hook = render(['poll'], node);
    expect(node.scrollTop).toBe(0);
    hook.jumpEnd(); node.scrollHeight = 1300; render(['next'], node);
    expect(node.scrollTop).toBe(1024);
  });
  it('starts at bottom when asynchronous initial rows arrive', () => {
    const node = container(); let hook = render(undefined, node);
    expect(node.scrollTop).toBe(0);
    node.scrollHeight = 1200; hook = render(['initial'], node);
    expect(node.scrollTop).toBe(924);
    node.scrollHeight = 1300; render(['new'], node);
    expect(node.scrollTop).toBe(1024);
  });
  it('pauses while scrolling upward and resumes after manually returning to bottom', () => {
    const node = container(); node.scrollHeight = 1200;
    let hook = render(['initial'], node);
    node.scrollTop = 100; hook.onScroll();
    node.scrollHeight = 1400; hook = render(['appended'], node);
    expect(node.scrollTop).toBe(100);
    node.scrollTop = node.scrollHeight; hook.onScroll();
    node.scrollHeight = 1500; render(['again'], node);
    expect(node.scrollTop).toBe(1224);
  });
  it('jump-to-latest resumes following subsequent updates', () => {
    const node = container(); node.scrollHeight = 1200;
    let hook = render(['initial'], node);
    node.scrollTop = 0; hook.onScroll();
    node.scrollHeight = 1400; hook = render(['appended'], node);
    expect(node.scrollTop).toBe(0); hook.jumpEnd();
    expect(node.scrollTop).toBe(1124);
    node.scrollHeight = 1500; render(['again'], node);
    expect(node.scrollTop).toBe(1224);
  });
  it('disabled following holds position and re-enabling explicitly jumps to newest', () => {
    const node = container(); node.scrollHeight = 1200;
    let hook = render(['initial'], node);
    hook = render(['initial'], node, false);
    node.scrollTop = 40; hook.onScroll();
    node.scrollHeight = 1400; render(['new'], node, false);
    expect(node.scrollTop).toBe(40);
    render(['new'], node, true);
    expect(node.scrollTop).toBe(1124);
  });
});
