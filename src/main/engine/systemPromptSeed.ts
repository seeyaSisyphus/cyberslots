/**
 * systemPromptSeed — 引擎级系统提示词的纯函数组装（无 electron 依赖，可单测）。
 *  claude/omp/codex 走 buildAdapter 真注入（mergeSystemPrompt）；kimi/opencode
 *  无真注入面 → 降级拼进 contextSeed（buildInitialContextSeed，首条用户消息）。
 *  多根工作区提示**只在冻结引擎**（antigravity）生成：其余引擎的多根认知由每次
 *  派发的工作区事实块承载（一次性 seed 首条后即清，会失忆）。
 *  与引擎注入面的对应关系见各引擎适配器（--append-system-prompt /
 *  developer_instructions）与 SessionManager.buildAdapter。
 */

import { isFrozenEngine } from '@shared/engineCapabilities';
import type { EngineDefaults, EngineId } from '@shared/types';

/** 无真 system prompt 注入面的引擎：engineDefaults.systemPrompt 只能降级拼进
 *  contextSeed（首条用户消息，恢复会话不重复）。claude/omp/codex 有真注入面
 *  （--append-system-prompt / developer_instructions），不在本集合内 — 若误塞
 *  会与真注入双份重复。antigravity 明确排除（未接入）。dsh 经 web API
 *  投递消息、无 system prompt 注入面，同走 contextSeed 降级。pi 亦不在列：
 *  1.4.0 的 RPC 进程吃 `--append-system-prompt`（见 `PiAdapter.buildArgs`），
 *  属真注入面，入集会双份重复。
 *  **omp 亦不入**（与 omp 同通道）：RPC 面同样吃 `--append-system-prompt`
 *  （见 `buildOmpArgs`），属真注入面 —— 入集会双份重复。 */
export const CONTEXT_SEED_SYSTEM_PROMPT_ENGINES: ReadonlySet<EngineId> = new Set(['kimi', 'opencode', 'dsh']);

/** 合并引擎系统提示词与系统工具提示：用户提示词在前（权重最高），工具提示
 *  在后；任一段为空则只保留另一段；两段全空返回 undefined（不注入）。 */
export function mergeSystemPrompt(userPrompt: string | undefined, toolHint: string): string | undefined {
  const parts = [userPrompt?.trim(), toolHint.trim()].filter(Boolean) as string[];
  return parts.length ? parts.join('\n\n') : undefined;
}

/** 新会话初始 contextSeed 组装：多根工作区提示（**仅冻结引擎**）+（仅无真 system
 *  注入面的引擎）每引擎系统提示词降级前缀。多根提示移出非冻结引擎 —— 它们由每次
 *  派发的工作区事实块（workspaceFacts）逐条承载，一次性 seed 首条后即清、会失忆
 *  （BP-WSF-001）。冻结引擎（antigravity）保持现状：文案与 roots 输入逐字不变。
 *  系统提示词置最前（权重最高）；首条用户消息注入后由 prompt() 清空。
 *  claude/omp/codex 有真注入面，不在此拼（防双份重复）。 */
export function buildInitialContextSeed(
  workspace: { name?: string; folders: string[] } | undefined,
  engineDefaults: Partial<Record<EngineId, EngineDefaults>> | undefined,
  engine: EngineId,
): string | undefined {
  const base =
    workspace && workspace.folders.length > 1 && isFrozenEngine(engine)
      ? `本会话绑定多根工作区「${workspace.name}」，包含以下根目录（当前工作目录是第一个，其余目录也属于本项目范围，可用绝对路径访问）：\n${workspace.folders.join('\n')}`
      : undefined;
  const sysPrompt = CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has(engine)
    ? engineDefaults?.[engine]?.systemPrompt?.trim()
    : undefined;
  if (!sysPrompt) return base;
  return base ? `${sysPrompt}\n\n${base}` : sysPrompt;
}
