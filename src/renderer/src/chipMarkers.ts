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

import type { MsgKey } from './i18n';
import { isAnnotationSelection, isTerminalSelection, selectionLineCount, selectionRangeLabel } from './selections';

/** 图片附件判定白名单（png/jpg/gif/webp）——与主进程内联白名单对齐。 */
export const ATTACHMENT_IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;

export type ChipSegment =
  | { type: 'text'; text: string }
  | { type: 'file'; name: string; path: string }
  | { type: 'sel'; id: string; name: string; rangeLabel: string; path: string }
  | { type: 'ann'; id: string; name: string; path: string };

type TFunc = (key: MsgKey, params?: Record<string, string | number>) => string;

/** 把 msg.text 里的魔法贴标记切分为 {文本 / 文件胶囊 / 选区胶囊} 段序列；
 *  只匹配 attachments / selections 里已知的路径，避免误解正文里普通
 *  `name(path)` 样式的括号文本；无任何标记命中时返回 null（调用方原样渲染）。 */
export function splitChipMarkers(
  text: string,
  attachments: string[] | undefined,
  selections: ChatSelection[] | undefined,
  t: TFunc,
): ChipSegment[] | null {
  if (!text) return null;

  type Marker = { marker: string; seg: ChipSegment };
  const markers: Marker[] = [];

  // 文件附件 markers：非图片路径 → `name(path)` 字面量。
  for (const p of attachments ?? []) {
    if (ATTACHMENT_IMAGE_RE.test(p)) continue;
    const name = p.split(/[\\/]/).pop() ?? p;
    markers.push({ marker: `${name}(${p})`, seg: { type: 'file', name, path: p } });
  }
  // 选区引用 markers：复现 Composer insertSelectionChip → serialize 的 `name+rangeLabel(path)` 格式。
    for (const s of selections ?? []) {
      if (isAnnotationSelection(s)) {
        const name = t('annChipLabel', { text: s.instruction });
        markers.push({
          marker: `${name}(${s.url})`,
          seg: { type: 'ann', id: s.id, name, path: s.url },
        });
        continue;
      }
      const isTerm = isTerminalSelection(s);
      const rangeLabel = isTerm ? ` ${t('selLineCount', { n: selectionLineCount(s) })}` : selectionRangeLabel(s);
      const path = isTerm ? s.cwd : s.path;
      markers.push({
        marker: `${s.fileName}${rangeLabel}(${path})`,
        seg: { type: 'sel', id: s.id, name: s.fileName, rangeLabel, path },
      });
    }
  if (!markers.length) return null;

  // 贪心前向扫描，命中 marker 就切分（与气泡渲染原有算法一致）。
  const parts: ChipSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let best: { idx: number; m: Marker } | null = null;
    for (const m of markers) {
      const idx = text.indexOf(m.marker, cursor);
      if (idx >= 0 && (best === null || idx < best.idx)) best = { idx, m };
    }
    if (!best) break;
    if (best.idx > cursor) parts.push({ type: 'text', text: text.slice(cursor, best.idx) });
    parts.push(best.m.seg);
    cursor = best.idx + best.m.marker.length;
  }
  if (cursor === 0) return null; // 无命中 → 调用方原样渲染
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) });
  return parts;
}

/** HTML 文本内容转义（`& < >`）。 */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
