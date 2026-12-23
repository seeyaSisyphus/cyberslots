// @vitest-environment node
/**
 * 会话列内容型弹窗宽度契约（契约 289 补充）。
 *
 * 会话内局部弹窗采用零蒙层纯透明遮罩（避免三栏切片割裂）。代价是：弹窗一旦窄于
 * 正文列（`ChatView` 的 `max-w-3xl` = 768px），底层正文就会从弹窗左右两侧漏出，
 * 干扰弹窗内的 Markdown / 代码 / 文件清单阅读。
 *
 * 判据：承载「读」的内容型弹窗必须统一使用 `COLUMN_DIALOG_WIDTH`（780px ≥ 768px）；
 * 仅「一两句短确认」类微弹窗可以保持紧凑宽度。本测试按在册清单静态扫描源码，
 * 新增内容型弹窗时把文件补进清单即可，禁止再回退到窄宽度。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** 内容型弹窗在册清单：文件 → 说明。 */
const CONTENT_DIALOGS: ReadonlyArray<readonly [string, string]> = [
  ['SkillProposalCard.tsx', '技能提案详情（Markdown / SKILL.md 源码）'],
  ['TowerRail.tsx', 'Tower 收件箱正文'],
  ['GlobalSearchDialog.tsx', '全局搜索结果列表'],
  ['ArchivedView.tsx', '归档会话搜索与列表'],
  ['UndoConfirmDialog.tsx', '回退确认文件清单'],
  ['workspace/SessionWorkspaceDialog.tsx', '会话工作区目录管理'],
  ['WorkspaceDialog.tsx', '工作区新建 / 编辑'],
  ['WorktreeMergePanel.tsx', '合流确认文件清单'],
  ['stream/leaves/PlanDocCard.tsx', '赛马会话预览大窗'],
];

/** 各文件历史上出现过的「窄于正文列」的弹窗宽度，禁止回退。 */
const FORBIDDEN_WIDTHS: Readonly<Record<string, readonly string[]>> = {
  'SkillProposalCard.tsx': ['w-[620px]'],
  'Composer.tsx': ['w-[760px]'],
  'GlobalSearchDialog.tsx': ['w-[768px]'],
  'ArchivedView.tsx': ['w-[600px]'],
  'UndoConfirmDialog.tsx': ['w-[440px]'],
  'workspace/SessionWorkspaceDialog.tsx': ['w-[480px]'],
  'WorkspaceDialog.tsx': ['w-[520px]'],
  'WorktreeMergePanel.tsx': ['w-[520px]'],
};

describe('会话列内容型弹窗宽度契约（契约 289）', () => {
  it('共享宽度令牌 ≥ 正文列 768px，且窄窗口收敛到会话列宽', () => {
    const dialogFrame = readFileSync(fileURLToPath(new URL('DialogFrame.tsx', import.meta.url)), 'utf8');
    const match = /export const COLUMN_DIALOG_WIDTH = '([^']+)'/.exec(dialogFrame);
    expect(match).not.toBeNull();
    const token = match![1];
    expect(token).toContain('w-[780px]');
    expect(token).toContain('max-w-full');
  });

  it.each(CONTENT_DIALOGS)('%s（%s）宽度不小于正文列', (file) => {
    const text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    // 统一走共享令牌；字节预算吃紧的大文件（Composer / MessageItem）允许写字面量 780px。
    expect(/COLUMN_DIALOG_WIDTH|w-\[780px\]/.test(text)).toBe(true);
  });

  it.each(Object.entries(FORBIDDEN_WIDTHS))('%s 不再回退到窄于正文列的旧宽度', (file, widths) => {
    const text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    for (const width of widths) expect(text).not.toContain(width);
  });
});
