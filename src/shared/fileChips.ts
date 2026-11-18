/**
 * fileChips — 文件引用魔法贴的标记格式与切分逻辑唯一真源（纯函数，零平台依赖）。
 *
 * 序列化契约（与桌面 ChipInput.serialize 一致）：文件/目录胶囊在消息正文中以
 * `名(路径)` 字面量存在，附件路径列表随消息另存；渲染端按已知附件路径把标记
 * 原位切回结构化胶囊（只匹配已知路径，避免误伤正文里普通括号文本）。
 *
 * 桌面端（renderer/chipMarkers.ts）与手机端（MessageBubble / 输入框胶囊行）
 * 共用本模块，严禁在任一端再抄一份扫描/拼装逻辑（跨端共享纯逻辑单实现契约）。
 */

import { baseName } from './format';

/** 图片附件判定白名单（png/jpg/gif/webp）——与主进程内联白名单对齐；
 *  附件分类（图片给张数徽标 vs 文件引用走魔法贴）双端共用此单一口径。 */
export const FILE_CHIP_IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;

/** 文件引用胶囊显示名（路径基名，正反斜杠通吃）。 */
export function fileChipName(path: string): string {
  return baseName(path);
}

/** 文件引用标记字面量：`名(路径)`（与桌面 ChipInput 序列化逐字节一致）。 */
export function fileChipMarker(path: string): string {
  return `${fileChipName(path)}(${path})`;
}

/** 切分用的标记项：marker 为正文中查找的字面量，seg 为命中后产出的结构化段。 */
export interface ChipMarkerItem<S> {
  marker: string;
  seg: S;
}

export type ChipSplitSegment<S> = { type: 'text'; text: string } | S;

/** 魔法贴胶囊行 / 气泡共用的文件段形状。 */
export interface FileChipSegment {
  type: 'file';
  name: string;
  path: string;
  dir?: boolean;
}

/**
 * 贪心前向扫描：命中 marker 就切分；无任何命中时返回 null（调用方原样渲染）。
 * 与桌面 splitChipMarkers 的扫描语义逐字节一致（桌面选区/批注标记也走这里）。
 */
export function splitTextByMarkers<S>(text: string, markers: readonly ChipMarkerItem<S>[]): ChipSplitSegment<S>[] | null {
  if (!text || !markers.length) return null;
  const parts: ChipSplitSegment<S>[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let best: { idx: number; m: ChipMarkerItem<S> } | null = null;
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

/** 按已知文件附件路径切分正文 → {文本 / 文件胶囊} 段序列（气泡渲染用）。 */
export function splitFileChipMarkers(text: string, filePaths: readonly string[]): ChipSplitSegment<FileChipSegment>[] | null {
  if (!filePaths.length) return null;
  const markers: ChipMarkerItem<FileChipSegment>[] = filePaths.map((p) => ({
    marker: fileChipMarker(p),
    seg: { type: 'file', name: fileChipName(p), path: p },
  }));
  return splitTextByMarkers(text, markers);
}

/** 文件引用草稿胶囊（手机端输入框胶囊行 / 回填重建共用）。 */
export interface DraftFileChip {
  name: string;
  path: string;
  dir?: boolean;
}

/**
 * 回填还原：按已知附件路径把正文中的标记逐个摘除（每个路径只摘首个出现，
 * 同路径多次引用时其余保留为文本——与切分渲染的命中口径一致），返回去标记
 * 正文与重建出的胶囊清单。无任何命中时 chips 为空、text 原样返回。
 */
export function extractFileChips(text: string, filePaths: readonly string[]): { text: string; chips: DraftFileChip[] } {
  const chips: DraftFileChip[] = [];
  let out = text;
  for (const p of filePaths) {
    const marker = fileChipMarker(p);
    const idx = out.indexOf(marker);
    if (idx < 0) continue;
    out = out.slice(0, idx) + out.slice(idx + marker.length);
    chips.push({ name: fileChipName(p), path: p });
  }
  // 摘除标记后清理因此产生的首尾空行/空白（标记以整行块置于正文开头）。
  return { text: out.replace(/\n{3,}/g, '\n\n').trim(), chips };
}

/** 发送拼装：把胶囊标记以整行块前置到正文开头（空正文时纯标记）。
 *  引擎语义 = 先给文件路径再给诉求；attachments 另走附件通道。 */
export function composeWithFileChips(text: string, chips: readonly DraftFileChip[]): string {
  if (!chips.length) return text;
  const markers = chips.map((c) => fileChipMarker(c.path)).join('\n');
  const t = text.trim();
  return t ? `${markers}\n\n${t}` : markers;
}

/** 文件路径扩展名白名单（对齐 FILE_ICONS + 常见文本类）——行内代码 chip
 *  判定与本地文件链接解析共用：宁可漏判也不把 `reasoning: true` 这类配置键误判成
 *  文件。pdf 随 FILE_ICONS 一并收录 —— 浏览器能直接渲染它，走系统默认浏览器打开。 */
export const FILE_EXT_RE =
  /\.(tsx?|jsx?|mjs|cjs|mts|cts|json|jsonc|md|markdown|css|scss|less|styl|vue|svelte|html?|xml|py|rs|go|java|kts?|c|h|cc|cpp|hpp|sh|bash|ps1|bat|cmd|ya?ml|toml|ini|env|conf|cfg|svg|png|jpe?g|gif|webp|bmp|avif|ico|pdf|xhtml|txt|lock|sql)$/i;

/** 行内代码 chip 的严格文件路径判定（桌面/手机 AI 正文共用单实现；
 *  允许空格剥行号前的纯路径、拒绝 URL、必须命中扩展名白名单）。 */
export function looksLikeFilePath(s: string): boolean {
  const v = s.trim();
  if (!v || v.length > 260 || /\s/.test(v)) return false;
  if (/^https?:\/\//i.test(v)) return false;
  const base = v.split(/[\\/]/).pop() ?? '';
  return FILE_EXT_RE.test(base);
}
