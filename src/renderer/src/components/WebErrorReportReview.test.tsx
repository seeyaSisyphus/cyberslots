// @vitest-environment jsdom
/**
 * 报错复核层契约：
 *  ① 打开时拉取主进程报错快照，展示 console/network 计数；
 *  ② 输入框支持 Ctrl+V 贴图，缩略图落盘后作为附件交给 sendWebErrorReport；
 *  ③ 脱敏闸取消（store 返回 false）时不关闭复核层，保留用户草稿。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import type { WebErrorReport } from '@shared/webBrowser';
import { useChatStore } from '../store/chatStore';
import WebErrorReportReview from './WebErrorReportReview';

const SID = 's-error-review';
const report: WebErrorReport = {
  url: 'http://localhost:4511/ui/chat',
  title: '本地调试页',
  ownership: 'local',
  viewport: { width: 1280, height: 800 },
  consoleErrors: ['TypeError: boom'],
  netErrors: ['GET /api/x -> 500'],
};

let container: HTMLDivElement;
let root: Root;
let sendWebErrorReport: ReturnType<typeof vi.fn>;
let webErrorReport: ReturnType<typeof vi.fn>;
let attachmentSaveTemp: ReturnType<typeof vi.fn>;
let origCreateObjectURL: typeof URL.createObjectURL;
let origRevokeObjectURL: typeof URL.revokeObjectURL;
let origSend: unknown;
let origCyber: unknown;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function pasteImage(textarea: HTMLTextAreaElement, file: File): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { items: [{ type: file.type, getAsFile: () => file }] },
  });
  textarea.dispatchEvent(event);
}

/** React 受控 textarea 必须走原生 value setter + input 事件，直接改 value 不会触发 onChange。 */
function typeNote(textarea: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, text);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  origSend = useChatStore.getState().sendWebErrorReport;
  origCyber = window.cyberslots;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  sendWebErrorReport = vi.fn(async () => true);
  webErrorReport = vi.fn(async () => report);
  attachmentSaveTemp = vi.fn(async () => 'C:/tmp/pasted.png');
  useChatStore.setState({
    sendWebErrorReport: sendWebErrorReport as never,
    settings: { language: 'zh', browser: {} } as unknown as AppSettings,
  });
  window.cyberslots = {
    ...window.cyberslots,
    webErrorReport,
    attachmentSaveTemp,
  } as never;
  origCreateObjectURL = URL.createObjectURL;
  origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useChatStore.setState({ sendWebErrorReport: origSend as never });
  window.cyberslots = origCyber as never;
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
});

describe('WebErrorReportReview', () => {
  it('展示报错计数，贴图后携带说明与附件发送', async () => {
    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SID} onClose={() => undefined} />);
    });
    await flush();
    expect(webErrorReport).toHaveBeenCalledWith(SID);
    expect(container.textContent).toContain('Console 错误 1 条');
    expect(container.textContent).toContain('网络错误 1 条');

    const textarea = container.querySelector('textarea')!;
    act(() => typeNote(textarea, '期望点击后不报错'));
    const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    if (typeof file.arrayBuffer !== 'function') {
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3]).buffer });
    }
    act(() => pasteImage(textarea, file));
    await flush();

    const send = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent'));
    await act(async () => {
      send?.click();
    });
    await flush();
    expect(sendWebErrorReport).toHaveBeenCalledWith(SID, {
      note: '期望点击后不报错',
      attachments: ['C:/tmp/pasted.png'],
    });
  });

  it('脱敏闸取消时不关闭复核层', async () => {
    sendWebErrorReport.mockResolvedValue(false);
    const onClose = vi.fn();
    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SID} onClose={onClose} />);
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    act(() => typeNote(textarea, '补充说明'));
    const send = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent'));
    await act(async () => {
      send?.click();
    });
    await flush();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('遮罩采用自适应毛玻璃 modal-backdrop 且弹窗无上下分隔线、关闭按钮为正圆圆钮', async () => {
    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SID} onClose={() => undefined} />);
    });
    await flush();

    // 遮罩蒙层必须采用自适应毛玻璃类名 modal-backdrop，杜绝 bg-black/ 水泥灰脏补丁
    const backdrop = container.firstElementChild as HTMLElement;
    expect(backdrop.className).toContain('modal-backdrop');
    expect(backdrop.className).not.toContain('bg-black/');

    // 弹窗本体内顶栏和底栏均不应有实体分割线
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    const topBar = dialog.firstElementChild as HTMLElement;
    expect(topBar.className).not.toContain('border-b');
    const bottomBar = dialog.lastElementChild as HTMLElement;
    expect(bottomBar.className).not.toContain('border-t');

    // 右上角取消/关闭按钮遵循契约 234 正圆圆钮
    const closeBtn = topBar.querySelector('button[aria-label="取消"]') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.className).toContain('rounded-full');
  });
});
