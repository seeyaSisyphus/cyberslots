/**
 * @vitest-environment jsdom
 *
 * 手机端添加相册图片交互与安全唤起回归测试：
 * 1. 验证 file input 脱离 display: none（防止 iOS WebKit 静默拦截脚本 .click()）；
 * 2. 验证点击会话选项里的「相册图片」按钮时，在弹层关闭前同步触发 input.click()；
 * 3. 验证放大输入框（ExpandedInputSheet）中提供相册图片按钮并能正常唤起选图；
 * 4. 验证选图后图片草稿正常上屏并展示缩略图。
 */
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

function waitDelay(ms: number): Promise<void> {
  // tsconfig lib 停在 ES2022（无 Promise.withResolvers），等价手写。
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function seedSession(id: string): void {
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [
      { id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
    settings: {} as never,
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return Promise.resolve({ messages: [] });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default', 'yolo'], planMode: false },
        thinking: { current: 'medium', available: ['low', 'medium', 'high'] },
      });
    }
    return Promise.resolve({});
  });
}

describe('SessionPage 相册图片点击与唤起保障', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useI18nStore.getState().setLocale('zh');
    URL.createObjectURL = vi.fn((_blob: Blob) => 'blob:mock-preview-url');
    URL.revokeObjectURL = vi.fn();
    seedSession('s1');
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    vi.clearAllMocks();
  });

  it('file input 采用非 display:none 的屏幕外脱离流样式（防止 WebKit 拦截）', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    // 必须不是 display: none（Tailwind hidden 类）
    expect(fileInput.classList.contains('hidden')).toBe(false);
    expect(fileInput.style.position).toBe('fixed');
    expect(fileInput.style.opacity).toBe('0');
    expect(fileInput.style.pointerEvents).toBe('none');
  });

  it('点击「相册图片」按钮：在弹层关闭前同步触发 input.click()', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    let clickTriggeredBeforeMenuLeave = false;
    const inputClickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {
      // 捕获点击发生瞬间：选项弹层卡片不能已经带有 pop-out（即不能在关闭动画启动后才调）
      const popup = container.querySelector('.pop-in, .pop-out');
      if (popup && !popup.classList.contains('pop-out')) {
        clickTriggeredBeforeMenuLeave = true;
      }
    });

    // 点击 ＋ 按钮展开会话选项菜单
    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(50);
    });

    // 找到「相册图片」按钮
    const photoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('相册图片') || b.textContent?.includes('Photos'));
    expect(photoBtn).not.toBeUndefined();
    // 点击「相册图片」
    await act(async () => {
      photoBtn!.click();
    });

    // 断言必须成功触发 input.click()，且发生在 pop-out 离开动画生效前
    expect(inputClickSpy).toHaveBeenCalledTimes(1);
    expect(clickTriggeredBeforeMenuLeave).toBe(true);
  });

  it('选图触发 change 后：图片加入草稿并在输入框上方呈现缩略图', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const testFile = new File(['fake-img-content'], 'test.png', { type: 'image/png' });

    await act(async () => {
      Object.defineProperty(fileInput, 'files', {
        value: [testFile],
        configurable: true,
      });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 输入框上方应该出现缩略图
    const imgEl = container.querySelector('img[src="blob:mock-preview-url"]');
    expect(imgEl).not.toBeNull();
    expect(useRemoteStore.getState().draftImages['s1']?.length).toBe(1);
  });

  it('放大输入框（ExpandedInputSheet）中提供相册图片按钮并能点击唤起选图', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const inputClickSpy = vi.spyOn(fileInput, 'click');

    // 打开会话选项并点击放大输入框
    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(50);
    });

    const expandBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('放大输入框') || b.textContent?.includes('Expand'));
    expect(expandBtn).not.toBeUndefined();
    await act(async () => {
      expandBtn!.click();
    });
    await act(async () => {
      await waitDelay(50);
    });

    // 在放大输入框内部找到相册图片按钮（aria-label 为添加图片）
    const addImgBtn = container.querySelector('button[aria-label="添加图片"]') as HTMLButtonElement;
    expect(addImgBtn).not.toBeNull();

    // 点击添加图片按钮
    await act(async () => {
      addImgBtn.click();
    });

    expect(inputClickSpy).toHaveBeenCalledTimes(1);
  });

  it('相册图片唤起时序守卫：选择器派发必须严格先于触觉反馈，杜绝 vibrate 抢占消耗用户手势凭据', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const callOrder: string[] = [];
    const showPickerSpy = vi.fn(() => {
      callOrder.push('showPicker');
    });
    Object.defineProperty(fileInput, 'showPicker', {
      value: showPickerSpy,
      configurable: true,
      writable: true,
    });

    const hapticSpy = vi.spyOn(haptics, 'impact').mockImplementation(() => {
      callOrder.push('haptics.impact');
      return true;
    });

    // 打开会话选项
    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(50);
    });

    // 找到并点击相册图片
    const photoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('相册图片') || b.textContent?.includes('Photos'));
    expect(photoBtn).not.toBeUndefined();
    await act(async () => {
      photoBtn!.click();
    });

    // 断言：showPicker 必须优先于 haptics.impact 执行
    expect(showPickerSpy).toHaveBeenCalledTimes(1);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(callOrder[0]).toBe('showPicker');
    expect(callOrder[1]).toBe('haptics.impact');
  });
});
