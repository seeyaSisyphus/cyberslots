/**
 * 用户气泡正文的魔法贴标记切分 —— 与输入框序列化格式（ChipInput）互为正反：
 * 输入框发送时把行内胶囊序列化为 `名(路径)`（选区为 `名#L起-止(路径)`，
 * 终端选区为 `名 N 行(路径)`）写入 msg.text；此处按已知 attachments / selections
 * 把标记原位切回结构化段，供气泡渲染（renderUserTextWithChips）与
 * 「复制提问」打包（buildQuestionCopyHtml 的消费方）共用同一份切分逻辑，
 * 避免两处各自维护 marker 规则漂移。
 *
 * 纯函数（无 DOM / window 依赖）——独立单测见 chipMarkers.test.ts。
 */

import type { ChatSelection } from '@shared/types';
import { escapeHtml } from '@shared/text';
import { FILE_CHIP_IMAGE_RE, fileChipMarker, fileChipName, splitTextByMarkers } from '@shared/fileChips';
import { selectionChipMarker } from '@shared/selectionChips';
import { makeSessionLinkMarker } from '@shared/sessionLinkChips';
import type { SessionLinkDraftItem } from '@shared/sessionLink';

import type { MsgKey } from './i18n';

/** 图片附件判定白名单（png/jpg/gif/webp）——共享 fileChips 单实现的别名 re-export
 *  （MessageItem/chatStore 等既有引用不动；与主进程内联白名单对齐）。 */
export const ATTACHMENT_IMAGE_RE = FILE_CHIP_IMAGE_RE;

export type ChipSegment =
  | { type: 'text'; text: string }
  | { type: 'file'; name: string; path: string; dir?: boolean }
  | { type: 'sel'; id: string; name: string; rangeLabel: string; path: string }
  | { type: 'ann'; id: string; name: string; path: string }
  | { type: 'sessionLink'; id: string; targetSessionId: string; title: string; mode: 'read' | 'dispatch' };

/** 未发送草稿：text 与受控 value 同口径，segments 保留行内位置及原始空白。 */
export interface ChipDraftSnapshot {
  text: string;
  segments: ChipSegment[];
}

type TFunc = (key: MsgKey, params?: Record<string, string | number>) => string;

/** 把 msg.text 里的魔法贴标记切分为 {文本 / 文件胶囊 / 选区胶囊} 段序列；
 *  只匹配 attachments / selections 里已知的路径，避免误解正文里普通
 *  `name(path)` 样式的括号文本；无任何标记命中时返回 null（调用方原样渲染）。 */
export function splitChipMarkers(
  text: string,
  attachments: string[] | undefined,
  selections: ChatSelection[] | undefined,
  t: TFunc,
  sessionLinks?: SessionLinkDraftItem[] | undefined,
): ChipSegment[] | null {
  if (!text) return null;

  type Marker = { marker: string; seg: ChipSegment };
  const markers: Marker[] = [];

  // 文件附件 markers：非图片路径 → `name(path)` 字面量（共享 fileChips 单实现）。
  for (const p of attachments ?? []) {
    if (ATTACHMENT_IMAGE_RE.test(p)) continue;
    markers.push({ marker: fileChipMarker(p), seg: { type: 'file', name: fileChipName(p), path: p } });
  }
  // 选区引用 markers：共享 selectionChips 单实现（`name+rangeLabel(path)` / 批注文案(url)）。
  for (const s of selections ?? []) {
    const ref = selectionChipMarker(s, t);
    markers.push({
      marker: ref.marker,
      seg:
        ref.kind === 'annotation'
          ? { type: 'ann', id: ref.id, name: ref.name, path: ref.path }
          : { type: 'sel', id: ref.id, name: ref.name, rangeLabel: ref.rangeLabel ?? '', path: ref.path },
    });
  }
  // 对话互读/委派 markers：并行使用 `⟦SL:id⟧`（与 selectionChips 完全正交）。
  for (const link of sessionLinks ?? []) {
    markers.push({
      marker: makeSessionLinkMarker(link.id),
      seg: {
        type: 'sessionLink',
        id: link.id,
        targetSessionId: link.targetSessionId,
        title: link.targetTitle || link.targetSessionId,
        mode: link.mode,
      },
    });
  }
  if (!markers.length) return null;

  // 贪心前向扫描（共享 fileChips 单实现，与手机端气泡切分同源）。
  return splitTextByMarkers(text, markers);
}

/** HTML 双引号属性值转义（`& < > " '` 全转，任一种引号包裹的属性都安全）。 */
export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** data URL → Blob（base64 解码，无 fetch —— 不受 CSP connect-src 限制）。 */
export function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('not a data URL');
  const head = dataUrl.slice(0, comma);
  const mime = /^data:([^;,]+)/.exec(head)?.[1] ?? 'application/octet-stream';
  const b64 = dataUrl.slice(comma + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
