/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import { SystemMessageItem } from './SystemMessageItem';

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(msg: Extract<UnifiedMessage, { kind: 'system' }>): Promise<HTMLDivElement> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<SystemMessageItem msg={msg} />);
  });
  return host;
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
});

describe('SystemMessageItem（桌面端系统公告单行 + ⓘ 渐进式披露）', () => {
  it('合流回源公告带 detail 时单行显示主文案并挂载 ⓘ 触发钮', async () => {
    const el = await mount({
      kind: 'system',
      id: 'm-1',
      turnId: -1,
      text: '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。',
      detail: '工作目录已切回源仓库，Oh My Pi 会话已在新目录原生接续：\n• 完整迁移 2 轮（53 次工具调用、0 张图片），由引擎原生解析。',
      createdAt: 1,
    });
    expect(el.textContent).toContain('✅ 隔离区改动已合并回源仓库');
    expect(el.textContent).not.toContain('完整迁移 2 轮');
    const infoBtn = el.querySelector('[data-action="system-note-detail"]');
    expect(infoBtn).not.toBeNull();
    expect(infoBtn?.getAttribute('aria-label')).toBe('上下文详情');
  });

  it('无 detail 的普通系统消息不渲染 ⓘ 按钮', async () => {
    const el = await mount({
      kind: 'system',
      id: 'm-2',
      turnId: -1,
      text: '🎯 Goal「对齐引擎行」执行完成 · 用时 18s',
      createdAt: 2,
    });
    expect(el.textContent).toContain('🎯 Goal');
    expect(el.querySelector('[data-action="system-note-detail"]')).toBeNull();
  });

  it('★ 历史遗留 7 行重播灰字自动收敛为单行摘要并挂载 ⓘ 按钮', async () => {
    const el = await mount({
      kind: 'system',
      id: 'm-legacy',
      turnId: -1,
      text:
        '⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续，并把本地历史重播为上下文：' +
        '2/2 轮完整带上（提问与回答原文、0 条子代理结论、最近 53 条工具输出原文）（预算 524288 字符）。' +
        '磁盘上的文件是当前真实状态、不受影响；若回答显得「失忆」，缺的是早期工具输出的原文，可在本机重新查看或让它重新读取文件。',
      createdAt: 3,
    });
    expect(el.textContent).toContain('⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（2/2 轮历史已重播）');
    expect(el.textContent).not.toContain('磁盘上的文件是当前真实状态');
    expect(el.querySelector('[data-action="system-note-detail"]')).not.toBeNull();
  });
});
