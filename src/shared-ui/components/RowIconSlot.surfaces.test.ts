/**
 * 契约 511 —— 单行活动项左轴 22px 同轴与流尾指示器 RowIconSlot 居中契约（结构守卫）。
 *
 * 契约正文见 `docs/agents/ui.md` 511。几何前提：行容器 `gap-2`（8px）+ 首个子节点
 * `<RowIconSlot>`（14px 定宽居中）⇒ 图标几何中心恒定落在 x = 7px，文字首字母左缘恒定
 * 落在 x = 14 + 8 = 22px。本文件按「源码结构事实」守卫该前提（像素级几何由
 * `RowIconSlot.test.tsx` 的类名断言与 `mobile/src/pages/SessionPage.workingTail.test.tsx`
 * 的渲染断言兜底）：
 *   1. 每个单行活动项的第一子节点必须是 `<RowIconSlot>` —— 严禁裸放图标；
 *   2. 承载它的行开标签必须带 `gap-2` —— 严禁缩小间距把文字左缘推离 22px；
 *   3. 共享件本身仍是 14px 定宽居中插槽（h-3.5 / w-3.5 / 居中）。
 *
 * 为什么用静态结构而不是渲染断言：jsdom 没有布局引擎，量不出 7px/22px；而逐组件挂载
 * 又只覆盖单端单形态。结构守卫能一次钉住双端全部四个形态（ToolSummary / ThinkingBlock /
 * ToolLine / 流尾 Working…），与既有 DOM 断言互补。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

interface Surface {
  /** 失败信息里点名「哪一端、哪个形态」。 */
  label: string;
  file: string;
  /** 组件函数/行锚点：从它往后找本行的首个 `<RowIconSlot>`，避免命中文件里别的行。 */
  marker: string;
}

/**
 * 契约 511 点名的四类单行活动项 × 双端。
 *
 * 桌面 ToolSummary 的摘要行 chrome 收口在共享内核 `ActivityGroupSummary`（见
 * `MessageList.tsx` 的 ToolSummary 注释），故桌面侧钉内核而不是调用点。
 */
const SURFACES: readonly Surface[] = [
  {
    label: '桌面 ToolSummary',
    file: 'src/renderer/src/components/stream/ActivityGroupSummary.tsx',
    marker: 'export function ActivityGroupSummary<TRow extends SummaryRow>({',
  },
  {
    label: '桌面 ThinkingBlock',
    file: 'src/renderer/src/components/stream/leaves/ThinkingBlock.tsx',
    marker: 'export function ThinkingBlock({',
  },
  {
    label: '桌面 ToolLine',
    file: 'src/renderer/src/components/stream/leaves/ToolLine.tsx',
    marker: 'export function ToolLine({ msg, repeat }',
  },
  {
    label: '桌面流尾 Working…',
    file: 'src/renderer/src/components/MessageList.tsx',
    marker: 'function ActivityIndicator(',
  },
  {
    label: '移动端 ToolSummary',
    file: 'mobile/src/components/ActivityGroup.tsx',
    marker: 'function ToolSummary({',
  },
  {
    label: '移动端 ThinkingBlock',
    file: 'mobile/src/components/activityLeaves.tsx',
    marker: 'export function ThinkingBlock({',
  },
  {
    label: '移动端 ToolLine',
    file: 'mobile/src/components/activityLeaves.tsx',
    marker: 'export function ToolLine({ msg, repeat, children }',
  },
  {
    label: '移动端流尾 Working…',
    file: 'mobile/src/pages/SessionPage.tsx',
    marker: 'data-tail-activity-exit',
  },
];

/** 从锚点往后找首个 `<RowIconSlot>` 的最大跨度：超过即视为「本行已无插槽」，防误认下一个组件。 */
const MAX_SPAN = 3000;

function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

describe('契约 511 · 单行活动项左轴 22px 同轴与 RowIconSlot 居中', () => {
  for (const surface of SURFACES) {
    it(`${surface.label}：首子节点是 RowIconSlot，行容器 gap-2`, () => {
      const src = read(surface.file);
      const markerCount = src.split(surface.marker).length - 1;
      expect(markerCount, `锚点在 ${surface.file} 里必须唯一（组件被改名/搬迁时先更新本守卫）`).toBe(1);

      const markerAt = src.indexOf(surface.marker);
      const slotAt = src.indexOf('<RowIconSlot', markerAt);
      expect(slotAt, `${surface.label}：未找到 <RowIconSlot>，图标被裸放`).toBeGreaterThan(-1);
      expect(
        slotAt - markerAt,
        `${surface.label}：本行 ${MAX_SPAN} 字符内没有 <RowIconSlot>（可能被删除，命中了后面的行）`,
      ).toBeLessThan(MAX_SPAN);

      // 插槽前最近的一个 `<` 必须是本行的开标签：中间不允许再出现别的 JSX 元素（裸图标/多余包裹）。
      const tagStart = src.lastIndexOf('<', slotAt - 1);
      const rowTag = src.slice(tagStart, slotAt);
      expect(rowTag, `${surface.label}：插槽必须是行的第一个子节点（插槽前不得再嵌套元素）`).toMatch(
        /^<(?:button|div)\b/,
      );
      expect(rowTag, `${surface.label}：行容器必须带 gap-2（14px 插槽 + 8px 间距 = 22px 文字左缘）`).toMatch(
        /(?:^|[\s"'])gap-2(?:[\s"']|$)/,
      );
    });
  }

  it('共享件 RowIconSlot 仍是 14px 定宽居中插槽（22px 轴线的前半段）', () => {
    const src = read('src/shared-ui/components/RowIconSlot.tsx');
    for (const token of ['h-3.5', 'w-3.5', 'items-center', 'justify-center', 'shrink-0']) {
      expect(src, `RowIconSlot 基础类名 ${token} 被改写，14px 居中插槽不再成立`).toContain(token);
    }
  });

  it('覆盖双端：桌面 4 个形态 + 移动端 4 个形态（防止静默删条目）', () => {
    expect(SURFACES.filter((s) => s.file.startsWith('src/renderer/'))).toHaveLength(4);
    expect(SURFACES.filter((s) => s.file.startsWith('mobile/'))).toHaveLength(4);
  });
});
