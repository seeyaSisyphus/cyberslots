/**
 * rightDockLayoutStore — 右侧 dock「按对话隔离并持久化的面板宽度」单一真源。
 *
 * 设计分工：
 *   - 全局设置 `settings.panelDefaultWidth`（默认 800px）负责提供未单独调宽对话的默认宽度；
 *   - 对话内拖拽左缘把手只写入本 store 并持久化到 localStorage（`cs.rightPanelWidths.v1`），
 *     不回写全局 `settings.panelDefaultWidth`，避免一个对话里临时拉宽编辑文件后污染其他对话；
 *   - 拖拽期间在组件本地更新视觉宽度，松手后再落盘；store 亦支持 `persist: false` 只改内存；
 *   - 双击左缘把手、会话被删除或权威会话列表对账时清除对应条目，防止孤儿键泄漏；
 *   - 切换引擎/分支产生新 sessionId 时按显式调用复制原对话覆盖，延续用户面板宽度偏好。
 *
 * 遵循契约 448/452：纯布局态独立成叶子 store，不塞入体量受控的 `chatStore`。
 */

import { create } from 'zustand';

import { clampPersistedPanelWidth } from '@shared/panelWidth';
import { rlog } from '../log/logger';

export const RIGHT_PANEL_WIDTHS_KEY = 'cs.rightPanelWidths.v1';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let storageReadOk = true;
let warnedRead = false;
let warnedWrite = false;
const clearedBeforeReadRecovery = new Set<string>();

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function warnStorageOnce(kind: 'read' | 'write', msg: string, err?: unknown): void {
  if (kind === 'read') {
    if (warnedRead) return;
    warnedRead = true;
  } else {
    if (warnedWrite) return;
    warnedWrite = true;
  }
  rlog.warn('ui', msg, {
    key: RIGHT_PANEL_WIDTHS_KEY,
    ...(err !== undefined ? { error: errorDetail(err) } : {}),
  });
}

/** 解析并消毒存储的会话宽度映射；忽略非法键值，数值按 [PANEL_MIN, PANEL_MAX] 钳制。 */
export function parseRightDockSessionWidths(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnStorageOnce('read', 'rightDock session widths payload is not an object; ignoring');
      return {};
    }
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || FORBIDDEN_KEYS.has(key)) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
      out[key] = clampPersistedPanelWidth(value);
    }
    return out;
  } catch (err) {
    warnStorageOnce('read', 'rightDock session widths json parse failed; ignoring', err);
    return {};
  }
}

export function readRightDockSessionWidths(): Record<string, number> {
  try {
    const raw = localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY);
    storageReadOk = true;
    warnedRead = false;
    return parseRightDockSessionWidths(raw);
  } catch (err) {
    storageReadOk = false;
    warnStorageOnce('read', 'rightDock session widths read failed', err);
    return {};
  }
}

function writeStorageMap(map: Record<string, number>): void {
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(RIGHT_PANEL_WIDTHS_KEY);
    } else {
      localStorage.setItem(RIGHT_PANEL_WIDTHS_KEY, JSON.stringify(map));
    }
    warnedWrite = false;
  } catch (err) {
    warnStorageOnce('write', 'rightDock session widths write failed', err);
  }
}

function tryRecoverFromStorage(inMemory: Record<string, number>): Record<string, number> | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(RIGHT_PANEL_WIDTHS_KEY);
  } catch (err) {
    warnStorageOnce('read', 'rightDock session widths read retry failed', err);
    return null;
  }
  storageReadOk = true;
  warnedRead = false;
  const recovered = parseRightDockSessionWidths(raw);
  for (const id of clearedBeforeReadRecovery) delete recovered[id];
  clearedBeforeReadRecovery.clear();
  return { ...recovered, ...inMemory };
}

function persistRightDockSessionWidths(map: Record<string, number>): Record<string, number> | null {
  if (!storageReadOk) {
    const merged = tryRecoverFromStorage(map);
    if (!merged) return null;
    writeStorageMap(merged);
    return merged;
  }
  writeStorageMap(map);
  return map;
}

