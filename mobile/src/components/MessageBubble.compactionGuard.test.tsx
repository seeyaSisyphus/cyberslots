/**
 * @vitest-environment jsdom
 *
 * 正文误判回归（2026-09-19 事故）：
 *  AI 的总结正文里画了 ASCII 示意图，图里含「已压缩上下文」字样，旧实现用裸子串
 *  判定（/压缩上下文/）把整篇 4k 字符正文吞成 CompactionCard 的一行 —— `###`/`**`/
 *  围栏全部裸露、换行被 HTML 空白折叠吃掉。
 *
 *  修复后：只有**整条消息本身就是**压缩提示才收成卡片；正文一律走 markdown 管线。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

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

async function render(msg: RemoteMessage): Promise<{ host: HTMLDivElement; cleanup: () => Promise<void> }> {
  useI18nStore.setState({ locale: 'zh' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageBubble msg={msg} />);
  });
  return {
    host,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe('MessageBubble 压缩卡片误判防护', () => {
  it('正文里提到「已压缩上下文」→ 走 markdown 渲染，不被吞成压缩卡片', async () => {
    const { host, cleanup } = await render({
      kind: 'text',
      id: 'txt-incident',
      turnId: 1,
      text: INCIDENT_TEXT,
      streaming: false,
      createdAt: Date.now(),
    });

    // 标题被 markdown 解析成 h3，而不是退化成一行纯文本
    expect(host.querySelector('h3')?.textContent).toContain('释放处增加百分比');
    // 段落、围栏代码块齐全
    expect(host.querySelectorAll('p').length).toBeGreaterThan(0);
    expect(host.querySelector('pre')).not.toBeNull();
    // 正文完整保留（不是被截断的单行摘要）
    expect(host.textContent).toContain('完整补齐释放百分比');
    expect(host.textContent).toContain('统一数学口径');
    expect(host.textContent).toContain('已压缩上下文');

    await cleanup();
  });

  it('整条消息就是压缩提示 → 仍渲染压缩卡片（真实提示不回归）', async () => {
    const { host, cleanup } = await render({
      kind: 'text',
      id: 'txt-notice',
      turnId: 1,
      text: '已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k',
      streaming: false,
      createdAt: Date.now(),
    });

    expect(host.textContent).toContain('已压缩上下文');
    expect(host.textContent).toContain('−922k');
    expect(host.textContent).toContain('释放');
    // 提示卡不是 markdown 正文（没有 p/h3 等正文元素）
    expect(host.querySelector('p')).toBeNull();

    await cleanup();
  });
});
