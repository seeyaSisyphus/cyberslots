/**
 * @vitest-environment jsdom
 *
 * 「已作为 Goal 发送」指示条的**双端同构**桌面半（契约 169）。
 *
 * 移动端在 `mobile/MessageBubble.sentAsGoal.test.tsx` 侧钉了「气泡底下、右对齐
 * （`justify-end`）、状态关闭/未定义时不渲染」；桌面这半此前只有 `canUndoMessage`
 * 的可用性判据（sentAsGoal ⟹ 不可回退），**渲染位置没有任何断言** —— 指示条被挪到
 * 气泡上方或改成左对齐都不会红。本文件补上同款几何断言。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../shared/types';

const roots: Root[] = [];

function userMsg(overrides: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    kind: 'user',
    id: 'u-goal',
    turnId: 1,
    text: '把重构做完',
    createdAt: Date.now(),
    ...overrides,
  } as UnifiedMessage;
}

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

/** 指示条 = 含 i18n 文案且带 justify-end 的那一行。 */
function indicatorOf(host: HTMLElement): HTMLElement | null {
  return (
    [...host.querySelectorAll('div')].find(
      (el) => (el.textContent ?? '').includes('已作为 Goal 发送') && el.className.includes('justify-end'),
    ) ?? null
  );
}

describe('提问气泡「已作为 Goal 发送」指示条（桌面半 · 契约 169）', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'cyberslots', {
      value: { attachmentDataUrl: async () => 'data:image/png;base64,aGk=' },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('★ sentAsGoal: true → 气泡下方靠右渲染指示条（justify-end + Target 图标 + 文案）', async () => {
    const host = await render(userMsg({ sentAsGoal: true }));
    const indicator = indicatorOf(host);
    expect(indicator, '带 justify-end 的「已作为 Goal 发送」行必须存在').toBeTruthy();
    // 与移动端同构：图标 + 文案，且整行右对齐（气泡右缘对齐 = 底部指示位）。
    expect(indicator!.textContent).toContain('已作为 Goal 发送');
    expect(indicator!.querySelector('svg'), '指示条必须带 Target 图标').toBeTruthy();
    expect(indicator!.className).toContain('text-[11px]');
    // **在气泡之下**：指示条的后代里不再包含提问正文（正文在它之前的兄弟节点）。
    expect(indicator!.textContent).not.toContain('把重构做完');
    const parent = indicator!.parentElement!;
    expect(parent.textContent).toContain('把重构做完');
    expect(
      [...parent.children].indexOf(indicator!),
      '指示条必须是气泡容器的最后一个子元素（渲染在正文之后 = 下方）',
    ).toBe(parent.children.length - 1);
  });

  it('sentAsGoal: false / undefined → 不渲染指示条（普通提问零痕迹）', async () => {
    for (const over of [{ sentAsGoal: false }, {}] as Array<Partial<UnifiedMessage>>) {
      const host = await render(userMsg(over));
      expect(host.textContent, JSON.stringify(over)).not.toContain('已作为 Goal 发送');
      for (const root of roots.splice(0)) act(() => { root.unmount(); });
      document.body.innerHTML = '';
    }
  });
});
