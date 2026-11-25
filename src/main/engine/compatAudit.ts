/**
 * compatAudit — 引擎兼容性审计（优雅降级的"记账"半边）。
 *
 * 各 adapter 在「未知事件 / 被拒方法 / 解析失败」的降级点调用 record()：
 * 用户侧保持静默不打断，维护者侧全量留痕 —— 内存按指纹（engine+kind+detail）
 * 聚合计数供 UI 小黄点/诊断卡展示，原始报文样本落 userData/logs/
 * compat-audit.jsonl（每指纹只落前几条，防高频未知事件刷爆磁盘）。
 * 引擎升级后行为漂移（砍方法/加事件/改格式）由此第一时间可见。
 */

import { app } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { IPC } from '@shared/ipc';
import { log } from '../log/logger';
import type { CompatAuditEntry, CompatAuditKind, CompatAuditSnapshot, EngineId } from '@shared/types';

/** 同一指纹落盘的原始报文样本上限（此后仅内存计数）。 */
const SAMPLE_LOG_LIMIT = 3;
/** 样本报文截断长度（防超长 stdout 噪音撑爆日志行）。 */
const SAMPLE_MAX_CHARS = 2000;
/** 推送节流：高频未知事件按批合并，不逐条打渲染层。 */
const PUSH_THROTTLE_MS = 1500;

/** 审计记录通知（只读快照）——给运行时不变量监视器等消费者订阅用。
 *  `kind` 用宽字符串：KAP 的 `interaction-tombstone-replay-conflict` 等适配叶子审计
 *  在兼容分类之外，`record` 调用点按既有权宜强转，通知面不再强转丢失可判别性。 */
export interface CompatAuditNotification {
  engine: EngineId;
  kind: string;
  detail: string;
  raw?: unknown;
}

export type CompatAuditListener = (entry: CompatAuditNotification) => void;

class CompatAudit {
  private readonly entries = new Map<EngineId, Map<string, CompatAuditEntry>>();
  private readonly listeners = new Set<CompatAuditListener>();
  private target?: Electron.WebContents;
  private pushTimer?: NodeJS.Timeout;
  private logDirReady = false;

  /** 窗口创建/重建时接线推送目标。 */
  attach(target: Electron.WebContents): void {
    this.target = target;
  }

  /**
   * 订阅审计记录（只读、可注销）。监听器异常一律吞掉：审计消费者（不变量监视器）
   * 的故障绝不能反过来打断业务链路，也不能影响其它监听器。
   */
  subscribe(listener: CompatAuditListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 降级点统一入口 — 永不抛错（审计自身故障不能反过来弄崩会话链路）。 */
  record(engine: EngineId, kind: CompatAuditKind, detail: string, raw?: unknown): void {
    try {
      const now = Date.now();
      let byKey = this.entries.get(engine);
      if (!byKey) this.entries.set(engine, (byKey = new Map()));
      const key = `${kind}:${detail}`;
      let entry = byKey.get(key);
      if (!entry) {
        byKey.set(key, (entry = { kind, detail, count: 0, firstTs: now, lastTs: now }));
        log.warn('compat', 'new degradation fingerprint', { engine, kind, detail });
      }
      entry.count += 1;
      entry.lastTs = now;
      if (entry.count <= SAMPLE_LOG_LIMIT) this.appendLog(engine, kind, detail, now, raw);
      this.notify({ engine, kind, detail, raw });
      this.schedulePush();
    } catch {
      /* 审计尽力而为 */
    }
  }

  private notify(notification: CompatAuditNotification): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(notification);
      } catch {
        /* 单个监听器故障不得影响其它消费者，更不得打断 record 调用方。 */
      }
    }
  }

  snapshot(): CompatAuditSnapshot {
    const engines: CompatAuditSnapshot['engines'] = {};
    for (const [engine, byKey] of this.entries) {
      engines[engine] = [...byKey.values()].sort((a, b) => b.lastTs - a.lastTs);
    }
    return { engines, logFile: this.logFile };
  }

  get logFile(): string {
    try {
      const userData = app?.getPath?.('userData');
      return userData ? join(userData, 'logs', 'compat-audit.jsonl') : '';
    } catch {
      return '';
    }
  }

  private appendLog(engine: EngineId, kind: CompatAuditKind, detail: string, ts: number, raw?: unknown): void {
    try {
      const targetFile = this.logFile;
      if (!targetFile) return;
      if (!this.logDirReady) {
        const userData = app?.getPath?.('userData');
        if (!userData) return;
        mkdirSync(join(userData, 'logs'), { recursive: true });
        this.logDirReady = true;
      }
      let sample: string | undefined;
      if (raw !== undefined) {
        sample = typeof raw === 'string' ? raw : JSON.stringify(raw);
        if (sample && sample.length > SAMPLE_MAX_CHARS) sample = sample.slice(0, SAMPLE_MAX_CHARS) + '…';
      }
      appendFileSync(targetFile, JSON.stringify({ ts, engine, kind, detail, sample }) + '\n', 'utf8');
    } catch (err) {
      log.error('compat', 'append audit log failed', undefined, err);
    }
  }

  private schedulePush(): void {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      // isDestroyed=false 但 render frame 已被回收时 send 会抛——审计推送尽力而为。
      try {
        if (this.target && !this.target.isDestroyed()) {
          this.target.send(IPC.compatAudit, this.snapshot());
        }
      } catch {
        /* 帧已失效，本批丢弃 */
      }
    }, PUSH_THROTTLE_MS);
  }
}

/** 进程级单例 — adapter/rpc/EventHub 直接 import 使用，无需穿参。 */
export const compatAudit = new CompatAudit();
