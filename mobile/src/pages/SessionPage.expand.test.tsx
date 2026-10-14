/**
 * @vitest-environment jsdom
 *
 * 手机端长文输入弹层回归：从 ＋ 菜单打开后回填当前草稿，编辑内容继续写回
 * 同一份草稿，取消关闭后原输入框仍保留修改。
 */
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

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

function seedSession(id: string): void {
  useRemoteStore.setState({
    sessions: [
      { id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      });
    }
    if (method === 'session.getMessagesTail') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    return Promise.resolve({});
  });
}

function typeIntoTextarea(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionPage 长文输入弹层', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [],
      digests: {},
      approvals: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      dispatching: {},
      runtimeBySession: {},
    });
    callMock.mockClear();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('打开弹框回填草稿，收起关闭后继续保留编辑内容', async () => {
    seedSession('s-expand');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const original = document.querySelector('textarea')!;
      const originalText = '这是一段很长的输入，\n第二行继续写；';
      await act(async () => { typeIntoTextarea(original, originalText); });

      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });

      const editors = Array.from(document.querySelectorAll('textarea'));
      expect(editors.length).toBe(2);
      const expanded = editors[1]!;
      expect(expanded.value).toBe(originalText);

      const edited = `${originalText}\n第三行在弹框里补充；`;
      await act(async () => { typeIntoTextarea(expanded, edited); });
      const collapse = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '收起',
      )!;
      await act(async () => { collapse.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });

      expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe(edited);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('在弹框内发送时复用当前草稿', async () => {
    seedSession('s-expand-send');
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.send') {
        return Promise.resolve({ accepted: true, messageId: 'server-message' });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({
          id: 's-expand-send',
          title: '测试会话',
          engine: 'codex',
          status: 'idle',
          cwd: 'D:/proj',
          modelId: 'gpt-5',
          createdAt: now,
          updatedAt: now,
        });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: 0, items: [] });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-send" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const originalText = '弹框发送的第一行\n弹框发送的第二行';
      await act(async () => { typeIntoTextarea(document.querySelector('textarea')!, originalText); });
      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });

      const edited = `${originalText}\n第三行在弹框里补充；`;
      await act(async () => { typeIntoTextarea(document.querySelectorAll('textarea')[1]!, edited); });
      const sendButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await act(async () => { sendButton.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

      const sendCall = callMock.mock.calls.find(([method]) => method === 'session.send');
      expect(sendCall?.[1]).toMatchObject({ sessionId: 's-expand-send', text: edited });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('输入框内容超出三行（大于等于四行）时加号右侧直接显示放大按钮，点击打开放大弹层', async () => {
    seedSession('s-expand-four-lines');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-four-lines" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      // 内容为 3 行（<= 3 行）时，加号右侧没有放大按钮
      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3');
      });
      let directExpandBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '放大输入框',
      );
      expect(directExpandBtn).toBeFalsy();

      // 输入 4 行（超出三行，即大于等于四行）时，加号右侧出现放大按钮
      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3\n4');
      });
      directExpandBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '放大输入框',
      );
      expect(directExpandBtn).toBeTruthy();

      // 删除回 3 行时，放大按钮自动消失
      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3');
      });
      directExpandBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '放大输入框',
      );
      expect(directExpandBtn).toBeFalsy();

      // 再次输入 4 行并点击该放大按钮，直接打开长文放大弹层
      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3\n4');
      });
      directExpandBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '放大输入框',
      );
      expect(directExpandBtn).toBeTruthy();
      await act(async () => {
        directExpandBtn!.click();
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });

      const editors = Array.from(document.querySelectorAll('textarea'));
      expect(editors.length).toBe(2);
      expect(editors[1]!.value).toBe('1\n2\n3\n4');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('输入框随输入行数自适应增高，最大高度为三行半（82px）', async () => {
    seedSession('s-expand-height-grow');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-height-grow" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      let mockedScrollHeight = 32;
      Object.defineProperty(textarea, 'scrollHeight', {
        get: () => mockedScrollHeight,
        configurable: true,
      });

      // 单行或空内容（scrollHeight <= 52px）-> 初始保底 2 行高度 52px
      await act(async () => {
        mockedScrollHeight = 32;
        typeIntoTextarea(textarea, '第一行');
      });
      expect(textarea.style.height).toBe('52px');
      // 两行（scrollHeight = 52px）-> 高度 52px
      await act(async () => {
        mockedScrollHeight = 52;
        typeIntoTextarea(textarea, '第一行\n第二行');
      });
      expect(textarea.style.height).toBe('52px');

      // 三行（scrollHeight = 72px）-> 高度 72px
      await act(async () => {
        mockedScrollHeight = 72;
        typeIntoTextarea(textarea, '第一行\n第二行\n第三行');
      });
      expect(textarea.style.height).toBe('72px');

      // 四行及以上（scrollHeight = 92px）-> 高度被 clamp 在三行半（82px）
      await act(async () => {
        mockedScrollHeight = 92;
        typeIntoTextarea(textarea, '第一行\n第二行\n第三行\n第四行');
      });
      expect(textarea.style.height).toBe('82px');

      // 删除回两行 -> 高度自动收缩回 52px
      await act(async () => {
        mockedScrollHeight = 52;
        typeIntoTextarea(textarea, '第一行\n第二行');
      });
      expect(textarea.style.height).toBe('52px');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('长文输入弹层光标跟随原输入框落点；原输入框无落点则落到末尾', async () => {
    seedSession('s-expand-caret');
    // 草稿从 store 恢复（用户没碰过输入框）→ 没有任何「用户落点」可继承
    const draftText = '第一行内容\n第二行内容\n第三行内容';
    useRemoteStore.setState({ drafts: { 's-expand-caret': draftText } });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const findSheetTextarea = (): HTMLTextAreaElement => {
      const editors = Array.from(document.querySelectorAll('textarea'));
      expect(editors.length).toBe(2);
      return editors[1]!;
    };
    const openExpand = async (): Promise<HTMLTextAreaElement> => {
      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });
      return findSheetTextarea();
    };
    const collapse = async (): Promise<void> => {
      const button = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '收起',
      )!;
      await act(async () => { button.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });
    };

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-caret" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const original = document.querySelector('textarea')!;
      expect(original.value).toBe(draftText);

      // ① 无落点：自动聚焦到末尾（回归点：旧实现落到开头 0）
      const first = await openExpand();
      expect(first.selectionStart).toBe(draftText.length);
      expect(first.selectionEnd).toBe(draftText.length);
      await collapse();

      // ② 主输入框里的用户落点被继承（模拟点按/键盘移动光标）
      await act(async () => {
        original.setSelectionRange(4, 4);
        original.dispatchEvent(new Event('keyup', { bubbles: true }));
      });
      const second = await openExpand();
      expect(second.selectionStart).toBe(4);
      expect(second.selectionEnd).toBe(4);

      // ③ 长文框里改过的落点收起后再打开仍跟随（长文框 ↔ 主输入框同一落点）
      await act(async () => {
        second.setSelectionRange(9, 9);
        second.dispatchEvent(new Event('keyup', { bubbles: true }));
      });
      await collapse();
      const third = await openExpand();
      expect(third.selectionStart).toBe(9);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      useRemoteStore.setState({ drafts: {} });
    }
  });

  it('长文弹层就地呈现图片草稿行：缩略图可看可删，点按开灯箱', async () => {
    const sleep = (ms: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    };
    seedSession('s-expand-images');
    useRemoteStore.setState({
      draftImages: {
        's-expand-images': [
          { mime: 'image/png', dataBase64: 'AAAA', previewUrl: 'data:image/png;base64,AAAA' },
          { mime: 'image/png', dataBase64: 'BBBB', previewUrl: 'data:image/png;base64,BBBB' },
        ],
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-images" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      await act(async () => { typeIntoTextarea(document.querySelector('textarea')!, '配图说明'); });
      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      await act(async () => { await sleep(260); });

      // 回归点：图片草稿只画在主输入卡里，长文弹层看不见图（用户以为图丢了）。
      const expanded = document.querySelectorAll('textarea')[1]!;
      const editorCard = expanded.parentElement!;
      const thumbs = Array.from(editorCard.querySelectorAll('img'));
      expect(thumbs.map((im) => im.getAttribute('src'))).toEqual([
        'data:image/png;base64,AAAA',
        'data:image/png;base64,BBBB',
      ]);

      // 点缩略图 → 全屏灯箱（多图同组，可左右切换）
      await act(async () => { thumbs[1]!.click(); });
      expect(document.querySelector('[role="dialog"][aria-label="图片预览"]')).not.toBeNull();
      await act(async () => {
        document.querySelector('[role="dialog"][aria-label="图片预览"]')!.dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });

      // 弹层内删除单张：同一份草稿 state，两处（弹层 + 主输入卡）同步出列
      const removeButton = editorCard.querySelector<HTMLButtonElement>('button[aria-label="移除图片"]')!;
      await act(async () => { removeButton.click(); });
      expect(useRemoteStore.getState().draftImages['s-expand-images']?.map((im) => im.previewUrl)).toEqual([
        'data:image/png;base64,BBBB',
      ]);
      expect(editorCard.querySelectorAll('img').length).toBe(1);
    } finally {
      // 等灯箱/抽屉的离场动画计时器跑完再卸载：残留 timer 会在环境销毁后
      // 触发 setState（`window is not defined`）污染别的用例文件。
      await act(async () => { await sleep(320); });
      await act(async () => root.unmount());
      host.remove();
      useRemoteStore.setState({ draftImages: {} });
    }
  });

  it('发送消息在途（sending）期间：主发送按钮渲染 BrandSpinner 三星芒 loading 动效', async () => {
    seedSession('s-send-loading');
    const { promise: sendPromise, resolve: resolveSend } = Promise.withResolvers<unknown>();
    const baseImpl = callMock.getMockImplementation();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.send') return sendPromise as Promise<never>;
      return baseImpl ? baseImpl(method, params) : Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-send-loading" />);
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      const textarea = document.querySelector('textarea')!;
      await act(async () => {
        typeIntoTextarea(textarea, '你好测试');
      });

      const sendBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '发送',
      )!;
      expect(sendBtn).toBeTruthy();

      // 点击发送
      await act(async () => {
        sendBtn.click();
      });

      // sending 期间，按钮 aria-label 为「发送中」且内部展示 BrandSpinner
      const sendingBtn = host.querySelector('button[aria-label="发送中"]') as HTMLButtonElement | null;
      expect(sendingBtn).not.toBeNull();
      expect(sendingBtn?.disabled).toBe(true);
      const spinner = sendingBtn?.querySelector('svg[aria-label="loading"]');
      expect(spinner).not.toBeNull();
      expect(spinner?.getAttribute('viewBox')).toBe('0 0 24 24');

      // 完成发送
      await act(async () => {
        resolveSend?.({ accepted: true, messageId: 'm-1' });
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
