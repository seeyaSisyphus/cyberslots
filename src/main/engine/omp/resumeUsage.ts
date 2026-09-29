/**
 * resumeUsage — omp 会话 **resume 后的用量种子补拉**（唯一实现）。
 *
 * ## 为什么需要它
 *
 * ContextRing 的唯一数据源是 `usage.update` 事件，而 omp ACP 在
 * resume/bootstrap 时**不推** `usage_update`（源码实证：
 * oh-my-pi `packages/coding-agent/src/modes/acp/acp-agent.ts`
 * `#emitBootstrapUpdates`）——恢复既有会话后要等首个回合结束才显示占用。
 * 但 omp 会话 JSONL 里**每条 assistant 消息都持久化了 provider 用量锚点**
 * （`usage` 三桶 + `contextSnapshot.promptTokens`），恢复时从会话文件尾部
 * 倒扫最后一条锚点，即可免跑回合补一帧真实水位。
 *
 * ## 口径（与引擎同源，逐条标注出处）
 *
 *   · 锚点判据 = oh-my-pi `packages/agent/src/compaction/transcript-tokens.ts`
 *     的 `isTranscriptUsageAnchor`：`type:"message"` + `role==="assistant"` +
 *     `stopReason` 非 aborted/error + `usage` 含上下文口径
 *     （`hasContextTokenUsage`：`contextTokens > 0 || input+cacheRead+cacheWrite > 0`）；
 *   · used = `contextSnapshot.promptTokens ?? usage.contextTokens ??
 *     (input + cacheRead + cacheWrite)`，与 `session-stats.ts` 的
 *     `correctedPromptTokens` 同口径（含 `historyRewriteTokensRemoved` 扣除）。
 *
 * ## 边界
 *
 * 文件定位复用既有实现：`ompSessionsRoot`（`./ompHome`，布局分支单一真源）+
 * `ompSessionSlug`（`../codec/ompCodec`，cwd→目录编码单一实现）；文件名按
 * `_<sessionId>.jsonl` 后缀认（时间戳前缀只有引擎知道，与 `ompSubagentRoot`
 * 同款策略）。尾部窗口 512KB，找不到锚点扩大一次到 4MB，仍无则放弃 ——
 * 病态大文件绝不整读。一切失败（目录缺失/读失败/无锚点/坏行）返回
 * `undefined` 由调用方静默降级，绝不抛。
 */

import { readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ompSessionSlug } from '../codec/ompCodec';
import { ompSessionsRoot } from './ompHome';
import { readRange, statSafe } from './subagentUsage';

/** 尾部倒扫窗口：先 512KB（覆盖绝大多数会话的末条锚点），找不到扩大一次到 4MB。 */
const TAIL_WINDOW_BYTES = 512 * 1024;
const TAIL_WINDOW_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 定位既有引擎会话的 JSONL 文件（`<sessionsRoot>/<slug(cwd)>/<stamp>_<id>.jsonl`）。
 * 目录/文件缺失返回 `undefined`（调用方下次再试，绝不缓存否定结果）。
 */
export function ompSessionFileFor(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!sessionId || !cwd) return undefined;
  const dir = join(ompSessionsRoot(env), ompSessionSlug(cwd, homedir(), tmpdir()));
  const suffix = `_${sessionId}.jsonl`;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(suffix)) return join(dir, entry.name);
  }
  return undefined;
}

/** 非负有限数（其余一律 0）—— 与 `usageSampleFromLine` 的 num 同口径。 */
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * 解析一行 JSONL → 该 assistant 锚点的上下文占用（used tokens）；
 * 非锚点行（非 message / 非 assistant / aborted/error / 无上下文口径 / 坏行）
 * 返回 `undefined`。纯函数，单测直取。
 */
export function resumeUsageAnchorFromLine(line: string): number | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined; // 截断/损坏行：丢这一行，绝不让整份扫描失败
  }
  if (entry.type !== 'message') return undefined;
  const message = entry.message as Record<string, unknown> | undefined;
  if (!message || message.role !== 'assistant') return undefined;
  if (message.stopReason === 'aborted' || message.stopReason === 'error') return undefined;
  const usage = message.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return undefined;
  // 锚点有效性 = hasContextTokenUsage 同判据：usage 必须携带上下文口径
  //（aborted/error 之外的零用量行 = 请求被拒/未上行，不能当水位）。
  const contextTokens = num(usage.contextTokens);
  const promptSum = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
  if (contextTokens <= 0 && promptSum <= 0) return undefined;
  // used 取值 = session-stats.ts correctedPromptTokens 同口径：
  // contextSnapshot.promptTokens（含 historyRewrite 扣除）优先，其次
  // provider 显式上报的 contextTokens，最后 input+cacheRead+cacheWrite 三桶和。
  const snapshot = message.contextSnapshot as Record<string, unknown> | undefined;
  const snapPrompt = snapshot?.promptTokens;
  if (typeof snapPrompt === 'number' && Number.isFinite(snapPrompt)) {
    return Math.max(0, snapPrompt - num(snapshot?.historyRewriteTokensRemoved));
  }
  if (typeof usage.contextTokens === 'number' && Number.isFinite(usage.contextTokens)) {
    return Math.max(0, usage.contextTokens);
  }
  return promptSum;
}

/**
 * 从会话文件尾部倒扫最后一条用量锚点。先读尾部 512KB 窗口，找不到锚点
 * 扩大一次到 4MB，仍无则放弃（返回 `undefined`）。文件读失败视同无锚点。
 */
export function readResumeUsageSeed(path: string): number | undefined {
  const stat = statSafe(path);
  if (!stat || stat.size <= 0) return undefined;
  for (const windowBytes of [TAIL_WINDOW_BYTES, TAIL_WINDOW_MAX_BYTES]) {
    const from = Math.max(0, stat.size - windowBytes);
    const chunk = readRange(path, from, stat.size);
    if (!chunk) return undefined;
    // 窗口起点落在某行中段：丢掉首个换行前的残段（JSONL 追加写，残段不是完整行）。
    let body = chunk.text;
    if (from > 0) {
      const nl = body.indexOf('\n');
      body = nl >= 0 ? body.slice(nl + 1) : '';
    }
    const lines = body.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const used = resumeUsageAnchorFromLine(lines[i]!);
      if (used !== undefined) return used;
    }
    if (from === 0) return undefined; // 已扫全文件
  }
  return undefined;
}
