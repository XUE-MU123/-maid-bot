import { useLayoutEffect, useRef } from 'react';
import { isLogAtEnd } from '../lib/logs';

/** 仅移动日志容器：首次定位最新；上翻暂停，回到底部恢复，不跳动外层页面。 */
export function useLogTail(revision: unknown, enabled = true, onReadDetails?: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const top = useRef(0);
  const previousEnabled = useRef(enabled);
  const readingDetails = useRef(false);
  const readDetails = useRef(onReadDetails);
  readDetails.current = onReadDetails;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const pause = () => {
      // Details are reading, even if the card still fits at the bottom. Freeze before
      // React changes its height; polling must not replace the dashboard's tail window.
      readingDetails.current = true;
      pinned.current = false;
      top.current = node.scrollTop;
      readDetails.current?.();
    };
    node.addEventListener('log-details-toggle', pause);
    return () => node.removeEventListener('log-details-toggle', pause);
  }, []);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const resumed = enabled && !previousEnabled.current;
    previousEnabled.current = enabled;
    if (resumed) { pinned.current = true; readingDetails.current = false; }
    const align = () => {
      node.scrollTop = enabled && pinned.current ? node.scrollHeight : top.current;
      top.current = node.scrollTop;
    };
    align();
    // 宽度/键盘改变造成换行时，也仅在跟随状态重新贴底。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(align);
    observer?.observe(node);
    if (typeof window !== 'undefined') window.addEventListener('resize', align);
    return () => { observer?.disconnect(); if (typeof window !== 'undefined') window.removeEventListener('resize', align); };
  }, [revision, enabled]);
  const onScroll = () => {
    const node = ref.current;
    if (!node) return false;
    const moved = Math.abs(node.scrollTop - top.current) > 1;
    top.current = node.scrollTop;
    // A no-op scroll after toggle/collapse is not a manual request to resume.
    // Real movement back to the bottom retains the existing manual-resume behavior.
    if (!readingDetails.current || moved) {
      pinned.current = isLogAtEnd(node.scrollTop, node.clientHeight, node.scrollHeight);
      if (pinned.current) readingDetails.current = false;
    }
    return enabled && pinned.current;
  };
  const jumpEnd = () => {
    const node = ref.current;
    pinned.current = true;
    readingDetails.current = false;
    if (node) { node.scrollTop = node.scrollHeight; top.current = node.scrollTop; }
  };
  return { ref, onScroll, jumpEnd };
}
