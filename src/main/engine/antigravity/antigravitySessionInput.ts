/**
 * antigravitySessionInput — 会话入参构造（P3 第六刀）。
 *
 * 两段纯构造从 `AntigravityAdapter` 搬出：
 *   · `buildSessionParams`：`session/new` / `session/load` 的公共参数（cwd / MCP /
 *     additionalDirectories / systemPrompt 注入）。`_meta` 只在「初始化 prompt + 配置了
 *     systemPrompt」时出现 —— 多写的 `_meta` 会让引擎把首轮当「带附加指令」，行为分叉。
 *   · `buildPromptBlocks`：把正文 + 附件转成 ACP `ContentBlock[]`（图片内联、非图片降级
 *     `resource_link`，空内容直接抛错）。
 *
 * 图片读取以参数注入（默认 `readInlineImageCapped`）：这样单测能精确控制「压得下 / 压不下」
 * 两条分支，不必造真实大图。
 */
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk';

import { L } from '../../i18n';
import { readInlineImageCapped } from '../imageCap';

export interface SessionParamsInput {
  cwd: string;
  mcpServers?: McpServer[];
  extraDirs?: string[];
  systemPrompt?: string;
}

export interface AntigravitySessionParams {
  cwd: string;
  mcpServers: McpServer[];
  additionalDirectories?: string[];
  _meta?: { antigravity: { systemPrompt: { append: string } } };
}

export function buildSessionParams(
  input: SessionParamsInput,
  initializeSystemPrompt: boolean,
): AntigravitySessionParams {
  const systemPrompt = input.systemPrompt?.trim();
  return {
    cwd: input.cwd,
    mcpServers: input.mcpServers ?? [],
    ...(input.extraDirs?.length ? { additionalDirectories: input.extraDirs } : {}),
    ...(initializeSystemPrompt && systemPrompt
      ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } }
      : {}),
  };
}

export type InlineImageReader = (
  path: string,
) => { data: string; mediaType: string } | undefined;

export function buildPromptBlocks(
  input: {
    text: string;
    attachments?: string[];
    /** 测试注入：图片读取（默认走真实 `readInlineImageCapped`）。 */
    readImage?: InlineImageReader;
  },
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (input.text.trim()) blocks.push({ type: 'text', text: input.text });
  const readImage = input.readImage ?? readInlineImageCapped;
  for (const path of input.attachments ?? []) {
    const image = readImage(path);
    if (image) blocks.push({ type: 'image', data: image.data, mimeType: image.mediaType });
    else blocks.push({ type: 'resource_link', uri: pathToFileURL(path).href, name: basename(path) });
  }
  if (!blocks.length) {
    throw new Error(L('不能向 Antigravity 发送空内容', 'Cannot send an empty prompt to Antigravity'));
  }
  return blocks;
}
