/**
 * recordArtifacts — 停录这件事要固化的两份产物：页面骨架大纲 + 网络明细（HAR-lite）。
 *
 * 为什么必须**在停录那一刻**固化：页面骨架与网络缓冲都会在随后的导航/切 tab 中消失，
 * 而「用户复核完再交付」「agent 事后要明细」都发生在这之后。晚一步就永远拿不到。
 *
 * 网络明细分两段落盘，是为了不在用户没勾选时把请求/响应正文写到磁盘：
 *  1. 停录 → `freezeRecordNet` 只把序列化结果**留在内存**（≤60 条，约 1MB 上限）；
 *  2. 用户勾选「附带网络明细」→ `materializeRecordNet` 才写一个 **0600 文件 / 0700 目录**；
 *  3. 丢弃或交付清空 → `resetRecordState` 删文件；24h 后由下一次落盘时的扫描兜底。
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WebNetworkEntry, WebRecordingNetDetails } from '../../shared/webBrowser';
import { buildNetHar } from './netHar';

/** 注入层求值表达式：注入层未就绪时空串（大纲缺省，其余证据照常）。 */
export const PAGE_OUTLINE_EXPR =
  'window.__cyberAnnotate && window.__cyberAnnotate.pageOutline ? window.__cyberAnnotate.pageOutline() : ""';

/** 大纲内存上限（消息侧还会再按 20 行截断）。 */
const OUTLINE_MAX = 1200;
/** 明细临时根目录。 */
export const REC_NET_ROOT = join(tmpdir(), 'cyberslots-rec-net');
/** 明细保留时长（含业务数据，刻意不永久保留）。 */
export const REC_NET_TTL_MS = 24 * 60 * 60 * 1000;

/** 内存态的明细载荷（停录时序列化一次，勾选后才落盘）。 */
export interface RecordNetPayload {
  json: string;
  count: number;
  bytes: number;
}

/** 录制残留的统一复位（起录 / 丢弃 / 交付清空都走它）：清单、停录产物、计时基线。
 *  `keepNet` = 交付确认：明细文件已被消息引用，保留到 TTL，不在这里删。 */
export function resetRecordState(tab: {
  recordSteps?: unknown[];
  recordOutline?: string;
  recordOutlineAt?: number;
  recordNet?: WebRecordingNetDetails;
  recordNetPayload?: RecordNetPayload;
  recordSignals?: unknown[];
  recordPaused?: boolean;
  recordPausedAt?: number;
  recordPausedMs?: number;
}, keepNet = false): void {
  if (tab.recordSteps) tab.recordSteps.length = 0;
  tab.recordOutline = undefined;
  tab.recordOutlineAt = undefined;
  if (tab.recordNet) {
    if (!keepNet) rmSync(tab.recordNet.path, { force: true });
    tab.recordNet = undefined;
  }
  tab.recordNetPayload = undefined;
  if (tab.recordSignals) tab.recordSignals.length = 0;
  tab.recordPaused = false;
  tab.recordPausedAt = 0;
  tab.recordPausedMs = 0;
}

/** 把一次求值结果写入 tab，顺带打上采集时刻 —— 交付时据此判断它属不属于**本轮**录制。 */
export function applyRecordOutline(tab: { recordOutline?: string; recordOutlineAt?: number }, raw: unknown): void {
  const text = typeof raw === 'string' && raw ? raw.slice(0, OUTLINE_MAX) : undefined;
  tab.recordOutline = text;
  tab.recordOutlineAt = text ? Date.now() : undefined;
}

/** 清理超过 TTL 的明细文件（按 mtime，失败静默 —— 清理不该影响主流程）。 */
export function sweepNetFiles(now = Date.now()): void {
  try {
    for (const name of readdirSync(REC_NET_ROOT)) {
      const path = join(REC_NET_ROOT, name);
      // 明细既可能是单文件（net-*.har.json），也可能是 mkdtemp 建的目录；只用
      // {force} 删目录会抛 EISDIR 并被外层 catch 吞掉 —— 整轮清理就此中止，
      // 排在其后的过期文件永不回收（2026-11-12 实测：/tmp 残留旧目录后用例必红）。
      if (now - statSync(path).mtimeMs > REC_NET_TTL_MS) rmSync(path, { recursive: true, force: true });
    }
  } catch { /* 目录不存在 / 占用：下次再清 */ }
}

/** 停录时把明细**序列化到内存**（不落盘）。没有任何请求则不产载荷。 */
export function freezeRecordNet(tab: {
  recordStartedAt: number;
  netLog: WebNetworkEntry[];
  recordNetPayload?: RecordNetPayload;
}): void {
  const now = Date.now();
  const har = buildNetHar(tab.netLog, tab.recordStartedAt || now, now);
  if (har.count) tab.recordNetPayload = { json: har.json, count: har.count, bytes: har.bytes };
}

/** 勾选「附带网络明细」时真正落盘（0600 文件 / 0700 目录），并返回交付用指针。 */
export function materializeRecordNet(tab: {
  recordNet?: WebRecordingNetDetails;
  recordNetPayload?: RecordNetPayload;
}): WebRecordingNetDetails | undefined {
  if (tab.recordNet) return tab.recordNet;
  const payload = tab.recordNetPayload;
  if (!payload) return undefined;
  try {
    mkdirSync(REC_NET_ROOT, { recursive: true, mode: 0o700 });
    sweepNetFiles();
    const dir = mkdtempSync(join(REC_NET_ROOT, 'net-'));
    const name = `net-${Date.now().toString(36)}.har.json`;
    const path = join(dir, name);
    writeFileSync(path, payload.json, { mode: 0o600 });
    tab.recordNet = { path, name, bytes: payload.bytes, entries: payload.count };
    return tab.recordNet;
  } catch {
    return undefined; // 落盘失败：明细缺省，其余证据照常
  }
}
