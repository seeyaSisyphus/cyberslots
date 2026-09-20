/**
 * @vitest-environment jsdom
 *
 * 正文误判回归（2026-09-19 事故，桌面端）：
 *  与手机端同源 —— AI 总结正文里的 ASCII 示意图含「已压缩上下文」字样，旧实现
 *  用裸子串判定把整篇 4k 字符正文吞成 `CompactionCard` 的一行（markdown 语法全裸
 *  露、换行被 HTML 空白折叠吃掉）。修复后正文一律走 markdown 管线。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

/** 事故原文形状：markdown 总结正文 + ASCII 示意图里的「已压缩上下文」。 */
const INCIDENT_TEXT = [
  '### 一、释放处增加百分比',
  '',
  '已在双端 `CompactionCard` 的释放胶囊中**完整补齐释放百分比**：',
  '',
  '```',
  '│ ⤢ 已压缩上下文                [-922k (92.2%) 释放] │',
  '```',
  '',
  '1. **统一数学口径**',
].join('\n');

const textMsg = (text: string): UnifiedMessage =>
  ({ kind: 'text', id: 'txt-1', turnId: 1, text, createdAt: 1 }) as UnifiedMessage;

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-test" />);
  });
  return host;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('MessageItem 压缩卡片误判防护', () => {
  it('正文里提到「已压缩上下文」→ 走 markdown 渲染，不被吞成压缩卡片', async () => {
    await render(textMsg(INCIDENT_TEXT));

    // 标题被 markdown 解析成 h3，而不是退化成一行纯文本
    expect(host.querySelector('h3')?.textContent).toContain('释放处增加百分比');
    // 段落与围栏代码块齐全
    expect(host.querySelectorAll('p').length).toBeGreaterThan(0);
    expect(host.querySelector('pre')).not.toBeNull();
    // 正文完整保留
    expect(host.textContent).toContain('完整补齐释放百分比');
    expect(host.textContent).toContain('统一数学口径');
  });

  it('整条消息就是压缩提示 → 仍渲染压缩卡片（真实提示不回归）', async () => {
    await render(textMsg('已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k'));

    expect(host.textContent).toContain('已压缩上下文');
    expect(host.textContent).toContain('−922k');
    expect(host.textContent).toContain('释放');
    // 压缩提示卡不含 markdown 正文元素
    expect(host.querySelector('p')).toBeNull();
  });
});
