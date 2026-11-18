// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebRecordingStep } from '@shared/webBrowser';
import { useChatStore } from '../store/chatStore';
import WebRecordingReview from './WebRecordingReview';

const SID = 's-record-review';
const steps: WebRecordingStep[] = [
  {
    id: 'step-1',
    createdAt: Date.now(),
    action: 'click',
    selector: '#submit-btn',
    url: 'https://example.com/checkout',
    title: 'Checkout',
    ownership: 'local',
  },
];

let container: HTMLDivElement;
let root: Root;
let deliverWebRecording: ReturnType<typeof vi.fn>;
let origDeliver: unknown;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function typeNote(textarea: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, text);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  origDeliver = useChatStore.getState().deliverWebRecording;
  deliverWebRecording = vi.fn().mockResolvedValue(true);
  useChatStore.setState({
    deliverWebRecording: deliverWebRecording as unknown as typeof origDeliver,
  } as unknown as Partial<ReturnType<typeof useChatStore.getState>>);

  (window as unknown as { cyberslots: unknown }).cyberslots = {
    attachmentSaveTemp: vi.fn(),
  };

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({ deliverWebRecording: origDeliver as unknown as typeof origDeliver } as unknown as Partial<ReturnType<typeof useChatStore.getState>>);
});

describe('WebRecordingReview', () => {
  it('底部输入框采用一体化卡片样式，无顶部 border-t 分隔线，底栏无冗余小字', async () => {
    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={false}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    // 1. 无 border-t 分割线
    const borderT = container.querySelector('.border-t');
    expect(borderT).toBeNull();

    // 2. 存在 pb-5 对齐主对话的 mini composer 容器
    const composerCard = container.querySelector('.rounded-modal');
    expect(composerCard).not.toBeNull();
    expect(composerCard?.parentElement?.className).toContain('pb-5');

    // 3. 不再渲染冗余帮助小字（webRecordReviewHint）
    expect(container.textContent).not.toContain('检查步骤、补充说明后可发送给 Agent');

    // 4. 输入框具备正确的 placeholder
    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.placeholder).toContain('想让 Agent 做什么');
  });

  it('点击「放入输入框」和「发送给 Agent」能正确提交', async () => {
    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={false}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    const textarea = container.querySelector('textarea')!;
    act(() => {
      typeNote(textarea, '请帮我完成这一步');
    });
    await flush();

    const buttons = [...container.querySelectorAll('button')];
    const toChatBtn = buttons.find((b) => b.textContent?.includes('放入输入框'));
    const sendBtn = buttons.find((b) => b.textContent?.includes('发送给 Agent'));

    expect(toChatBtn).toBeDefined();
    expect(sendBtn).toBeDefined();

    // 点击放入输入框
    await act(async () => {
      toChatBtn!.click();
    });
    await flush();

    expect(deliverWebRecording).toHaveBeenCalledWith(SID, 'tochat', {
      note: '请帮我完成这一步',
      attachments: [],
      // 合并后组件多带「附带网络明细」开关（默认关）
      includeNetwork: false,
    });

    // 点击发送给 Agent
    await act(async () => {
      sendBtn!.click();
    });
    await flush();

    expect(deliverWebRecording).toHaveBeenCalledWith(SID, 'send', {
      note: '请帮我完成这一步',
      attachments: [],
      includeNetwork: false,
    });
  });

  it('已归档状态下输入框与操作按钮被正确禁用', async () => {
    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={true}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    const buttons = [...container.querySelectorAll('button')];
    const toChatBtn = buttons.find((b) => b.textContent?.includes('放入输入框'));
    const sendBtn = buttons.find((b) => b.textContent?.includes('发送给 Agent'));

    expect(toChatBtn?.hasAttribute('disabled')).toBe(true);
    expect(sendBtn?.hasAttribute('disabled')).toBe(true);
  });

  it('点击「复制 Playwright 测试脚本」将生成的可运行脚本写入剪贴板', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={false}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    const copyBtn = container.querySelector<HTMLButtonElement>('[data-copy-playwright="true"]');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.disabled).toBe(false);

    await act(async () => {
      copyBtn!.click();
    });
    await flush();

    expect(writeText).toHaveBeenCalledTimes(1);
    const payload = writeText.mock.calls[0]?.[0] as string;
    expect(payload).toContain("import { test, expect } from '@playwright/test';");
    expect(payload).toContain("page.locator('#submit-btn').click()");
  });
});
