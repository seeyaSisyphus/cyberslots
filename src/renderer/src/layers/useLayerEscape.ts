/**
 * useLayerEscape — 全局 Escape 单 dispatcher（window bubble，契约 445）。
 *
 * 为什么是 bubble：Settings/Archived 搜索框、Select、TimePicker 等局部 handler
 * 必须在全局层之前拿到 Esc，并可用 stopPropagation 让位。capture 会抢在它们前面，
 * 直接把整页关掉（2026-10 红队 P0-1）。
 *
 * 栈顶键：scope（window=2 > column=1）→ zPriority → seq。一次 Esc 只调用一个
 * onClose；随后 preventDefault + stopImmediatePropagation，避免同一事件被其它
 * 全局监听二次消费。
 *
 * StrictMode 用稳定 id 删除（绝不盲 pop）；active=false 立即出栈，离场动画期间
 * 不再响应 Esc。
 */

import { useLayoutEffect, useRef } from 'react';

import {
  compareLayerOrder,
  nextLayerSeq,
  type LayerScope,
  type LayerSurfaceEntry,
} from './layerStore';
import { latestLegacyEscapeOrder, nextEscapeOrder } from './escapeOrder';

export interface LayerEscapeOptions {
  scope?: LayerScope;
  priority?: number;
  /** 通常由 LayerSurface 的 seq 透传；独立局部层可省略，由本模块补一个。 */
  seq?: number;
}

interface EscapeEntry extends LayerSurfaceEntry {
  readonly order: number;
  readonly onClose: () => void;
}

const entries = new Map<string, EscapeEntry>();
let entryCounter = 0;
let listening = false;

function topmostEscapeEntry(): EscapeEntry | null {
  const active = [...entries.values()].filter((entry) => entry.active);
  if (active.length === 0) return null;
  active.sort(compareLayerOrder);
  return active[active.length - 1] ?? null;
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  if (event.isComposing || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
  // 局部 React handler / 原生 listener 已处理：让位。
  if (event.defaultPrevented || event.cancelBubble) return;

  const top = topmostEscapeEntry();
  if (!top) return;

  // 叠在 layer 栈之上的 legacy 对话框（无 onEscape，走 useEscClose）优先：
  // 它比当前栈顶更晚挂载时，本次 Esc 交给它，否则背景层会被误关（MF-3）。
  const legacyTop = latestLegacyEscapeOrder();
  if (legacyTop !== null && legacyTop > top.order) return;

  top.onClose();
  event.preventDefault();
  event.stopImmediatePropagation();
}

function ensureListener(): void {
  if (listening || typeof window === 'undefined') return;
  window.addEventListener('keydown', onWindowKeyDown);
  listening = true;
}

function releaseListenerIfIdle(): void {
  if (!listening || entries.size > 0 || typeof window === 'undefined') return;
  window.removeEventListener('keydown', onWindowKeyDown);
  listening = false;
}

export function hasActiveLayerEscape(): boolean {
  for (const entry of entries.values()) {
    if (entry.active) return true;
  }
  return false;
}

/**
 * 当前仍 active 的 layer entry 里最晚挂载的序号；没有则 null。
 * useEscClose 用它判断「我是不是叠在整个 layer 栈之上」。
 */
export function latestLayerEscapeOrder(): number | null {
  let latest: number | null = null;
  for (const entry of entries.values()) {
    if (entry.active && (latest === null || entry.order > latest)) latest = entry.order;
  }
  return latest;
}

export function useLayerEscape(
  active: boolean,
  onClose: () => void,
  opts?: LayerEscapeOptions,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const fallbackSeqRef = useRef<number | null>(null);

  const scope = opts?.scope ?? 'window';
  const priority = opts?.priority ?? 40;
  const explicitSeq = opts?.seq;

  useLayoutEffect(() => {
    if (!active) return;

    const seq = explicitSeq ?? fallbackSeqRef.current ?? nextLayerSeq(scope);
    fallbackSeqRef.current = seq;
    const id = `layer-escape-${++entryCounter}`;
    entries.set(id, {
      id,
      scope,
      priority,
      seq,
      order: nextEscapeOrder(),
      active: true,
      source: 'escape',
      onClose: () => onCloseRef.current(),
    });
    ensureListener();

    return () => {
      entries.delete(id);
      releaseListenerIfIdle();
    };
  }, [active, explicitSeq, priority, scope]);
}
