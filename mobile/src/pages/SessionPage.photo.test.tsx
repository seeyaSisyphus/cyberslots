/**
 * @vitest-environment jsdom
 *
 * 手机端添加相册图片交互与安全唤起回归测试：
 * 1. 验证 file input 脱离 display: none（防止 iOS WebKit 静默拦截脚本 .click()）；
 * 2. 验证点击会话选项里的「相册图片」按钮时，在弹层关闭前同步触发 input.click()；
 * 3. 验证原地上浮放大态（data-composer-expanded）沿用底栏会话选项，能正常唤起相册选图；
 * 4. 验证选图后图片草稿正常上屏并展示缩略图；
 * 5. 验证派发走 click() 单一通道（showPicker 的静默失败路径已收口，见 images.ts doc 3）。
 */
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';



vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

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

    // 找到「照片」按钮
    const photoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('照片') || b.textContent?.includes('Photos'));
    expect(photoBtn).not.toBeUndefined();
    // 点击「照片」
    await act(async () => {
      photoBtn!.click();
    });

    // 断言必须成功触发 input.click()，且发生在 pop-out 离开动画生效前
    expect(inputClickSpy).toHaveBeenCalledTimes(1);
    expect(clickTriggeredBeforeMenuLeave).toBe(true);

    // triggerPickerInput 用 30ms 微延迟收菜单：必须在本用例内排干，否则回调会在
    // 用例结束（jsdom 环境已撤除）后才触发 setState，报 window is not defined。
    await act(async () => {
      await waitDelay(40);
    });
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

  it('原地上浮放大态沿用底栏会话选项，点击相册图片能正常唤起选图', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const inputClickSpy = vi.spyOn(fileInput, 'click');

    // 打开会话选项并点击放大输入框 → 进入原地上浮态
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
    expect(container.querySelector('[data-composer-expanded="1"]')).not.toBeNull();

    // 原地上浮态沿用底栏「会话选项」菜单唤起相册图片
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(50);
    });
    const photoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('照片'));
    expect(photoBtn).not.toBeUndefined();
    await act(async () => {
      photoBtn!.click();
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
    // 必须走 click() 单一通道：showPicker() 在 WebKit 上要求并消耗瞬时激活，且存在
    // 「不抛异常的静默失败」路径（iOS UI 进程 _cancel / 规范允许静默 no-op），
    // 会让调用方无从回退 —— 这正是「点了相册图片没反应」的形态。若本用例转红，
    // 说明有人把双通道改回来了，先读 images.ts 的 doc 3 再动手。
    const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {
      callOrder.push('input.click');
    });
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

    // 找到并点击照片
    const photoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('照片') || b.textContent?.includes('Photos'));
    expect(photoBtn).not.toBeUndefined();
    callOrder.length = 0;
    hapticSpy.mockClear();

    await act(async () => {
      photoBtn!.click();
    });
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(callOrder[0]).toBe('input.click');
    expect(callOrder[1]).toBe('haptics.impact');
    // showPicker 必须一次都不被调用（唯一通道）
    expect(showPickerSpy).not.toHaveBeenCalled();
    clickSpy.mockRestore();
  });

  it('input 脱离文档时仍照常派发（WebKit 回退锚点可正常唤起，提前 return 是自造静默失败）', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId="s1" />);
    });
    await act(async () => {
      await waitDelay(50);
    });

    const fileInput = container.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const clickSpy = vi.spyOn(fileInput, 'click');
    // 模拟 React 重挂导致的 ref 悬空：脱离文档不等于唤起失败，仍须派发
    fileInput.remove();

    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(50);
    });
    const photoBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('照片') || b.textContent?.includes('Photos'));
    await act(async () => {
      photoBtn!.click();
    });

    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();

    // 同上：排干 30ms 微延迟回调，避免用例结束后再 setState。
    await act(async () => {
      await waitDelay(40);
    });
  });
});
