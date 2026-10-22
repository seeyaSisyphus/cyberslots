/**
 * skillProposalReceipts — 技能提案「保存回执」的轻量持久化。
 *
 * 只解决一件事：区分「从未保存过」与「保存后目标又被修改」。当前状态仍以
 * 目标文件 hash 为准（`SkillService.proposalStatus`）；回执只提供 `savedAt`
 * 与「这条提案确实保存过」的提示。回执写失败是 best-effort —— 状态查询会
 * 退化为纯 hash 判定，不会把已保存误报成可覆盖。
 *
 * 存储：`userData/skill-proposal-receipts.json`，key = `${sessionId}:${messageId}:${index}`。
 * 上限 2000 条（按 savedAt 保留最新），原子写；加载时逐条校验，坏条目丢弃。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { log } from '../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';

/** 一条保存回执：托管技能记 entryId，发现技能记 targetPath。 */
export interface SkillProposalReceipt {
  entryId?: string;
  targetPath?: string;
  savedAt: number;
}

interface ReceiptsFile {
  version: 1;
  receipts: Record<string, SkillProposalReceipt>;
}

const MAX_RECEIPTS = 2000;
const FILE_NAME = 'skill-proposal-receipts.json';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 回执键：提案在消息库中的稳定定位（不是 toolCallId）。 */
export function skillProposalReceiptKey(sessionId: string, messageId: string, index: number): string {
  return `${sessionId}:${messageId}:${index}`;
}

function isReceipt(v: unknown): v is SkillProposalReceipt {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt)) return false;
  if (r.entryId !== undefined && (typeof r.entryId !== 'string' || !r.entryId)) return false;
  if (r.targetPath !== undefined && (typeof r.targetPath !== 'string' || !r.targetPath)) return false;
  return r.entryId !== undefined || r.targetPath !== undefined;
}

export class SkillProposalReceipts {
  private loaded = false;
  /** 未来版本的 ledger 只读：保留磁盘原文件，不被旧版本整文件覆盖。 */
  private readOnly = false;
  private readonly receipts = new Map<string, SkillProposalReceipt>();

  constructor(private readonly userDataDir: string) {}

  private file(): string {
    return join(this.userDataDir, FILE_NAME);
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const file = this.file();
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ReceiptsFile>;
      if (typeof parsed.version === 'number' && parsed.version > 1) {
        // 未来版本的 ledger 只读：旧代码不得整文件覆盖新格式。
        this.readOnly = true;
        log.warn('extension', 'skill proposal receipts version is newer; keeping file read-only', {
          file,
          version: parsed.version,
        });
        return;
      }
      if (parsed.version !== 1 || !parsed.receipts || typeof parsed.receipts !== 'object') return;
      for (const [key, value] of Object.entries(parsed.receipts)) {
        if (!key || FORBIDDEN_KEYS.has(key) || !isReceipt(value)) continue;
        this.receipts.set(key, value);
      }
    } catch (err) {
      // 损坏/不可读 → 留证后从空开始；不阻塞保存与状态查询。
      retainCorruptCopy(file);
      log.warn('extension', 'skill proposal receipts load failed', { file }, err);
    }
  }

  get(key: string): SkillProposalReceipt | undefined {
    this.load();
    return this.receipts.get(key);
  }

  /** 记录一次成功保存（含 alreadySaved）；写盘失败只告警，保留内存值。 */
  record(key: string, receipt: SkillProposalReceipt): void {
    if (!key || FORBIDDEN_KEYS.has(key)) return;
    this.load();
    this.receipts.set(key, receipt);
    this.prune();
    if (this.readOnly) return;
    try {
      const receipts: Record<string, SkillProposalReceipt> = Object.create(null);
      for (const [k, v] of this.receipts) receipts[k] = v;
      writeJsonAtomicSync(this.file(), { version: 1, receipts } satisfies ReceiptsFile);
    } catch (err) {
      log.warn('extension', 'skill proposal receipts write failed', { key }, err);
    }
  }

  private prune(): void {
    if (this.receipts.size <= MAX_RECEIPTS) return;
    const newest = [...this.receipts.entries()]
      .sort((a, b) => b[1].savedAt - a[1].savedAt)
      .slice(0, MAX_RECEIPTS);
    this.receipts.clear();
    for (const [key, value] of newest) this.receipts.set(key, value);
  }
}
