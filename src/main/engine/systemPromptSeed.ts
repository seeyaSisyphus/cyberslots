/**
 * systemPromptSeed — 引擎级系统提示词的纯函数组装（无 electron 依赖，可单测）。
 *  claude/omp/codex 走 buildAdapter 真注入（mergeSystemPrompt）；kimi/opencode/dsh/qoder
 *  无真注入面 → 降级拼进 contextSeed（buildInitialContextSeed，首条用户消息）。
 *  多根工作区认知由每次派发的工作区事实块承载（一次性 seed 首条后即清，会失忆）。
 *  与引擎注入面的对应关系见各引擎适配器（--append-system-prompt /
 *  developer_instructions）与 SessionManager.buildAdapter。
 */

import type { EngineDefaults, EngineId } from '@shared/types';

/** 无真 system prompt 注入面的引擎：engineDefaults.systemPrompt 只能降级拼进
 *  contextSeed（首条用户消息，恢复会话不重复）。claude/omp/codex 有真注入面
 *  （--append-system-prompt / developer_instructions），不在本集合内 — 若误塞
 *  会与真注入双份重复。dsh 经 web API
 *  投递消息、无 system prompt 注入面，同走 contextSeed 降级。pi 亦不在列：
 *  1.4.0 的 RPC 进程吃 `--append-system-prompt`（见 `PiAdapter.buildArgs`），
 *  属真注入面，入集会双份重复。
 *  **omp 亦不入**（与 omp 同通道）：RPC 面同样吃 `--append-system-prompt`
 *  （见 `buildOmpArgs`），属真注入面 —— 入集会双份重复。 */
export const CONTEXT_SEED_SYSTEM_PROMPT_ENGINES: ReadonlySet<EngineId> = new Set(['kimi', 'opencode', 'dsh', 'qoder']);

/** 合并引擎系统提示词与系统工具提示：用户提示词在前（权重最高），工具提示
 *  在后；任一段为空则只保留另一段；两段全空返回 undefined（不注入）。 */
export function mergeSystemPrompt(userPrompt: string | undefined, toolHint: string): string | undefined {
  const parts = [userPrompt?.trim(), toolHint.trim()].filter(Boolean) as string[];
  return parts.length ? parts.join('\n\n') : undefined;
}

/** 新会话初始 contextSeed 组装：（仅无真 system 注入面的引擎）每引擎系统提示词
 *  降级前缀。系统提示词置最前（权重最高）；首条用户消息注入后由 prompt() 清空。
 *  多根工作区认知由每次派发的工作区事实块（workspaceFacts）逐条承载，不再写进
 *  一次性 seed（首条后即清、会失忆，BP-WSF-001）。
 *  claude/omp/codex 有真注入面，不在此拼（防双份重复）。 */
export function buildInitialContextSeed(
  engineDefaults: Partial<Record<EngineId, EngineDefaults>> | undefined,
  engine: EngineId,
): string | undefined {
  const sysPrompt = CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has(engine)
    ? engineDefaults?.[engine]?.systemPrompt?.trim()
    : undefined;
  return sysPrompt;
}
