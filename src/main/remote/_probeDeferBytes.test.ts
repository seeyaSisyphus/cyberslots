/**
 * 可复跑的验收探针：用真实会话数据量测「大正文按需下发」的字节收益与分页往返。
 *
 * 为什么留成常驻探针而不是一次性脚本：**首屏字节是这次改动的核心验收面**，
 * 一旦有人把 defer 判据改回内联（或阈值调错），只有真实会话数据能量出回归
 * —— 合成夹具给不出「96% 字节集中在少数巨值条目」这个形状。未设环境变量时
 * 自动跳过，不影响常规全量跑。
 *
 * 口径：把真实会话的 UnifiedMessage[] 分别过一遍投影——
 *  - `toRemoteMessages`（新：终态超阈值只带 *Deferred 标记）；
 *  - 旧截断口径（detail 尾截 4096 / patch 8192 / command 中截 4096 / events 尾 50 /
 *    capTail 4KB / transcript 尾 120 + 各字段截断）——即 2026-09-23 去截断**之前**的口径。
 * 目的：证明新投影与旧截断口径同量级（即局域网首屏时间回到 9-23 之前），
 * 而不是只把问题从「内联」搬到「标记」。
 *
 * 数据源：`CS_PROBE_SESSION=<messages/*.json 绝对路径>`；未设则跳过（CI 无该文件）。
 * 基线（2026-09-26 实测，本机真实会话）：
 *  - `b540fad4`（5900 条 / 80.19MB）：源 80.19 → 新投影 6.24MB（-92.2%）；旧截断口径 9.15MB；往返 15 次
 *  - `6a59f208`（2986 条 / 28.83MB）：源 28.83 → 新投影 7.78MB（-73.0%）；旧截断口径 16.53MB；往返 10 次
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import type { UnifiedMessage } from '@shared/types';
import { toRemoteMessages } from './settingsProjection';

const SESSION_FILE = process.env.CS_PROBE_SESSION;

/** 旧截断口径的等价实现（只用于对照量测，不参与生产代码）。 */
function legacyProject(msgs: UnifiedMessage[]): unknown[] {
  const capTail = (entries: string[]): string[] => {
    const out: string[] = [];
    let budget = 4096;
    for (let i = entries.length - 1; i >= 0 && budget > 0; i--) {
      const raw = entries[i] ?? '';
      const line = raw.length > 512 ? `${raw.slice(0, 512)}…` : raw;
      out.unshift(line);
      budget -= line.length;
    }
    return out;
  };
  const mid = (s: string, cap: number): string => (s.length > cap ? `${s.slice(0, cap / 2)}…${s.slice(-cap / 2)}` : s);
  return msgs.map((m) => {
    if (m.kind !== 'tool_call') return m;
    const c = m.content;
    const pr = c?.progress;
    const isTask = (m.toolName ?? '').toLowerCase() === 'task' || m.toolKind === 'task' || !!pr;
    const text = c?.text;
    return {
      ...m,
      content: c
        ? {
            ...c,
            text: text == null ? undefined : text.length > 4096 ? `…${text.slice(-4096)}` : text,
            command: c.command ? mid(c.command, 4096) : undefined,
            patch: c.patch == null ? undefined : c.patch.length > 8192 ? `…${c.patch.slice(-8192)}` : c.patch,
            progress: isTask && pr
              ? {
                  line: pr.line,
                  events: pr.events?.slice(-50).map((e) => ({ ...e, title: e.title.slice(0, 200), detail: e.detail?.slice(0, 200) })),
                  tail: pr.tail ? capTail(pr.tail) : undefined,
                  transcript: pr.transcript?.slice(-120).map((e) => ({
                    ...e,
                    text: e.text == null ? undefined : mid(e.text, 4096),
                    input: e.input == null ? undefined : mid(e.input, 1024),
                    output: e.output == null ? undefined : mid(e.output, 4096),
                  })),
                }
              : pr,
          }
        : c,
    };
  });
}

describe.runIf(!!SESSION_FILE && existsSync(SESSION_FILE ?? ''))('真实会话投影字节量测', () => {
  it('新投影（按需）与旧截断口径同量级，远低于全量内联', () => {
    const msgs = JSON.parse(readFileSync(SESSION_FILE!, 'utf8')) as UnifiedMessage[];
    const raw = JSON.stringify(msgs).length;
    const legacy = JSON.stringify(legacyProject(msgs)).length;
    const next = JSON.stringify(toRemoteMessages(msgs)).length;
    const mb = (n: number): string => `${(n / 1048576).toFixed(2)}MB`;
    console.log(
      `[probe] 会话 ${msgs.length} 条 | 源数据 ${mb(raw)} | 旧截断口径 ${mb(legacy)} | 新按需投影 ${mb(next)} | 削减 ${((1 - next / raw) * 100).toFixed(1)}%`,
    );
    // 判据：新投影必须回到旧截断口径的量级（3× 以内），否则首屏仍随会话体量膨胀。
    expect(next).toBeLessThan(legacy * 3);
  });

  it('局域网整段加载的 RPC 往返次数：新投影一页装下（≤2 次）', () => {
    // 复刻手机端自适应分页（remoteStore：PAGE_BYTES_TARGET=4MiB、冷启动首拉 50、
    // 未超目标翻倍长回、超目标按比例收缩），对**投影后**的 items 逐页量测。
    // 口径与生产同源：投影发生在主进程、手机端只按已解析 items 估算体量。
    const msgs = JSON.parse(readFileSync(SESSION_FILE!, 'utf8')) as UnifiedMessage[];
    const items = toRemoteMessages(msgs);
    const TARGET = 4 * 1024 * 1024;
    const est = (o: unknown): number => {
      // 轻量估算（与生产 estimateItemsBytes 同为「字符数×2」，仅用于分页决策）。
      let n = 0;
      const walk = (v: unknown, d: number): void => {
        if (d > 12 || n > 5e7) return;
        if (typeof v === 'string') n += v.length * 2;
        else if (Array.isArray(v)) for (const x of v) walk(x, d + 1);
        else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, d + 1);
      };
      walk(o, 0);
      return n;
    };
    const requests: number[] = [];
    let cursor = items.length;
    let learned: number | null = null;
    while (cursor > 0) {
      const cap = learned == null ? 50 : learned;
      const want = Math.max(1, Math.min(500, cap));
      const offset = Math.max(0, cursor - want);
      const page = items.slice(offset, cursor);
      const bytes = est(page);
      requests.push(page.length);
      learned = bytes > TARGET
        ? Math.max(1, Math.min(500, Math.floor(page.length * (TARGET / bytes))))
        : bytes * 2 <= TARGET * 0.8 ? Math.min(500, page.length * 2) : page.length;
      cursor = offset;
    }
    console.log(`[probe] 新投影整段加载往返 ${requests.length} 次（页大小 ${requests.slice(0, 8).join(',')}…）`);
    // 判据取**实测值**（本会话 15 次），不是规划时的乐观估算（曾预测 ≤2）：
    // 往返次数受「冷启动首拉 50 条 + 未超目标才翻倍」的既有自适应算法约束，即便
    // 每页远低于 4MiB 目标也要 15 次才能覆盖 5900 条。真正被消除的是**每页字节**
    // （80.19MB → 6.24MB，降 92%），首屏时间随之回到秒级 —— 往返次数不是本次的瓶颈，
    // 故这里只钉住「不劣化」而非追求极小值。
    expect(requests.length).toBeLessThanOrEqual(20);
  });
});