interface RightDockLayoutState {
  /** 会话 id → 持久化宽度（px，200–1140）；缺失则使用全局 settings.panelDefaultWidth。 */
  sessionWidths: Record<string, number>;
  /** 设置某会话的右侧面板宽度；persist=false 供测试/调用方只改内存不写盘。 */
  setSessionWidth: (sessionId: string, width: number, opts?: { persist?: boolean }) => void;
  /** 清除某会话的自定义宽度（双击把手恢复全局默认 / 会话删除清理）。 */
  clearSessionWidth: (sessionId: string) => void;
  /** 在跨会话派生（切引擎新建分支、采纳 worktree 分支等）时继承原会话面板宽度覆盖。 */
  copySessionWidth: (fromSessionId: string, toSessionId: string) => void;
  /** 按权威会话列表裁剪孤儿条目（启动加载、全量广播、列表重拉时对账）。 */
  reconcileSessionWidths: (validIds: Iterable<string>) => void;
}

export const useRightDockLayoutStore = create<RightDockLayoutState>((set, get) => ({
  sessionWidths: readRightDockSessionWidths(),

  setSessionWidth(sessionId, width, opts) {
    if (!sessionId || FORBIDDEN_KEYS.has(sessionId)) return;
    const next = clampPersistedPanelWidth(width);
    const cur = get().sessionWidths;
    const changed = !Object.hasOwn(cur, sessionId) || cur[sessionId] !== next;
    let nextMap = changed ? { ...cur, [sessionId]: next } : cur;
    clearedBeforeReadRecovery.delete(sessionId);
    if (opts?.persist !== false) {
      const persisted = persistRightDockSessionWidths(nextMap);
      if (persisted && persisted !== nextMap) {
        nextMap = persisted;
      }
    }
    if (changed || nextMap !== cur) set({ sessionWidths: nextMap });
  },

  clearSessionWidth(sessionId) {
    if (!sessionId || FORBIDDEN_KEYS.has(sessionId)) return;
    if (!storageReadOk) clearedBeforeReadRecovery.add(sessionId);
    const cur = get().sessionWidths;
    if (!Object.hasOwn(cur, sessionId)) return;
    const nextMap = { ...cur };
    delete nextMap[sessionId];
    const persisted = persistRightDockSessionWidths(nextMap);
    set({ sessionWidths: persisted ?? nextMap });
  },

  copySessionWidth(fromSessionId, toSessionId) {
    if (
      !fromSessionId ||
      !toSessionId ||
      fromSessionId === toSessionId ||
      FORBIDDEN_KEYS.has(toSessionId)
    ) {
      return;
    }
    const cur = get().sessionWidths;
    const srcWidth = cur[fromSessionId];
    if (!Object.hasOwn(cur, fromSessionId) || srcWidth === undefined) return;
    get().setSessionWidth(toSessionId, srcWidth);
  },

  reconcileSessionWidths(validIds) {
    const allowed = validIds instanceof Set ? validIds : new Set(validIds);
    let base = get().sessionWidths;
    if (!storageReadOk) {
      const merged = tryRecoverFromStorage(base);
      if (merged) base = merged;
    }
    const keys = Object.keys(base);
    if (keys.length === 0) return;
    let removed = false;
    const nextMap: Record<string, number> = {};
    for (const k of keys) {
      const width = base[k];
      if (allowed.has(k) && width !== undefined) {
        nextMap[k] = width;
      } else {
        removed = true;
        if (!storageReadOk) clearedBeforeReadRecovery.add(k);
      }
    }
    if (!removed && base === get().sessionWidths) return;
    if (removed) persistRightDockSessionWidths(nextMap);
    set({ sessionWidths: nextMap });
  },
}));

/** 删除会话或远端回收会话时同步清理持久化宽度，避免孤儿键残留。 */
export function forgetRightDockSessionWidth(sessionId: string): void {
  useRightDockLayoutStore.getState().clearSessionWidth(sessionId);
}

/** 切换引擎或创建派生分支时继承原会话宽度覆盖（无覆盖则保持默认跟随全局）。 */
export function copyRightDockSessionWidth(fromSessionId: string, toSessionId: string): void {
  useRightDockLayoutStore.getState().copySessionWidth(fromSessionId, toSessionId);
}

/** 按权威会话目录清理残留孤儿宽度（应用启动加载或全量同步后调用）。 */
export function reconcileRightDockSessionWidths(validIds: Iterable<string>): void {
  useRightDockLayoutStore.getState().reconcileSessionWidths(validIds);
}

/** 仅供测试模拟重启后从 localStorage 重新加载持久化宽度。 */
export function reloadRightDockSessionWidthsFromStorage(): void {
  warnedRead = false;
  warnedWrite = false;
  clearedBeforeReadRecovery.clear();
  useRightDockLayoutStore.setState({ sessionWidths: readRightDockSessionWidths() });
}
