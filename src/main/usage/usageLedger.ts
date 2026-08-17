/**
 * UsageLedger — 已删除会话的用量台账。
 *
 * 会话删除时，SessionManager 把该会话消息文件里抽取的 turn_end 用量行
 * （UsageRow）沉淀到独立的台账文件（默认 userData/usage-ledger.json），
 * usageStats 聚合时叠加台账 —— 删除会话不再抹掉已发生的 token/请求消耗，
 * 归档/删除统一保留统计（归档会话仍留在 sessions 内、消息文件仍在，走
 * 原有聚合路径）。
 *
 * 追加语义：append 串行化（读-改-写整文件，防并发删除丢失更新），同名
 * sessionId 覆盖式去重（幂等）；rows 为空时 no-op。entries() 带 mtime
 * 缓存，台账写入后自动失效。文件损坏时按空表对待并告警（不阻塞删除）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { rename as renameAsync, writeFile as writeFileAsync } from 'node:fs/promises';

import type { EngineId } from '@shared/types';
import { log } from '../log/logger';

/** 从消息文件抽取的单回合用量行（turn_end 折叠）。 */
export interface UsageRow {
  ts: number;
  /** 回合内真实 API 调用次数；无逐调用信号（omp/老数据）按 1 回合兜底。 */
  calls: number;
  input: number;
  output: number;
  cached: number;
  /** 请求上下文长度（tokens；用于按上下文分档计费）。缺省 = 引擎未上报。 */
  contextUsed?: number;
  /** 模型名（turn_end 快照 modelId，回退会话 meta.modelId；空 = 引擎默认）。 */
  model: string;
}

/** 台账条目：一个已删除会话的全部用量行（附引擎供筛选）。 */
export interface UsageLedgerEntry {
  sessionId: string;
  engine: EngineId;
  rows: UsageRow[];
}

export class UsageLedger {
  /** 台账异步写串行链：读-改-写整文件，防并发删除丢失更新。 */
  private writeChain: Promise<void> = Promise.resolve();
  private cache: { mtimeMs: number; entries: UsageLedgerEntry[] } | null = null;

  constructor(private readonly file: string) {}

  /** 追加（或覆盖同名会话）一个已删除会话的用量行；rows 为空时 no-op。 */
  append(sessionId: string, engine: EngineId, rows: UsageRow[]): Promise<void> {
    if (rows.length === 0) return Promise.resolve();
    const file = this.file;
    const run = async (): Promise<void> => {
      try {
        let entries = this.readEntries(file);
        // 幂等：同名会话去重（异常重试/重复删除不双计）。
        entries = entries.filter((e) => e.sessionId !== sessionId);
        entries.push({ sessionId, engine, rows });
        const tmp = `${file}.tmp`;
        await writeFileAsync(tmp, JSON.stringify(entries), 'utf8');
        await renameAsync(tmp, file);
        this.cache = null;
        log.info('session', 'usage ledger appended', { sessionId, rows: rows.length, entries: entries.length });
      } catch (err) {
        log.error('session', 'usage ledger append failed', { sessionId, rows: rows.length }, err);
      }
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  /** 全部台账条目（mtime 命中复用缓存；文件缺失/损坏按空表对待）。 */
  entries(): UsageLedgerEntry[] {
    const file = this.file;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      return [];
    }
    if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.entries;
    const entries = this.readEntries(file);
    this.cache = { mtimeMs, entries };
    return entries;
  }

  /** 等待在途写入完成（app 退出前 flush，防丢尾部沉淀）。 */
  flush(): Promise<void> {
    return this.writeChain;
  }

  private readEntries(file: string): UsageLedgerEntry[] {
    try {
      if (!existsSync(file)) return [];
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return Array.isArray(raw) ? (raw as UsageLedgerEntry[]) : [];
    } catch (err) {
      log.warn('session', 'usage ledger read failed, treated as empty', { file }, err);
      return [];
    }
  }
}
