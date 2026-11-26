/**
 * @vitest-environment jsdom
 *
 * 手机端会话输入框「原地上浮放大」回归契约：
 * - 单实例复用同一个 `<textarea>`（不挂载第二份全屏抽屉编辑器），编辑与草稿零搬运；
 * - 上浮态解除 82px 内联限高铺满主体区，收起或发送后恢复 52px~82px 自适应高度；
 * - 超出 3 行在 `＋` 右侧浮现快捷放大钮，展开与缩小操作统统收敛至底栏工具区，卡片内部零角落按钮干扰；
 * - 图片附件草稿行就地保留在卡片顶端，纯图片（无文本）保持底栏发送钮可点。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// vi.mock 编译期提升到文件顶层，工厂内无法访问静态绑定，按契约动态加载共享 mock 替身。
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { resolveMobileComposerViewProps } from '../components/ComposerExpandShell';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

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

describe('SessionPage 输入框原地上浮放大', () => {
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

  it('从 ＋ 菜单原地上浮复用同一个 textarea 实例，编辑并收起后保留全部内容', async () => {
    seedSession('s-expand');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand" />);
      });
      await act(async () => { await sleep(40); });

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

      expect(document.querySelector('[data-composer-expanded="1"]')).not.toBeNull();
      const editors = Array.from(document.querySelectorAll('textarea'));
      expect(editors.length).toBe(1);
      expect(editors[0]).toBe(original);
      expect(original.style.height).toBe('');

      const edited = `${originalText}\n第三行在上浮态补充；`;
      await act(async () => { typeIntoTextarea(original, edited); });

      const collapse = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '收起',
      )!;
      expect(collapse).toBeTruthy();
      await act(async () => { collapse.click(); });

      expect(document.querySelector('[data-composer-expanded="1"]')).toBeNull();
      expect(original.value).toBe(edited);
      expect(original.style.height).not.toBe('');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('原地上浮态沿用底栏发送按钮发送草稿，发送成功后自动收起', async () => {
    seedSession('s-expand-send');
    callMock.mockImplementation((method: string) => {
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
      await act(async () => { await sleep(40); });

      const textarea = document.querySelector('textarea')!;
      const originalText = '上浮发送第一行\n上浮发送第二行';
      await act(async () => { typeIntoTextarea(textarea, originalText); });

      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      expect(document.querySelector('[data-composer-expanded="1"]')).not.toBeNull();

      const edited = `${originalText}\n第三行补充；`;
      await act(async () => { typeIntoTextarea(textarea, edited); });

      const sendButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '发送',
      )!;
      await act(async () => { sendButton.click(); });
      await act(async () => { await sleep(80); });

      const sendCall = callMock.mock.calls.find(([method]) => method === 'session.send');
      expect(sendCall?.[1]).toMatchObject({ sessionId: 's-expand-send', text: edited });
      expect(document.querySelector('[data-composer-expanded="1"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('内容超出三行（>=4 行）时加号右侧直显放大钮，pointerdown 防失焦保软键盘，点击切换原地上浮', async () => {
    seedSession('s-expand-four-lines');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-four-lines" />);
      });
      await act(async () => { await sleep(40); });

      const textarea = document.querySelector('textarea')!;
      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3');
      });
      expect(host.querySelector('button[aria-label="放大输入框"]')).toBeNull();

      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3\n4');
      });
      let directExpandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="放大输入框"]');
      expect(directExpandBtn).not.toBeNull();

      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3');
      });
      expect(host.querySelector('button[aria-label="放大输入框"]')).toBeNull();

      await act(async () => {
        typeIntoTextarea(textarea, '1\n2\n3\n4');
      });
      directExpandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="放大输入框"]')!;
      const pd = new Event('pointerdown', { bubbles: true, cancelable: true });
      await act(async () => {
        directExpandBtn.dispatchEvent(pd);
      });
      expect(pd.defaultPrevented).toBe(true);

      await act(async () => {
        directExpandBtn.click();
      });
      expect(host.querySelector('[data-composer-expanded="1"]')).not.toBeNull();
      const collapseButtons = host.querySelectorAll('button[aria-label="收起"]');
      expect(collapseButtons.length, '移动端全页仅底栏工具条渲染一个收起按钮').toBe(1);
      expect(host.querySelector('.absolute.right-2.top-2'), '卡片右上角区域彻底不渲染任何展开或缩小按钮').toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('收缩态输入框随行数自适应增高（52px ~ 82px），上浮态解除像素高度锁', async () => {
    seedSession('s-expand-height-grow');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-height-grow" />);
      });
      await act(async () => { await sleep(40); });

      const textarea = document.querySelector('textarea')!;
      let mockedScrollHeight = 32;
      Object.defineProperty(textarea, 'scrollHeight', {
        get: () => mockedScrollHeight,
        configurable: true,
      });

      await act(async () => {
        mockedScrollHeight = 32;
        typeIntoTextarea(textarea, '第一行');
      });
      expect(textarea.style.height).toBe('52px');

      await act(async () => {
        mockedScrollHeight = 72;
        typeIntoTextarea(textarea, '第一行\n第二行\n第三行');
      });
      expect(textarea.style.height).toBe('72px');

      await act(async () => {
        mockedScrollHeight = 92;
        typeIntoTextarea(textarea, '第一行\n第二行\n第三行\n第四行');
      });
      expect(textarea.style.height).toBe('82px');

      const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="放大输入框"]')!;
      await act(async () => { expandBtn.click(); });
      expect(textarea.style.height).toBe('');

      const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!;
      await act(async () => { collapseBtn.click(); });
      expect(textarea.style.height).toBe('82px');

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

  it('从 ＋ 菜单原地上浮时光标继承最近用户落点；从未落点则落到文本末尾', async () => {
    seedSession('s-expand-caret');
    const draftText = '第一行内容\n第二行内容\n第三行内容';
    useRemoteStore.setState({ drafts: { 's-expand-caret': draftText } });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const openFromMenu = async (): Promise<HTMLTextAreaElement> => {
      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });
      return document.querySelector('textarea')!;
    };

    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-caret" />);
      });
      await act(async () => { await sleep(40); });

      const textarea = document.querySelector('textarea')!;
      expect(textarea.value).toBe(draftText);

      // ① 无历史落点：从菜单上浮后自动聚焦到末尾（绝不落回 0）
      await openFromMenu();
      expect(textarea.selectionStart).toBe(draftText.length);
      expect(textarea.selectionEnd).toBe(draftText.length);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!.click();
      });

      // ② 用户移动光标到 4 后从菜单（先失焦）上浮：恢复到 4
      await act(async () => {
        textarea.setSelectionRange(4, 4);
        textarea.dispatchEvent(new Event('keyup', { bubbles: true }));
        textarea.blur();
      });
      await openFromMenu();
      expect(textarea.selectionStart).toBe(4);
      expect(textarea.selectionEnd).toBe(4);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      useRemoteStore.setState({ drafts: {} });
    }
  });

  it('原地上浮态就地保留图片缩略图行：可点开灯箱、可删除，纯图片无文本可直发', async () => {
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
      await act(async () => { await sleep(40); });

      const moreButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '会话选项',
      )!;
      await act(async () => { moreButton.click(); });
      const expandButton = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('放大输入框'),
      )!;
      await act(async () => { expandButton.click(); });

      const editorCard = document.querySelector('textarea')!.parentElement!;
      const thumbs = Array.from(editorCard.querySelectorAll('img'));
      expect(thumbs.map((im) => im.getAttribute('src'))).toEqual([
        'data:image/png;base64,AAAA',
        'data:image/png;base64,BBBB',
      ]);

      const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      expect(sendBtn.disabled).toBe(false);

      await act(async () => { thumbs[1]!.click(); });
      expect(document.querySelector('[role="dialog"][aria-label="图片预览"]')).not.toBeNull();
      await act(async () => {
        document.querySelector('[role="dialog"][aria-label="图片预览"]')!.dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });

      const removeButton = editorCard.querySelector<HTMLButtonElement>('button[aria-label="移除图片"]')!;
      await act(async () => { removeButton.click(); });
      expect(useRemoteStore.getState().draftImages['s-expand-images']?.map((im) => im.previewUrl)).toEqual([
        'data:image/png;base64,BBBB',
      ]);
      expect(editorCard.querySelectorAll('img').length).toBe(1);
    } finally {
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
      await act(async () => { await sleep(40); });

      const textarea = document.querySelector('textarea')!;
      await act(async () => {
        typeIntoTextarea(textarea, '你好测试');
      });

      const sendBtn = Array.from(document.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === '发送',
      )!;
      expect(sendBtn).toBeTruthy();

      await act(async () => {
        sendBtn.click();
      });

      const sendingBtn = host.querySelector('button[aria-label="发送中"]') as HTMLButtonElement | null;
      expect(sendingBtn).not.toBeNull();
      expect(sendingBtn?.disabled).toBe(true);
      const spinner = sendingBtn?.querySelector('svg[aria-label="loading"]');
      expect(spinner).not.toBeNull();
      expect(spinner?.getAttribute('viewBox')).toBe('0 0 24 24');

      await act(async () => {
        resolveSend?.({ accepted: true, messageId: 'm-1' });
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('上浮与收起双 rAF 阻尼过渡：行条全程原位零卸载不重播闪烁，且软键盘开合保持瞬移', async () => {
    seedSession('s-expand-anim');
    useRemoteStore.setState({
      queues: {
        's-expand-anim': [{ id: 'q-m1', text: '排队项', createdAt: 1 }],
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    let roCallback: ResizeObserverCallback | null = null;
    const OrigRO = globalThis.ResizeObserver;
    class MockRO {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        roCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        if (roCallback === this.cb) roCallback = null;
      }
    }
    globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver;

    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let nextRafId = 1;
    const activeRafs = new Map<number, FrameRequestCallback>();
    const rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      const id = nextRafId++;
      activeRafs.set(id, cb);
      rafQueue.push(cb);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number): void => {
      activeRafs.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const flushDoubleRaf = async (): Promise<void> => {
      for (let step = 0; step < 2; step++) {
        const batch = rafQueue.splice(0, rafQueue.length);
        await act(async () => {
          for (const cb of batch) {
            const entry = [...activeRafs.entries()].find(([, fn]) => fn === cb);
            if (entry) {
              activeRafs.delete(entry[0]);
              cb(performance.now());
            }
          }
        });
      }
    };

    let getComputedStyleSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await act(async () => {
        root.render(<SessionPage sessionId="s-expand-anim" />);
      });
      await act(async () => { await sleep(40); });

      const railBefore = host.querySelector<HTMLElement>('.rail-in')!;
      expect(railBefore, '顶部行条容器应已挂载').not.toBeNull();

      const textarea = host.querySelector('textarea')!;
      await act(async () => {
        textarea.focus();
        typeIntoTextarea(textarea, '第一行\n第二行\n第三行\n第四行');
      });

      const slot = host.querySelector<HTMLElement>('[data-composer-phase]')!;
      const card = host.querySelector<HTMLElement>('[data-composer-card]')!;
      const bodyCol = slot.parentElement!.parentElement!;
      expect(slot.className, '收缩态 slot 必须保持 flex-col 避免收起落定重建布局树').toContain('flex-col');
      expect(card.className, '收缩态卡片必须保持 flex-col 避免 textarea 退化为 inline-block 基线回弹').toContain('flex-col');
      let hostHeight = 560;
      Object.defineProperty(bodyCol, 'clientHeight', {
        get: () => hostHeight,
        configurable: true,
      });
      const origGetComputedStyle = window.getComputedStyle;
      getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = origGetComputedStyle(el, pseudo);
        if (el === slot) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === 'paddingTop') return '4px';
              const v = Reflect.get(target, prop);
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
        }
        return style;
      });
      slot.getBoundingClientRect = () =>
        ({
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 390,
          bottom: slot.dataset.composerMeasure === '1' ? 118 : 220,
          width: 390,
          height: slot.dataset.composerMeasure === '1' ? 118 : 220,
          toJSON: () => ({}),
        }) as DOMRect;

      const fireHeightEnd = async (): Promise<void> => {
        const ev = Object.assign(new Event('transitionend', { bubbles: true }), {
          propertyName: 'height',
        });
        await act(async () => {
          slot.dispatchEvent(ev);
        });
      };

      // 1. 点击放大 → 首帧锁定 118px，双 rAF 后向 560px 插值；rail 全程原位不卸载；占位盒扣除 slot 自身 4px paddingTop
      const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="放大输入框"]')!;
      await act(async () => { expandBtn.click(); });
      expect(slot.dataset.composerPhase).toBe('expanding');
      expect(slot.className).toContain('bottom-0');
      expect(slot.className).toContain('max-h-full');
      expect(slot.style.transition).toBe('none');
      expect(slot.style.height).toBe('118px');
      const placeholder = slot.parentElement!.querySelector<HTMLElement>('[aria-hidden="true"]:not([data-composer-backdrop])')!;
      expect(placeholder.style.height, '占位盒应扣除 floating slot 自身 pt-1，避免与 outerRef 叠算').toBe('114px');
      expect(host.querySelector('.rail-in'), '展开期间行条严禁从 DOM 卸载').toBe(railBefore);

      await flushDoubleRaf();
      expect(slot.style.height).toBe('560px');
      expect(slot.style.transition).toContain('cubic-bezier(0.32, 0.72, 0, 1)');
      const backdrop = host.querySelector<HTMLElement>('[data-composer-backdrop]')!;
      expect(backdrop.style.opacity).toBe('1');
      expect(backdrop.className, '背景遮罩必须为 z-10').toContain('z-10');
      expect(slot.className, '输入框浮动卡片必须为 z-20 确保严格浮于遮罩之上不被模糊滤镜覆盖').toContain('z-20');
      // 2. 展开途中软键盘瞬时弹出（宿主高度 560 -> 340）：底边紧贴键盘，目标高度同帧收敛到 340px
      hostHeight = 340;
      await act(async () => {
        roCallback?.([], {} as ResizeObserver);
      });
      expect(slot.style.height).toBe('340px');

      // 3. 上浮过渡结束 → 落定切换为自适应 100% 宿主高度：软键盘收起后宿主高度翻倍（340 -> 560）时 0ms 瞬时撑满全屏，绝不残留半屏定高
      await fireHeightEnd();
      expect(slot.dataset.composerPhase).toBe('expanded');
      expect(slot.className).toContain('bottom-0');
      expect(slot.className).toContain('max-h-full');
      expect(
        slot.style.height,
        '展开落定态必须绑定 100% 宿主高度，防软键盘收起后输入框卡在半屏像素高度',
      ).toBe('100%');
      expect(slot.style.transition).toBe('');
      expect(host.querySelector('.rail-in'), '展开落定态行条仍是原 DOM 实例').toBe(railBefore);

      // 4. 展开落定态下收起软键盘（宿主高度 340 -> 560），输入框保持 100% 满屏；随后点击收起 → 首帧从当前满屏高度 560px 平滑回落至 118px
      hostHeight = 560;
      expect(slot.style.height).toBe('100%');
      const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!;
      await act(async () => { collapseBtn.click(); });
      expect(slot.dataset.composerPhase).toBe('collapsing');
      expect(slot.dataset.composerFloating).toBe('1');
      expect(slot.style.transition).toBe('none');
      expect(slot.style.height).toBe('560px');

      await flushDoubleRaf();
      expect(slot.style.height).toBe('118px');
      expect(slot.style.transition).toContain('cubic-bezier(0.32, 0.72, 0, 1)');
      expect(backdrop.style.opacity).toBe('0');

      let settleFrameHeight: string | undefined;
      let settleFrameFloating: string | undefined;
      slot.addEventListener(
        'transitionend',
        () => {
          settleFrameHeight = slot.style.height;
          settleFrameFloating = slot.dataset.composerFloating;
        },
        { once: true },
      );
      await fireHeightEnd();
      expect(settleFrameFloating).toBe('1');
      expect(settleFrameHeight, '收起落定瞬间（floating 卸载前）必须锁住 118px 防闪烁').toBe('118px');
      expect(slot.dataset.composerPhase).toBe('collapsed');
      expect(slot.dataset.composerFloating).toBeUndefined();
      expect(slot.style.height).toBe('');
      expect(slot.className).toContain('flex-col');
      expect(card.className).toContain('flex-col');
      expect(host.querySelector('[data-composer-backdrop]')).toBeNull();
      expect(host.querySelector('.rail-in'), '收起完成后行条仍是同一 DOM 实例（不重播 rail-in）').toBe(railBefore);
      expect(host.querySelector('textarea')).toBe(textarea);
    } finally {
      getComputedStyleSpy?.mockRestore();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      globalThis.ResizeObserver = OrigRO;
      useRemoteStore.setState({ queues: {} });
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('移动端排版彻底消除 pr-11：全生命周期保持自然对称，展开态正文右边缘不产生空列', () => {
    const v1 = resolveMobileComposerViewProps({ touch: true, expanded: false, hasAttachmentRows: false });
    const v2 = resolveMobileComposerViewProps({ touch: true, expanded: true, hasAttachmentRows: false });
    const v3 = resolveMobileComposerViewProps({ touch: true, expanded: true, hasAttachmentRows: true });
    for (const v of [v1, v2, v3]) {
      expect(v.textareaClass).not.toContain('pr-11');
      expect(v.textareaClass).toContain('pr-4');
      expect(v.draftRowClass).not.toContain('pr-11');
    }
  });
});
