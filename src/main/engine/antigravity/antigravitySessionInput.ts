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
import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk';

import { L } from '../../i18n';
import { readInlineImageCapped } from '../imageCap';
import { antigravityVersionAtLeast } from './resolveAntigravity';

/** agy 1.5.27+ ACP prompt 嵌入式资源体积上限（实测 20MB 门槛，超出 JSON-RPC 返回 -32602）。 */
export const MAX_INLINE_ANTIGRAVITY_PDF_BYTES = 20 * 1024 * 1024;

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

export type InlinePdfReader = (path: string) => { data: string } | undefined;

export function hasAntigravityNativePdfAttachment(
  attachments: readonly string[] | undefined,
  nativeExtensions: ReadonlySet<string>,
): boolean {
  if (!attachments?.length || !nativeExtensions.has('.pdf')) return false;
  return attachments.some((p) => extname(p).toLowerCase() === '.pdf');
}

export function reconcileAntigravityNativePdfDocs(
  target: Set<string>,
  input: {
    started: boolean;
    nativeAudioPrompt: boolean;
    cliVersion?: string;
  },
): void {
  const supported = !input.started
    ? (input.cliVersion ? antigravityVersionAtLeast(input.cliVersion, '1.5.27') : true)
    : input.nativeAudioPrompt || (input.cliVersion ? antigravityVersionAtLeast(input.cliVersion, '1.5.27') : false);
  if (supported) target.add('.pdf');
  else target.delete('.pdf');
}

/** 异步读取不超过 20MB 上限的原生 PDF base64；超限/不可读返回 undefined 退回 `resource_link`。 */
export async function readInlinePdf(
  path: string,
  maxBytes: number = MAX_INLINE_ANTIGRAVITY_PDF_BYTES,
): Promise<{ data: string } | undefined> {
  if (extname(path).toLowerCase() !== '.pdf') return undefined;
  try {
    const size = (await stat(path)).size;
    if (!Number.isFinite(size) || size <= 0 || size > maxBytes) return undefined;
    return { data: (await readFile(path)).toString('base64') };
  } catch {
    return undefined;
  }
}

/** 异步预加载全部符合上限的 `.pdf` 附件，使 `buildPromptBlocks` 保持同步无额外微任务让渡。 */
export async function preloadAntigravityNativePdfs(
  attachments: readonly string[],
  maxBytes: number = MAX_INLINE_ANTIGRAVITY_PDF_BYTES,
): Promise<ReadonlyMap<string, { data: string }>> {
  const loaded = new Map<string, { data: string }>();
  for (const path of attachments) {
    if (extname(path).toLowerCase() !== '.pdf' || loaded.has(path)) continue;
    const pdf = await readInlinePdf(path, maxBytes);
    if (pdf) loaded.set(path, pdf);
  }
  return loaded;
}

export function buildPromptBlocks(
  input: {
    text: string;
    attachments?: string[];
    /** 是否把 `.pdf` 编码为 ACP 原生嵌入式 `resource` 块（agy >= 1.5.27）。 */
    allowNativePdf?: boolean;
    /** 预先异步加载好的 `.pdf` 内容映射。 */
    preloadedPdfs?: ReadonlyMap<string, { data: string }>;
    /** 测试注入：图片读取（默认走真实 `readInlineImageCapped`）。 */
    readImage?: InlineImageReader;
    /** 测试注入：同步 PDF base64 读取（默认查 `preloadedPdfs`）。 */
    readPdf?: InlinePdfReader;
  },
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (input.text.trim()) blocks.push({ type: 'text', text: input.text });
  const readImage = input.readImage ?? readInlineImageCapped;
  const readPdf: InlinePdfReader = input.readPdf ?? ((p) => input.preloadedPdfs?.get(p));
  for (const path of input.attachments ?? []) {
    const image = readImage(path);
    if (image) {
      blocks.push({ type: 'image', data: image.data, mimeType: image.mediaType });
      continue;
    }
    if (input.allowNativePdf && extname(path).toLowerCase() === '.pdf') {
      const pdf = readPdf(path);
      if (pdf) {
        blocks.push({
          type: 'resource',
          resource: { uri: pathToFileURL(path).href, mimeType: 'application/pdf', blob: pdf.data },
        });
        continue;
      }
    }
    blocks.push({ type: 'resource_link', uri: pathToFileURL(path).href, name: basename(path) });
  }
  if (!blocks.length) {
    throw new Error(L('不能向 Antigravity 发送空内容', 'Cannot send an empty prompt to Antigravity'));
  }
  return blocks;
}
