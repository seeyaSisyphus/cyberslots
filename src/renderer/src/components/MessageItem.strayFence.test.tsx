/**
 * @vitest-environment jsdom
 *
 * 游离围栏渲染回归（2026-09-23 桌面端截图事故）：
 *  「怎么正文都跑到代码块里了」—— 模型把 12 个反引号**粘在小标题前面**且全文
 *  无闭栏，CommonMark 把整篇 2183 字正文（6 个标题 / 26 段 / 表格 / 列表）解析成
 *  单个 code 节点，界面表现为一个大代码卡里塞满正文。
 *
 *  本用例走真实渲染路径（MessageItem 的 text 分支 → repairStrayFence → ReactMarkdown），
 *  断言正文归位为标题/段落，且原本闭合的真代码块仍在。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

/** 事故原文形状：12 反引号 + 小标题（无闭栏），其后是完整 markdown 正文。 */
const INCIDENT_TEXT = [
  '````````````### 一、文字下那块背景色条是什么？',
  '',
  '这块深色条是桌面端任务卡（`TaskCard`）用来渲染**历史事件流**的旧版面板容器。',
  '',
  '```tsx',
  '{transcript.length > 0 ? (',
  '  <SubagentTranscript ... />',
  ')}',
  '```',
  '',
  '#### 为什么取消后会变成一个空色条？',
  '1. 原先的代码使用了简单的三元运算。',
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

describe('MessageItem 游离围栏渲染防护', () => {
  it('文首围栏粘着小标题（无闭栏）→ 正文归位为标题与段落，而非整篇塞进代码块', async () => {
    await render(textMsg(INCIDENT_TEXT));

    // 小标题被 markdown 解析成标题节点（旧行为：整篇落进一个 code 节点，无任何标题）
    expect(host.querySelector('h3')?.textContent).toContain('文字下那块背景色条是什么');
    expect(host.querySelector('h4')?.textContent).toContain('为什么取消后会变成一个空色条');

    // 正文段落正常渲染，且未被当成代码
    expect(host.querySelectorAll('p').length).toBeGreaterThan(0);
    expect(host.textContent).toContain('这块深色条是桌面端任务卡');
    expect(host.textContent).toContain('原先的代码使用了简单的三元运算');

    // 原本闭合的真代码块必须保留（且只此一个 pre）
    const pres = host.querySelectorAll('pre');
    expect(pres).toHaveLength(1);
    expect(pres[0]?.textContent).toContain('transcript.length > 0');
    // 12 个游离反引号不得出现在界面上
    expect(host.textContent).not.toContain('````````````');
  });

  it('文首围栏 info 是合法语言标识 → 不动手，整块仍是代码（真代码块不误伤）', async () => {
    const real = ['```tsx', '### 这行在代码块里', 'const a = 1;', '```', '', '后续正文段落。'].join('\n');
    await render(textMsg(real));

    expect(host.querySelector('pre')?.textContent).toContain('这行在代码块里');
    // 代码块内的小标题不应被解析成 h3
    expect(host.querySelector('h3')).toBeNull();
    expect(host.textContent).toContain('后续正文段落');
  });
});
