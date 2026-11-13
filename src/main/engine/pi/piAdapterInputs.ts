/**
 * piAdapterInputs — pi 适配器的三处纯输入映射（P3 第九刀）。
 *
 * 搬出三小段「输入 → 输出」逻辑，都是反复踩过的点：
 *   · `buildPiLaunchArgs`：启动参数。resume 优先于 fork；模型/思考档 trim 后才判断；
 *     **思考档缺省必须是 `max`**（用户口径「默认 max」，Pi 按模型 clamp）；
 *     `--append-system-prompt` 传原文（只在 trim 非空时追加）。
 *   · `piMessageModelSlug`：消息级 `provider/model`，缺任一半才回落到会话模型
 *     （引擎未回报时不能把 `provider/` 当模型名）。
 *   · `piToolStartContent`：开卡正文。execute 只认 `command`；edit 优先 diff 三件套，
 *     其次「写入内容 + path」；两者不全时**宁可不给正文**，不拼半截。
 */
import type { buildToolCard } from '../toolCard';
import { piToolDiff, piToolWriteContent } from './piProtocol';

type PiToolContent = Parameters<typeof buildToolCard>[0]['content'];

export interface PiLaunchArgsInput {
  sessionDir: string;
  modelId?: string;
  effort?: string;
  systemPrompt?: string;
  resumePath?: string;
  forkFrom?: string;
}

export function buildPiLaunchArgs(input: PiLaunchArgsInput): string[] {
  const args = ['--mode', 'rpc', '--session-dir', input.sessionDir];
  if (input.resumePath) args.push('--session', input.resumePath);
  else if (input.forkFrom) args.push('--fork', input.forkFrom);
  const model = input.modelId?.trim();
  if (model) args.push('--model', model);
  // 用户口径「默认 max」：未显式给档位时以 max 起跑（Pi 按模型 clamp）。
  args.push('--thinking', input.effort?.trim() || 'max');
  if (input.systemPrompt?.trim()) args.push('--append-system-prompt', input.systemPrompt);
  return args;
}

export function piMessageModelSlug(
  message: Record<string, unknown>,
  fallbackSlug: string,
): string | undefined {
  const provider = typeof message.provider === 'string' ? message.provider : undefined;
  const model = typeof message.model === 'string' ? message.model : undefined;
  if (provider && model) return `${provider}/${model}`;
  return fallbackSlug || undefined;
}

export function piToolStartContent(
  kind: string,
  args: Record<string, unknown>,
): PiToolContent | undefined {
  if (kind === 'execute') {
    const command = typeof args.command === 'string' ? args.command : undefined;
    return command ? { command } : undefined;
  }
  if (kind === 'edit') {
    const diff = piToolDiff(args);
    const written = piToolWriteContent(args);
    const path = typeof args.path === 'string' ? args.path : undefined;
    if (diff && path) return { diff: { path, oldText: diff.oldText, newText: diff.newText } };
    if (written !== undefined && path) return { diff: { path, newText: written } };
  }
  return undefined;
}
