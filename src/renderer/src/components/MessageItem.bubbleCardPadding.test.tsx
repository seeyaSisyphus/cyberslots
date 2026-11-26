/**
 * @vitest-environment jsdom
 *
 * 提问气泡内卡片/附件边距对称与排版单一真源契约单测：
 *  ① 包含实体块（WebDebugMagicCard / AnnotationSelectionCard / UserAttachments 图片）：
 *     气泡外层统一采用 p-2.5（10px 四向等宽环带），彻底消除旧版 px-4 导致的左右 16px vs 上下 10px 几何失衡；
 *  ② 纯实体块（无后置正文）：末位卡片/纯图片严禁带 mb-2，四向 padding 严格绝对等距；
 *  ③ 实体块后有正文：挂载 mb-2 留出呼吸间隔，下方文字与上方实体块左缘垂直贯通；
 *  ④ 纯文本提问（无实体块）：气泡外层采用 px-3 py-2.5（12px/10px），黄金比例消除原 px-4 偏心；
 *  ⑤ 附件 + 数据卡混排时，附件挂 mb-2 与卡片隔开，卡片作为末位不带 mb-2。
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
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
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
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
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
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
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
  it('纯文本提问：无实体块，气泡外层采用 px-3 py-2.5，严禁使用过宽的 px-4', async () => {
    const msg = userMsg({
      text: '你好，请帮我分析一下这段代码的性能瓶颈',
    });
    const host = await render(msg);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('px-3')).toBe(true);
    expect(bubble?.classList.contains('py-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
    expect(bubble?.classList.contains('p-2.5')).toBe(false);
  });

  it('纯文本带非图片文件附件（渲染为行内 chip）：气泡外层采用 px-3 py-2.5', async () => {
    const msg = userMsg({
      text: '请看 main.ts(src/main.ts)',
      attachments: ['src/main.ts'],
    });
    const host = await render(msg);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('px-3')).toBe(true);
    expect(bubble?.classList.contains('py-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
  });

  // 破坏性自检：移除 UserBubble 的 uploadedDocs / UserDocumentChips 或 layout 的
  // documentNames 入参，本组两条用例即红（文档名不出现 / 纯文档气泡退回 px-3）。
  it('手机上传纯文档：桌面气泡出现文档名，按实体块 p-2.5，文档行末位不带 mb-2', async () => {
    const msg = userMsg({
      text: '',
      attachments: [
        'C:/Users/x/AppData/Roaming/cyberslots/remote-attachments/123e4567-e89b-12d3-a456-426614174000-需求说明.pdf',
      ],
    });
    const host = await render(msg);
    // 文档名去 uuid 前缀后可见（审核 blocking 的核心验收点）
    expect(host.textContent).toContain('需求说明.pdf');
    expect(host.textContent).not.toContain('123e4567-e89b-12d3-a456-426614174000');
    const docRow = host.querySelector('.rounded-sheet .flex.flex-wrap');
    expect(docRow).not.toBeNull();
    expect(docRow?.classList.contains('mb-2')).toBe(false);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
  });

  it('手机上传文档 + 正文：文档行挂 mb-2 呼吸间距，正文照常渲染', async () => {
    const msg = userMsg({
      text: '请读这份文档',
      attachments: [
        'C:/Users/x/AppData/Roaming/cyberslots/remote-attachments/123e4567-e89b-12d3-a456-426614174000-需求说明.pdf',
      ],
    });
    const host = await render(msg);
    expect(host.textContent).toContain('需求说明.pdf');
    expect(host.textContent).toContain('请读这份文档');
    const docRow = host.querySelector('.rounded-sheet .flex.flex-wrap');
    expect(docRow?.classList.contains('mb-2')).toBe(true);
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
  });

  it('工作区文件名含 remote-attachments 字样（非目录段）不误判为手机上传文档', async () => {
    const msg = userMsg({
      text: '看看这个文件',
      attachments: ['D:/proj/remote-attachments-report.pdf'],
    });
    const host = await render(msg);
    // 目录段判据：文件名里的 remote-attachments 不得命中，故不渲染文档胶囊。
    expect(host.textContent).not.toContain('remote-attachments-report.pdf');
    const bubble = host.querySelector('.rounded-sheet');
    expect(bubble?.classList.contains('px-3')).toBe(true);
  });

  it('纯批注魔法贴气泡：多卡渲染 #1/#2 序号与元信息标签，不渲染空文本行且点击打开对应序号详情', async () => {
    const sel1: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-m1',
      instruction: '修按钮对齐',
      selector: '#btn-1',
      ownership: 'external',
      url: 'https://example.com',
    };
    const sel2: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-m2',
      instruction: '改文字颜色',
      selector: '#btn-2',
      stale: true,
      url: 'https://example.com',
    };
    const msg = userMsg({
      text: '',
      selections: [sel1, sel2],
    });
    const host = await render(msg);
    const bubble = host.querySelector('.rounded-sheet')!;
    expect(bubble.textContent).toContain('#1');
    expect(bubble.textContent).toContain('#2');
    expect(bubble.textContent).toContain('修按钮对齐');
    expect(bubble.textContent).toContain('改文字颜色');
    expect(bubble.querySelector('.overflow-hidden')).toBeNull();

    // 点击第二张批注卡：打开模态窗默认落到 2/2 而不是回 1
    const cards = bubble.querySelectorAll<HTMLElement>('.bg-bg-panel[role="button"]');
    expect(cards).toHaveLength(2);
    await act(async () => {
      cards[1]!.click();
    });
    expect(document.body.textContent).toContain('2/2');
    expect(document.body.textContent).toContain('改文字颜色');
  });
});
