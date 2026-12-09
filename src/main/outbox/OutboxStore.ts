import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { ChatSelection, QueuedMessage } from '@shared/types';
import {
  hasDispatchSessionLinkItems,
  sanitizeSessionLinkDraftItems,
  sanitizeSessionLinkPromptMeta,
} from '@shared/sessionLink';
import { sanitizeWebDebugCard } from '@shared/webDebugCard';
import { sanitizeXAgentDispatch, XAgentDispatchUnavailableError } from '@shared/xagentDispatch';

import { L } from '../i18n';
import { log } from '../log/logger';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';
import {
  MAX_OUTBOX_PER_SESSION,
  type OutboxChangeListener,
  type OutboxEnqueueInput,
  type OutboxMoveDirection,
  type OutboxStoreOptions,
} from './types';

function cloneSelections(selections: ChatSelection[] | undefined): ChatSelection[] | undefined {
  return selections?.length ? selections.map((s) => ({ ...s })) : undefined;
}

function cloneItem(m: QueuedMessage): QueuedMessage {
  const copy: QueuedMessage = {
    id: m.id,
    text: m.text,
  };
  if (typeof m.displayText === 'string' && m.displayText !== m.text) copy.displayText = m.displayText;
  if (m.attachments?.length) copy.attachments = [...m.attachments];
  if (m.selections?.length) copy.selections = cloneSelections(m.selections);
  const webDebugCard = sanitizeWebDebugCard(m.webDebugCard);
  if (webDebugCard) copy.webDebugCard = webDebugCard;
  const xagentDispatch = sanitizeXAgentDispatch(m.xagentDispatch);
  if (xagentDispatch) copy.xagentDispatch = xagentDispatch;
  const sessionLinks = sanitizeSessionLinkDraftItems(m.sessionLinks);
  if (sessionLinks) copy.sessionLinks = sessionLinks;
  const sessionLink = sanitizeSessionLinkPromptMeta(m.sessionLink);
  if (sessionLink) copy.sessionLink = sessionLink;
  if (typeof m.dispatchContext === 'string' && m.dispatchContext) copy.dispatchContext = m.dispatchContext;
  if (m.steering !== undefined) copy.steering = m.steering;
  if (m.steerAcked !== undefined) copy.steerAcked = m.steerAcked;
  if (m.source !== undefined) copy.source = m.source;
  if (m.unattendedAuto !== undefined) copy.unattendedAuto = m.unattendedAuto;
  if (m.goal !== undefined) copy.goal = m.goal;
  if (m.cronTaskName !== undefined) copy.cronTaskName = m.cronTaskName;
  if (m.modelId !== undefined) copy.modelId = m.modelId;
  if (m.effort !== undefined) copy.effort = m.effort;
  if (m.commandId !== undefined) copy.commandId = m.commandId;
  if (m.createdAt !== undefined) copy.createdAt = m.createdAt;
  return copy;
}

