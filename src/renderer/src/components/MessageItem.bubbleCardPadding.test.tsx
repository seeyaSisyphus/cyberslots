/**
 * @vitest-environment jsdom
 *
 * 提问气泡内卡片/附件边距对称契约单测：
 *  ① WebDebugMagicCard 各类别（console/network/mixed/storage）作为气泡唯一/末位卡片时不带 mb-2，
 *     确保卡片上边缘与下边缘距气泡边缘 padding 严格对称（同由气泡 py-2.5 承载）；
 *  ② AnnotationSelectionCard 在无后置正文时末位不带 mb-2；后置有正文或后续卡片时保留 mb-2 留出呼吸间隔；
 *  ③ UserAttachments 首项不带 mt-1.5；纯图片提问时不带 mb-2（上下严格对称）；有后续内容时挂 mb-2 留出间隔；
 *  ④ 附件 + 数据卡混排时，附件挂 mb-2 与卡片隔开，卡片作为末位不带 mb-2。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { AnnotationSelection, UnifiedMessage } from '../../../shared/types';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

function userMsg(overrides: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    kind: 'user',
    id: 'u-1',
    turnId: 1,
    text: '',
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

describe('提问气泡内卡片/附件边距对称契约', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  beforeEach(() => {
    Object.defineProperty(window, 'cyberslots', {
      value: {
        attachmentDataUrl: async () => 'data:image/png;base64,aGk=',
      },
      configurable: true,
      writable: true,
    });
  });

  it('控制台数据卡（console）：末位不带 mb-2，气泡上下 padding 对称', async () => {
    const msg = userMsg({
      text: '打开知识库报错了呢\n\n[error] TypeError',
      webDebugCard: {
        kind: 'console',
        prompt: '打开知识库报错了呢',
        url: 'http://localhost:4512/ui/kb?scope=all',
        n: 2,
        summary: ['[error] TypeError: Failed to fetch'],
      },
    });
    const host = await render(msg);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble).not.toBeNull();
    const card = bubble?.querySelector('.bg-bg-panel');
    expect(card).not.toBeNull();
    // 关键断言：卡片不带 mb-2，且外层气泡四周使用 p-2.5（10px 等宽环带），四向 padding 严格绝对相等
    expect(card?.classList.contains('mb-2')).toBe(false);
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
  });

  it('网络/混合/存储数据卡（network/mixed/storage）：均不带 mb-2，上下 padding 对称', async () => {
    for (const kind of ['network', 'mixed', 'storage'] as const) {
      const msg = userMsg({
        id: `m-debug-${kind}`,
        text: '调试报告',
        webDebugCard: {
          kind,
          url: 'http://localhost:3000/api',
          n: 1,
          summary: ['status 500'],
        },
      });
      const host = await render(msg);
      const card = host.querySelector('.rounded-sheet .bg-bg-panel');
      expect(card, `kind ${kind} 卡片应该存在`).not.toBeNull();
      expect(card?.classList.contains('mb-2'), `kind ${kind} 卡片不应带 mb-2`).toBe(false);
      const bubble = host.querySelector('.rounded-sheet');
      expect(bubble?.classList.contains('p-2.5'), `kind ${kind} 气泡应采用 p-2.5 四周等宽`).toBe(true);
    }
  });

  it('批注卡（AnnotationSelectionCard）纯批注无正文：末位不带 mb-2，上下 padding 对称', async () => {
    const sel: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-1',
      instruction: '把按钮改成金色',
      url: 'http://localhost:3000',
      selector: '#submit-btn',
    };
    const msg = userMsg({
      text: '', // 无后续正文
      selections: [sel],
    });
    const host = await render(msg);
    const card = host.querySelector('.rounded-sheet .bg-bg-panel');
    expect(card?.classList.contains('mb-2')).toBe(false);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
  });

  it('批注卡有后置正文文本：保留 mb-2 与下方文字留出呼吸间隔', async () => {
    const sel: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-2',
      instruction: '把按钮改成金色',
      url: 'http://localhost:3000',
      selector: '#submit-btn',
    };
    const msg = userMsg({
      text: '请帮我核对一下',
      selections: [sel],
    });
    const host = await render(msg);
    const card = host.querySelector('.rounded-sheet .bg-bg-panel');
    expect(card).not.toBeNull();
    expect(card?.classList.contains('mb-2')).toBe(true);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('px-4')).toBe(true);
    expect(bubble?.classList.contains('py-2.5')).toBe(true);
  });
  it('多张批注卡且无后置正文：前 N-1 张带 mb-2，最后一张末位不带 mb-2', async () => {
    const sel1: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-3',
      instruction: '指令1',
      url: 'http://localhost:3000',
    };
    const sel2: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-4',
      instruction: '指令2',
      url: 'http://localhost:3000',
    };
    const msg = userMsg({
      text: '',
      selections: [sel1, sel2],
    });
    const host = await render(msg);
    const cards = host.querySelectorAll('.rounded-sheet .bg-bg-panel');
    expect(cards).toHaveLength(2);
    expect(cards[0]!.classList.contains('mb-2')).toBe(true);
    expect(cards[1]!.classList.contains('mb-2')).toBe(false);
  });

  it('图片附件（UserAttachments）：首项不带 mt-1.5，纯图片不带 mb-2，上下 padding 对称', async () => {
    const msg = userMsg({
      text: '',
      attachments: ['C:/photos/test.png'],
    });
    const host = await render(msg);
    const container = host.querySelector('.rounded-sheet .flex.flex-wrap');
    expect(container).not.toBeNull();
    expect(container?.classList.contains('mt-1.5')).toBe(false);
    expect(container?.classList.contains('mb-2')).toBe(false);
  });

  it('图片附件（UserAttachments）有后置正文：挂 mb-2 留出间隔，首项不带 mt-1.5', async () => {
    const msg = userMsg({
      text: '看看这张图',
      attachments: ['C:/photos/test.png'],
    });
    const host = await render(msg);
    const container = host.querySelector('.rounded-sheet .flex.flex-wrap');
    expect(container).not.toBeNull();
    expect(container?.classList.contains('mt-1.5')).toBe(false);
    expect(container?.classList.contains('mb-2')).toBe(true);
  });

  it('图片附件 + 数据卡混排：附件挂 mb-2，数据卡作为末位不带 mb-2', async () => {
    const msg = userMsg({
      text: '查看错误报告',
      attachments: ['C:/photos/screenshot.png'],
      webDebugCard: {
        kind: 'console',
        url: 'http://localhost:3000',
        n: 1,
        summary: ['Error line'],
      },
    });
    const host = await render(msg);
    const imgContainer = host.querySelector('.rounded-sheet .flex.flex-wrap');
    expect(imgContainer?.classList.contains('mb-2')).toBe(true);
    const card = host.querySelector('.rounded-sheet .bg-bg-panel');
    expect(card?.classList.contains('mb-2')).toBe(false);
  });
});
