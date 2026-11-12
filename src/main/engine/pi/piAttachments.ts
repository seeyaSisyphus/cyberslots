/**
 * piAttachments — Pi 工具开卡结构化 content 与附件块整理（纯函数，零状态）。
 */

import { L } from '../../i18n';
import { readInlineImageCapped } from '../imageCap';
import type { ToolCardFrame } from '../toolCard';
import { piToolDiff, piToolWriteContent } from './piProtocol';

export function piToolStartContent(
  kind: string,
  args: Record<string, unknown>,
): ToolCardFrame['content'] {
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

export function collectPiImages(attachments?: string[]): {
  blocks: Array<{ type: 'image'; data: string; mimeType: string }>;
  inlined: Set<string>;
} {
  const blocks: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  const inlined = new Set<string>();
  for (const path of attachments ?? []) {
    const img = readInlineImageCapped(path);
    if (img) {
      blocks.push({ type: 'image', data: img.data, mimeType: img.mediaType });
      inlined.add(path);
    }
  }
  return { blocks, inlined };
}

export function formatPiAttachmentNotes(
  attachments: string[] | undefined,
  inlined: ReadonlySet<string>,
): string | undefined {
  const leftover = (attachments ?? []).filter((p) => !inlined.has(p));
  if (leftover.length === 0) return undefined;
  return L(
    `附件（未内联，可用 read 工具读取）：\n${leftover.map((p) => `- ${p}`).join('\n')}`,
    `Attachments (not inlined; readable with the read tool):\n${leftover.map((p) => `- ${p}`).join('\n')}`,
  );
}