export function sanitizeOutboxRecord(
  raw: unknown,
  opts: { maxPerSession: number; stripTransientSteer: boolean; now: () => number; newId: () => string },
): Map<string, QueuedMessage[]> {
  const next = new Map<string, QueuedMessage[]>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return next;

  for (const [sessionId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!sessionId || !Array.isArray(list)) continue;
    const valid: QueuedMessage[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id !== 'string' || !obj.id || typeof obj.text !== 'string') continue;

      const item: QueuedMessage = {
        id: obj.id,
        text: obj.text,
        commandId: typeof obj.commandId === 'string' && obj.commandId ? obj.commandId : opts.newId(),
        createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : opts.now(),
      };
      if (typeof obj.displayText === 'string' && obj.displayText !== obj.text) {
        item.displayText = obj.displayText;
      }
      if (Array.isArray(obj.attachments)) {
        const atts = obj.attachments.filter((a): a is string => typeof a === 'string' && a.length > 0);
        if (atts.length) item.attachments = atts;
      }
      if (Array.isArray(obj.selections) && obj.selections.length > 0) {
        item.selections = cloneSelections(obj.selections as ChatSelection[]);
      }
      const webDebugCard = sanitizeWebDebugCard(obj.webDebugCard);
      if (webDebugCard) item.webDebugCard = webDebugCard;
      if (!opts.stripTransientSteer) {
        if (obj.steering === true) item.steering = true;
        if (typeof obj.steerAcked === 'boolean') item.steerAcked = obj.steerAcked;
      }
      const xagentDispatch = sanitizeXAgentDispatch(obj.xagentDispatch);
      if (xagentDispatch) item.xagentDispatch = xagentDispatch;
      if (
        obj.sessionLinks !== undefined &&
        (!Array.isArray(obj.sessionLinks) || hasDispatchSessionLinkItems(obj.sessionLinks))
      ) {
        log.warn('outbox', 'dropped persisted queued item carrying invalid/dispatch sessionLinks', {
          sessionId,
          itemId: obj.id,
        });
        continue;
      }
      const sessionLinks = sanitizeSessionLinkDraftItems(obj.sessionLinks);
      if (sessionLinks) item.sessionLinks = sessionLinks;
      const sessionLink = sanitizeSessionLinkPromptMeta(obj.sessionLink);
      if (sessionLink) item.sessionLink = sessionLink;
      if (typeof obj.dispatchContext === 'string' && obj.dispatchContext) {
        item.dispatchContext = obj.dispatchContext.slice(0, 42_000);
      }
      if (obj.source === 'cron' || obj.source === 'auto') item.source = obj.source;
      if (typeof obj.unattendedAuto === 'boolean') item.unattendedAuto = obj.unattendedAuto;
      if (obj.goal === true) item.goal = true;
      if (typeof obj.cronTaskName === 'string' && obj.cronTaskName) item.cronTaskName = obj.cronTaskName;
      if (typeof obj.modelId === 'string' && obj.modelId.trim()) item.modelId = obj.modelId.trim();
      if (typeof obj.effort === 'string' && obj.effort.trim()) item.effort = obj.effort.trim();
      valid.push(item);
      if (valid.length >= opts.maxPerSession) break;
    }
    if (valid.length > 0) next.set(sessionId, valid);
  }
  return next;
}

/**
 * OutboxStore — 主进程单一权威的会话排队真源。
 *
 * 职责：
 *  - 懒加载 `outbox.json`（损坏留证、重启清理过期 `steering`/`steerAcked`、补齐 `commandId`）；
 *  - 提供排队 FIFO（去重、上限保护、`steering` 不可误删/乱序）、`consumeHeadEligible`、`requeueFront`；
 *  - 300ms 防抖 + `writeJsonAtomicSync` 原子写盘，关闭/退出前可 `flushSync()`。
 */
export class OutboxStore {
  private readonly filePath: string | undefined;
  private readonly debounceMs: number;
  private readonly maxPerSession: number;
  private readonly now: () => number;
  private readonly newId: () => string;

  private loaded = false;
  private queues = new Map<string, QueuedMessage[]>();
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<OutboxChangeListener>();

  constructor(opts: OutboxStoreOptions = {}) {
    this.filePath = opts.filePath;
    this.debounceMs = opts.debounceMs ?? 300;
    this.maxPerSession = opts.maxPerSession ?? MAX_OUTBOX_PER_SESSION;
    this.now = opts.now ?? (() => Date.now());
    this.newId = opts.newId ?? (() => randomUUID());
  }

