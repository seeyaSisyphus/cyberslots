/**
 * outbox — 排队待发消息持久化与 OutboxStore 重导出。
 *
 * `userData/outbox.json` 由主进程 `OutboxStore` 独占维护；本模块保留 `loadOutbox` /
 * `saveOutbox` 同步 helper 供数据目录迁移/退出计数/兼容测试使用，底层统一走原子写。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { QueuedMessage } from '@shared/types';

import { log } from './log/logger';
import { sanitizeOutboxRecord } from './outbox/OutboxStore';
import { MAX_OUTBOX_PER_SESSION } from './outbox/types';
import { reportPersistError, writeJsonAtomicSync } from './util/atomicFile';

export { OutboxStore } from './outbox/OutboxStore';
export {
  MAX_OUTBOX_PER_SESSION,
  type OutboxChangeListener,
  type OutboxEnqueueInput,
  type OutboxMessage,
  type OutboxMoveDirection,
  type OutboxStoreOptions,
} from './outbox/types';

function outboxFile(): string {
  return join(app.getPath('userData'), 'outbox.json');
}

export function loadOutbox(): Record<string, QueuedMessage[]> {
  try {
    const file = outboxFile();
    if (!existsSync(file)) return {};
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const sanitized = sanitizeOutboxRecord(parsed, {
      maxPerSession: MAX_OUTBOX_PER_SESSION,
      stripTransientSteer: true,
      now: () => Date.now(),
      newId: () => '',
    });
    const result: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, list] of sanitized) {
      result[sessionId] = list.map((item) => {
        if (item.commandId === '') {
          const { commandId: _drop, ...rest } = item;
          return rest;
        }
        return item;
      });
    }
    return result;
  } catch (err) {
    log.error('outbox', 'load failed', undefined, err);
    return {};
  }
}

export function saveOutbox(outbox: Record<string, QueuedMessage[]>): void {
  const file = outboxFile();
  try {
    const clean: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, items] of Object.entries(outbox)) {
      if (Array.isArray(items) && items.length > 0) clean[sessionId] = items.slice(0, MAX_OUTBOX_PER_SESSION);
    }
    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomicSync(file, clean);
  } catch (err) {
    reportPersistError('outbox', file, err);
  }
}
