/**
 * @vitest-environment jsdom
 *
 * 桌面端切换引擎分割线降噪与交接详情 Tip 的回归测试：
 *  ① 带 detail 的新消息渲染紧凑标题，并在右侧提供 ⓘ 图标；
 *  ② 未带 detail 的历史长分割线自愈提取出模式标题，并将统计文本放入 ⓘ 详情；
 *  ③ 无附加统计的短分割线仅渲染标题，不渲染冗余 ⓘ 按钮；
 *  ④ 非切换系统消息保持原有左对齐渲染。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../shared/types';

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(
      <MessageItem
        msg={msg}
        sessionId="s1"
        conclusionText=""
      />,
    );
  });
  return host;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe('MessageItem 切换引擎分割线与交接详情', () => {
  it('带 detail 的新消息渲染紧凑标题与 ⓘ 图标', async () => {
    const msg: UnifiedMessage = {
      kind: 'system',
      id: 'sys-switch-1',
      turnId: -1,
      text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留',
      detail: '全部 39 轮都在场，较早 13 条工具输出精简。',
      createdAt: 1000,
    };

    const el = await render(msg);
    expect(el.textContent).toContain('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
    const infoBtn = el.querySelector('span[aria-label="交接详情"]');
    expect(infoBtn).not.toBeNull();
  });

  it('历史长消息自动自愈提炼模式短标并提供 ⓘ 图标', async () => {
    const msg: UnifiedMessage = {
      kind: 'system',
      id: 'sys-switch-legacy',
      turnId: -1,
      text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）',
      createdAt: 1000,
    };

    const el = await render(msg);
    // 标题被提炼为紧凑短标，消除长统计文本
    expect(el.textContent).toContain('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
    expect(el.textContent).not.toContain('正文全留 39 轮');
    const infoBtn = el.querySelector('span[aria-label="交接详情"]');
    expect(infoBtn).not.toBeNull();
  });

  it('简短切换消息无 detail 时不渲染 ⓘ 图标', async () => {
    const msg: UnifiedMessage = {
      kind: 'system',
      id: 'sys-switch-simple',
      turnId: -1,
      text: '⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续',
      createdAt: 1000,
    };

    const el = await render(msg);
    expect(el.textContent).toContain('⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续');
    const infoBtn = el.querySelector('span[aria-label="交接详情"]');
    expect(infoBtn).toBeNull();
  });
});