  onChange(listener: OutboxChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get(sessionId: string): QueuedMessage[] {
    this.ensureLoaded();
    return (this.queues.get(sessionId) ?? []).map(cloneItem);
  }

  snapshot(): Record<string, QueuedMessage[]> {
    this.ensureLoaded();
    const out: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, list] of this.queues) {
      if (list.length > 0) out[sessionId] = list.map(cloneItem);
    }
    return out;
  }

  countTotal(): number {
    this.ensureLoaded();
    let total = 0;
    for (const list of this.queues.values()) total += list.length;
    return total;
  }

  enqueue(input: OutboxEnqueueInput): { items: QueuedMessage[]; item: QueuedMessage; deduplicated: boolean } {
    this.ensureLoaded();
    if (input.xagentDispatch !== undefined) {
      if (input.goal) throw new XAgentDispatchUnavailableError('goal_conflict');
      if (!input.text.trim() && !input.attachments?.length && !input.selections?.length) {
        throw new XAgentDispatchUnavailableError('empty_prompt');
      }
    }
    const list = this.queues.get(input.sessionId) ?? [];
    const dedupKey = input.id ?? input.clientId;
    if (dedupKey) {
      const existing = list.find(
        (m) => m.id === dedupKey || (input.clientId !== undefined && m.id === input.clientId),
      );
      if (existing) {
        return { items: list.map(cloneItem), item: cloneItem(existing), deduplicated: true };
      }
    }
    if (list.length >= this.maxPerSession) {
      throw new Error(
        L(
          `排队消息已达上限（${this.maxPerSession} 条），请等待发送完成后再试`,
          `Queue limit reached (${this.maxPerSession} messages)`,
        ),
      );
    }
    const item: QueuedMessage = {
      id: input.id ?? input.clientId ?? this.newId(),
      text: input.text,
      commandId: input.commandId ?? this.newId(),
      createdAt: this.now(),
    };
    if (typeof input.displayText === 'string' && input.displayText && input.displayText !== input.text) {
      item.displayText = input.displayText;
    }
    if (input.attachments?.length) item.attachments = [...input.attachments];
    if (input.selections?.length) item.selections = cloneSelections(input.selections);
    const webDebugCard = sanitizeWebDebugCard(input.webDebugCard);
    if (webDebugCard) item.webDebugCard = webDebugCard;
    const xagentDispatch = sanitizeXAgentDispatch(input.xagentDispatch);
    if (input.xagentDispatch !== undefined && !xagentDispatch) throw new XAgentDispatchUnavailableError('invalid_spec');
    if (xagentDispatch) item.xagentDispatch = xagentDispatch;
    if (
      input.sessionLinks !== undefined &&
      (!Array.isArray(input.sessionLinks) || hasDispatchSessionLinkItems(input.sessionLinks))
    ) {
      throw new Error('Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    const sessionLinks = sanitizeSessionLinkDraftItems(input.sessionLinks);
    if (sessionLinks) item.sessionLinks = sessionLinks;
    const sessionLink = sanitizeSessionLinkPromptMeta(input.sessionLink);
    if (sessionLink) item.sessionLink = sessionLink;
    if (typeof input.dispatchContext === 'string' && input.dispatchContext) {
      item.dispatchContext = input.dispatchContext.slice(0, 42_000);
    }
    if (input.source) item.source = input.source;
    if (typeof input.unattendedAuto === 'boolean') item.unattendedAuto = input.unattendedAuto;
    if (input.goal) item.goal = true;
    if (input.cronTaskName) item.cronTaskName = input.cronTaskName;
    const modelId = input.modelId?.trim();
    if (modelId) item.modelId = modelId;
    const effort = input.effort?.trim();
    if (effort) item.effort = effort;

    const next = [...list, item];
    this.queues.set(input.sessionId, next);
    this.markDirtyAndNotify(input.sessionId, next);
    return { items: next.map(cloneItem), item: cloneItem(item), deduplicated: false };
  }

  remove(sessionId: string, itemId: string): { items: QueuedMessage[]; removed?: QueuedMessage; blocked?: boolean } {
    this.ensureLoaded();
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return { items: [], removed: undefined, blocked: false };
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0) return { items: list.map(cloneItem), removed: undefined, blocked: false };
    const target = list[idx]!;
    if (target.steering) {
      return { items: list.map(cloneItem), removed: undefined, blocked: true };
    }
    const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
    if (next.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    return { items: next.map(cloneItem), removed: cloneItem(target), blocked: false };
  }

  move(sessionId: string, itemId: string, direction: OutboxMoveDirection): { items: QueuedMessage[]; moved: boolean } {
    this.ensureLoaded();
    const list = this.queues.get(sessionId);
    if (!list || list.length <= 1) {
      return { items: (list ?? []).map(cloneItem), moved: false };
    }
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0 || list[idx]!.steering) {
      return { items: list.map(cloneItem), moved: false };
    }

    let rawTarget: number;
    if (direction === 'up') rawTarget = idx - 1;
    else if (direction === 'down') rawTarget = idx + 1;
    else if (typeof direction === 'number' && Number.isFinite(direction)) rawTarget = Math.trunc(direction);
    else return { items: list.map(cloneItem), moved: false };

    if (rawTarget < 0 || rawTarget >= list.length || rawTarget === idx) {
      return { items: list.map(cloneItem), moved: false };
    }

    // Never reorder ahead of items currently in steering state at queue head.
    const firstNonSteering = list.findIndex((m) => !m.steering);
    const minIdx = firstNonSteering < 0 ? list.length - 1 : firstNonSteering;
    const clampedTarget = Math.max(minIdx, Math.min(list.length - 1, rawTarget));
    if (clampedTarget === idx) {
      return { items: list.map(cloneItem), moved: false };
    }

    const next = [...list];
    const [movedItem] = next.splice(idx, 1);
    next.splice(clampedTarget, 0, movedItem!);
    this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    return { items: next.map(cloneItem), moved: true };
  }

  setSteering(
    sessionId: string,
    itemId: string,
    steering: boolean,
    steerAcked?: boolean,
  ): { items: QueuedMessage[]; item?: QueuedMessage } {
    this.ensureLoaded();
    const list = this.queues.get(sessionId);
    if (!list) return { items: [], item: undefined };
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0) return { items: list.map(cloneItem), item: undefined };

    const updated = cloneItem(list[idx]!);
    if (steering) {
      updated.steering = true;
      if (steerAcked !== undefined) updated.steerAcked = steerAcked;
    } else {
      delete updated.steering;
      delete updated.steerAcked;
    }

    const next = list.map((m, i) => (i === idx ? updated : m));
    this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    return { items: next.map(cloneItem), item: cloneItem(updated) };
  }

  consumeHeadEligible(sessionId: string): { items: QueuedMessage[]; consumed?: QueuedMessage } {
    this.ensureLoaded();
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return { items: [], consumed: undefined };
    const idx = list.findIndex((m) => !m.steering);
    if (idx < 0) return { items: list.map(cloneItem), consumed: undefined };
    const consumed = list[idx]!;
    const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
    if (next.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    return { items: next.map(cloneItem), consumed: cloneItem(consumed) };
  }

  consumeById(sessionId: string, itemId: string): { items: QueuedMessage[]; removed?: QueuedMessage } {
    this.ensureLoaded();
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return { items: [], removed: undefined };
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0) return { items: list.map(cloneItem), removed: undefined };
    const removed = list[idx]!;
    const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
    if (next.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    // 引擎受理后出队立即同步刷盘，消除 300ms debounce 窗口崩溃重启导致重复执行同一委派/消息的风险。
    this.flushSync();
    return { items: next.map(cloneItem), removed: cloneItem(removed) };
  }

  requeueFront(sessionId: string, item: QueuedMessage): { items: QueuedMessage[] } {
    this.ensureLoaded();
    const list = this.queues.get(sessionId) ?? [];
    if (list.some((m) => m.id === item.id)) {
      return { items: list.map(cloneItem) };
    }
    const clean = cloneItem(item);
    delete clean.steering;
    delete clean.steerAcked;
    if (!clean.commandId) clean.commandId = this.newId();
    if (!clean.createdAt) clean.createdAt = this.now();

    // Insert right after any actively-steering items so steering order stays intact.
    const insertIdx = list.findIndex((m) => !m.steering);
    const at = insertIdx < 0 ? list.length : insertIdx;
    const next = [...list.slice(0, at), clean, ...list.slice(at)];
    this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    return { items: next.map(cloneItem) };
  }

  /** Clear transient steer flags without dropping queued user/cron items (called on close/teardown). */
  resetTransientFlags(sessionId: string): boolean {
    this.ensureLoaded();
    const list = this.queues.get(sessionId);
    if (!list || !list.some((m) => m.steering || m.steerAcked !== undefined)) return false;
    const next = list.map((m) => {
      const copy = cloneItem(m);
      delete copy.steering;
      delete copy.steerAcked;
      return copy;
    });
    this.queues.set(sessionId, next);
    this.markDirtyAndNotify(sessionId, next);
    this.flushSync();
    return true;
  }

  clearSession(sessionId: string): QueuedMessage[] {
    this.ensureLoaded();
    const prev = this.queues.get(sessionId);
    if (!prev || prev.length === 0) return [];
    this.queues.delete(sessionId);
    this.dirty = true;
    this.notify(sessionId, []);
    this.flushSync();
    return prev.map(cloneItem);
  }

  replaceAll(nextRaw: Record<string, QueuedMessage[]>): void {
    this.ensureLoaded();
    if (nextRaw && typeof nextRaw === 'object') {
      for (const list of Object.values(nextRaw)) {
        if (!Array.isArray(list)) continue;
        for (const it of list) {
          if (
            it &&
            typeof it === 'object' &&
            it.sessionLinks !== undefined &&
            (!Array.isArray(it.sessionLinks) || hasDispatchSessionLinkItems(it.sessionLinks))
          ) {
            throw new Error('Dispatch SessionLink items must be executed via sessionLink.submit');
          }
        }
      }
    }
    const prevKeys = new Set(this.queues.keys());
    this.queues = sanitizeOutboxRecord(nextRaw, {
      maxPerSession: this.maxPerSession,
      stripTransientSteer: false,
      now: this.now,
      newId: this.newId,
    });
    this.dirty = true;
    this.flushSync();
    const affected = new Set([...prevKeys, ...this.queues.keys()]);
    for (const sid of affected) {
      this.notify(sid, this.queues.get(sid) ?? []);
    }
  }

  flushSync(): void {
    try {
      this.flushSyncOrThrow();
    } catch {
      // reportPersistError 已在 flushSyncOrThrow 内记录/通知；后台 debounce 写入保留 dirty 以待后续重试
    }
  }

  flushSyncOrThrow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (!this.dirty || !this.filePath) {
      this.dirty = false;
      return;
    }
    const payload: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, list] of this.queues) {
      if (list.length > 0) payload[sessionId] = list.map(cloneItem);
    }
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeJsonAtomicSync(this.filePath, payload);
      this.dirty = false;
    } catch (err) {
      reportPersistError('outbox', this.filePath, err);
      throw err;
    }
  }

  dispose(): void {
    this.flushSync();
    this.listeners.clear();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const text = readFileSync(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(text);
      this.queues = sanitizeOutboxRecord(parsed, {
        maxPerSession: this.maxPerSession,
        stripTransientSteer: true,
        now: this.now,
        newId: this.newId,
      });
    } catch (err) {
      retainCorruptCopy(this.filePath);
      log.error('outbox', 'load failed; retained corrupt copy and reset store', { file: this.filePath }, err);
      this.queues = new Map();
    }
  }

  private markDirtyAndNotify(sessionId: string, list: QueuedMessage[]): void {
    this.dirty = true;
    this.scheduleSave();
    this.notify(sessionId, list);
  }

  private scheduleSave(): void {
    if (!this.filePath) return;
    if (this.debounceMs <= 0) {
      this.flushSync();
      return;
    }
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.flushSync();
    }, this.debounceMs);
    this.saveTimer.unref?.();
  }

  private notify(sessionId: string, list: QueuedMessage[]): void {
    const cloned = list.map(cloneItem);
    for (const listener of this.listeners) {
      try {
        listener(sessionId, cloned.map(cloneItem));
      } catch (err) {
        log.error('outbox', 'outbox change listener failed', { sessionId }, err);
      }
    }
  }
}
