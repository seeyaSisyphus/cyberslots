/**
 * Outbox（排队队列）持久化 — 渲染层 queues 的落盘通道。
 * 队列是渲染层内存态，应用关闭/闪退会丢；这里把快照原子写到
 * userData/outbox.json，重启后由 chatStore.init 读回恢复。
 * 纯数据搬运，不做派发语义（派发仍在渲染层 turn.ended 自动补发）。
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { app } from 'electron';

import type { QueuedMessage } from '@shared/types';
import { log } from './log/logger';

/** 单会话队列条目上限 — 防异常堆积把 outbox.json 撑爆。 */
const MAX_ITEMS_PER_SESSION = 200;

function outboxFile(): string {
  return join(app.getPath('userData'), 'outbox.json');
}

/** 恢复时清掉重启前遗留的 steering 标记：引擎进程已死，不会再有
 *  user.echo 回显，留着会让条目永久卡在「引导中」无法自动派发。 */
function sanitizeItem(item: QueuedMessage): QueuedMessage {
  const attachments = item.attachments?.filter((p) => !isAbsolute(p) || existsSync(p));
  return {
    id: item.id,
    text: item.text,
    // 附件绝对路径已不存在 → 丢弃附件只留文本（相对路径无法判断，原样保留）。
    ...(attachments?.length ? { attachments } : {}),
    ...(item.selections?.length ? { selections: item.selections } : {}),
  };
}

export function loadOutbox(): Record<string, QueuedMessage[]> {
  try {
    const file = outboxFile();
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, value] of Object.entries(raw)) {
      if (!Array.isArray(value)) continue;
      const items = (value as QueuedMessage[])
        .filter((q) => q && typeof q.id === 'string' && typeof q.text === 'string')
        .slice(0, MAX_ITEMS_PER_SESSION)
        .map(sanitizeItem)
        .filter((q) => q.text.trim().length > 0);
      if (items.length > 0) out[sessionId] = items;
    }
    return out;
  } catch (err) {
    // 损坏文件不阻塞启动：丢弃本次恢复，下次保存时重建。
    log.error('outbox', 'load failed', undefined, err);
    return {};
  }
}

export function saveOutbox(outbox: Record<string, QueuedMessage[]>): void {
  try {
    // 先裁剪到上限，防渲染层异常时写入失控数据。
    const clean: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, items] of Object.entries(outbox)) {
      if (Array.isArray(items) && items.length > 0) clean[sessionId] = items.slice(0, MAX_ITEMS_PER_SESSION);
    }
    const file = outboxFile();
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    log.error('outbox', 'save failed', { count: Object.keys(outbox).length }, err);
  }
}
