/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';
import { MessageBubble } from './MessageBubble';

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(msg: RemoteMessage): Promise<HTMLDivElement> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<MessageBubble msg={msg} />);
  });
  return host;
}

beforeEach(() => {
  useI18nStore.getState().setLocale('zh');
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  document.body.innerHTML = '';
});

describe('MessageBubble system 详情渐进式披露（移动端）', () => {
  it('合流回源公告带 detail：正文不刷多行明细，点击 ⓘ 弹出 ConfirmDialog 展示完整账目', async () => {
    const el = await mount({
      kind: 'system',
      id: 'sys-merge',
      turnId: -1,
      text: '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。',
      detail: '工作目录已切回源仓库，Oh My Pi 会话已在新目录原生接续：\n• 完整迁移 2 轮（53 次工具调用、0 张图片），由引擎原生解析。',
      createdAt: 1,
    });
    expect(el.textContent).toContain('✅ 隔离区改动已合并回源仓库');
    expect(document.body.textContent).not.toContain('完整迁移 2 轮');

    const btn = el.querySelector<HTMLButtonElement>('button[data-action="system-note-detail"]');
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
    });
    expect(document.body.textContent).toContain('上下文详情');
    expect(document.body.textContent).toContain('完整迁移 2 轮（53 次工具调用、0 张图片）');
  });

  it('★ 历史遗留 7 行重播灰字：自动收敛为单行并可通过 ⓘ 查看原始统计', async () => {
    const el = await mount({
      kind: 'system',
      id: 'sys-legacy',
      turnId: -1,
      text:
        '⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续，并把本地历史重播为上下文：' +
        '2/2 轮完整带上（提问与回答原文、0 条子代理结论、最近 53 条工具输出原文）（预算 524288 字符）。' +
        '磁盘上的文件是当前真实状态、不受影响；若回答显得「失忆」，缺的是早期工具输出的原文，可在本机重新查看或让它重新读取文件。',
      createdAt: 2,
    });
    expect(el.textContent).toContain('⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（2/2 轮历史已重播）');
    expect(el.textContent).not.toContain('预算 524288 字符');

    const btn = el.querySelector<HTMLButtonElement>('button[data-action="system-note-detail"]');
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
    });
    expect(document.body.textContent).toContain('524288');
  });
});
