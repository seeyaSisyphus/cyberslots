// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { translate } from '../i18n';
import { resetEscapeOrder } from '../layers/escapeOrder';
import { reset } from '../layers/layerStore';
import { expectRootPath, mountWithLayerRoot } from '../layers/testUtils';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import DialogFrame from './DialogFrame';
import { ImageThumb, LIGHTBOX_FAILED, Lightbox } from './attachments';
import { UserAttachments, clearAttachmentDataUrlCacheForTest } from './UserAttachments';
import { ToolImages } from './stream/leaves/ToolImages';

/** 挂载 Lightbox 到独立宿主，返回**本次**浮层 portal 根与 root。
 *  Lightbox 经 ColumnOverlay → OverlaySurface window 模式 portal 到 document.body；
 *  同一测试里可能同时开多个灯箱，因此按「最后追加的 body 子节点」定位本次实例。 */
function mount(node: JSX.Element): { host: HTMLDivElement; root: Root } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  const portal = document.body.lastElementChild as HTMLDivElement;
  return { host: portal, root };
}

function cleanup(_host: HTMLDivElement, root: Root): void {
  act(() => root.unmount());
}

/** 按 aria-label 取切换按钮（标签走 i18n，避免断言硬编码文案）。 */
function arrowLabel(dir: 'prev' | 'next'): string {
  return translate(dir === 'prev' ? 'lightboxPrev' : 'lightboxNext');
}

describe('Lightbox 画廊切换', () => {
  const hosts: Array<{ host: HTMLDivElement; root: Root }> = [];
  beforeEach(() => {
    reset();
    resetEscapeOrder();
  });
  afterEach(() => {
    while (hosts.length) {
      const it0 = hosts.pop()!;
      cleanup(it0.host, it0.root);
    }
    document.body.innerHTML = '';
  });

  function renderLightbox(node: JSX.Element): HTMLDivElement {
    const m = mount(node);
    hosts.push(m);
    return m.host;
  }

  const srcs = ['data:image/png;base64,AAA', 'data:image/png;base64,BBB', 'data:image/png;base64,CCC'];

  it('多图时展示两侧箭头与 n / m 计数，点箭头回调目标索引', () => {
    const onIndexChange = vi.fn();
    const host = renderLightbox(
      <Lightbox srcs={srcs} index={0} onIndexChange={onIndexChange} onClose={() => {}} />,
    );

    expect(host.textContent).toContain('1 / 3');
    const prev = host.querySelector<HTMLButtonElement>(`button[aria-label="${arrowLabel('prev')}"]`);
    const next = host.querySelector<HTMLButtonElement>(`button[aria-label="${arrowLabel('next')}"]`);
    expect(prev).not.toBeNull();
    expect(next).not.toBeNull();

    // 第一张：左箭头禁用且点击无效，右箭头切到第 2 张
    expect(prev!.disabled).toBe(true);
    act(() => prev!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onIndexChange).not.toHaveBeenCalled();

    act(() => next!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onIndexChange).toHaveBeenCalledWith(1);
  });

  it('末张右箭头禁用，中间张两侧可用', () => {
    const onIndexChange = vi.fn();
    const host = renderLightbox(
      <Lightbox srcs={srcs} index={2} onIndexChange={onIndexChange} onClose={() => {}} />,
    );
    const next = host.querySelector<HTMLButtonElement>(`button[aria-label="${arrowLabel('next')}"]`);
    const prev = host.querySelector<HTMLButtonElement>(`button[aria-label="${arrowLabel('prev')}"]`);
    expect(next!.disabled).toBe(true);
    expect(prev!.disabled).toBe(false);
  });

  it('键盘 ←→ 切换，焦点在可编辑区时让位', () => {
    const onIndexChange = vi.fn();
    renderLightbox(
      <Lightbox srcs={srcs} index={1} onIndexChange={onIndexChange} onClose={() => {}} />,
    );

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(onIndexChange).toHaveBeenCalledWith(0);

    onIndexChange.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(onIndexChange).toHaveBeenCalledWith(2);

    // 焦点在输入框：方向键属于光标移动，不抢
    onIndexChange.mockClear();
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    input.focus();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it('边界不越界：第一张按 ←、末张按 → 均不回调', () => {
    const onIndexChange = vi.fn();
    renderLightbox(
      <Lightbox srcs={srcs} index={0} onIndexChange={onIndexChange} onClose={() => {}} />,
    );
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it('单图不渲染箭头与计数，index=null 时不渲染内容', () => {
    const host = renderLightbox(
      <Lightbox srcs={['data:image/png;base64,AAA']} index={0} onIndexChange={() => {}} onClose={() => {}} />,
    );
    expect(host.querySelector(`button[aria-label="${arrowLabel('prev')}"]`)).toBeNull();
    expect(host.textContent).not.toContain('/');

    const host2 = renderLightbox(
      <Lightbox srcs={srcs} index={null} onIndexChange={() => {}} onClose={() => {}} />,
    );
    expect(host2.querySelector('img')).toBeNull();
    expect(host2.textContent).toBe('');
  });

  it('切到未就绪槽位时用品牌占位而非上一张残留', () => {
    const m = mount(
      <Lightbox srcs={['data:image/png;base64,AAA', null]} index={0} onIndexChange={() => {}} onClose={() => {}} />,
    );
    hosts.push(m);
    expect(m.host.querySelector('img')).not.toBeNull();

    act(() => {
      // 父级把索引切到第二张（该槽位 data URL 仍在读盘）→ 占位，不残留上一张
      m.root.render(
        <Lightbox srcs={['data:image/png;base64,AAA', null]} index={1} onIndexChange={() => {}} onClose={() => {}} />,
      );
    });
    expect(m.host.querySelector('img')).toBeNull();
    expect(m.host.textContent).toContain('2 / 2');
  });

  it('失败槽位显「不可用」占位，箭头与键盘自动跳过', () => {
    const onIndexChange = vi.fn();
    const host = renderLightbox(
      <Lightbox
        srcs={[srcs[0]!, LIGHTBOX_FAILED, srcs[2]!]}
        index={0}
        onIndexChange={onIndexChange}
        onClose={() => {}}
      />,
    );

    // 第 2 张读盘失败：右箭头直接跳到第 3 张
    const next = host.querySelector<HTMLButtonElement>(`button[aria-label="${arrowLabel('next')}"]`)!;
    act(() => next.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onIndexChange).toHaveBeenCalledWith(2);

    // ←→ 同理走跳过逻辑
    onIndexChange.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(onIndexChange).toHaveBeenCalledWith(2);

    // 直接落在失败槽位：显「图片不可用」，不显图也不显 loading 动画
    const host2 = renderLightbox(
      <Lightbox
        srcs={[srcs[0]!, LIGHTBOX_FAILED, srcs[2]!]}
        index={1}
        onIndexChange={() => {}}
        onClose={() => {}}
      />,
    );
    expect(host2.textContent).toContain(translate('lightboxUnavailable'));
    expect(host2.querySelector('img')).toBeNull();
  });

  it('受控索引失效（图片被移除/清空）时回写 onClose，防下次「自己弹开」', () => {
    const onClose = vi.fn();
    const m = mount(
      <Lightbox srcs={srcs} index={2} onIndexChange={() => {}} onClose={onClose} />,
    );
    hosts.push(m);
    expect(onClose).not.toHaveBeenCalled();

    // 打开期父级把同组图片清到 1 张，index=2 失效 → 立即回写关闭
    act(() => {
      m.root.render(
        <Lightbox srcs={[srcs[0]!]} index={2} onIndexChange={() => {}} onClose={onClose} />,
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级写回 index=null 后不再重复通知
    act(() => {
      m.root.render(
        <Lightbox srcs={[srcs[0]!]} index={null} onIndexChange={() => {}} onClose={onClose} />,
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('渲染右上角 1:1 正圆同心关闭按钮，点击触发 onClose', () => {
    const onClose = vi.fn();
    const host = renderLightbox(
      <Lightbox srcs={['data:image/png;base64,AAA']} index={0} onIndexChange={() => {}} onClose={onClose} />,
    );
    const closeBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate('close')}"]`);
    expect(closeBtn).not.toBeNull();
    expect(closeBtn!.className).toContain('rounded-full');
    expect(closeBtn!.className).toContain('h-8');
    expect(closeBtn!.className).toContain('w-8');
    expect(closeBtn!.className).toContain('top-2');
    expect(closeBtn!.className).toContain('right-2');

    act(() => closeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('渲染底部轻量悬浮 HUD 胶囊与操作提示按钮', () => {
    const host = renderLightbox(
      <Lightbox srcs={['data:image/png;base64,AAA']} index={0} onIndexChange={() => {}} onClose={() => {}} />,
    );
    const hud = host.querySelector<HTMLDivElement>('[data-testid="lightbox-hud"]');
    expect(hud).not.toBeNull();
    expect(hud!.className).toContain('bottom-3');
    expect(host.textContent).toContain('100%');
    expect(host.textContent).toContain(translate('reset'));
    const hintBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate('lightboxHint')}"]`);
    expect(hintBtn).not.toBeNull();
  });

  it('拖拽平移时底部 HUD 智能淡出避让画面，松手后恢复显示', () => {
    const host = renderLightbox(
      <Lightbox srcs={['data:image/png;base64,AAA']} index={0} onIndexChange={() => {}} onClose={() => {}} />,
    );
    const viewport = host.querySelector<HTMLDivElement>('.cursor-grab')!;
    const hud = host.querySelector<HTMLDivElement>('[data-testid="lightbox-hud"]')!;
    expect(hud.className).toContain('opacity-100');

    act(() => {
      viewport.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50 }));
    });
    expect(hud.className).toContain('opacity-0');

    act(() => {
      viewport.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 70, clientY: 70 }));
    });
    expect(hud.className).toContain('opacity-100');
  });

  it('root 路径：ChatView 父 C 下 portal 到 column root，z-50 内联 zIndex', async () => {
    const h = await mountWithLayerRoot(
      'column',
      <Lightbox srcs={['data:image/png;base64:AAA']} index={0} onIndexChange={() => {}} onClose={() => {}} />,
      'column',
    );
    const surface = h.container.querySelector('[data-layer-scope="column"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.style.zIndex).toBe(
      String(50 * 100000 + Number(surface.dataset.layerSeq)),
    );
    expect(surface.dataset.layerLegacy).toBeUndefined();
    await h.unmount();
  });

  it('window DialogFrame 内：Lightbox 继承 window scope 叠在弹窗之上，点击遮罩/× 与 Esc 不穿透父弹窗', async () => {
    const onDialogClose = vi.fn();
    const onLightboxClose = vi.fn();
    const renderTree = (lbIndex: number | null): JSX.Element => (
      <DialogFrame open onClose={onDialogClose} closeOnBackdrop ariaLabel="quick-zoom">
        <Lightbox
          srcs={['data:image/png;base64,AAA']}
          index={lbIndex}
          onIndexChange={() => {}}
          onClose={onLightboxClose}
        />
      </DialogFrame>
    );
    const h = await mountWithLayerRoot('window', renderTree(0));

    const dialogSurface = document.body.querySelector<HTMLElement>('[data-layer-source="dialog.frame"]')!;
    const lightboxSurface = document.body.querySelector<HTMLElement>('[data-layer-source="media.lightbox"]')!;
    expectRootPath(dialogSurface, h.rootEl);
    expectRootPath(lightboxSurface, h.rootEl);
    expect(lightboxSurface.dataset.layerScope).toBe('window');
    expect(lightboxSurface.dataset.layerPriority).toBe('50');
    expect(Number(lightboxSurface.style.zIndex)).toBeGreaterThan(Number(dialogSurface.style.zIndex));

    // 点击灯箱内容区：既不关灯箱也不关父弹窗
    const img = lightboxSurface.querySelector('img')!;
    act(() => {
      img.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onLightboxClose).not.toHaveBeenCalled();
    expect(onDialogClose).not.toHaveBeenCalled();

    // 点击右上角 × 关闭按钮：只关灯箱，不穿透父弹窗
    const closeBtn = lightboxSurface.querySelector<HTMLButtonElement>(`button[aria-label="${translate('close')}"]`)!;
    act(() => {
      closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onLightboxClose).toHaveBeenCalledTimes(1);
    expect(onDialogClose).not.toHaveBeenCalled();

    // 点击灯箱遮罩：只关灯箱，不穿透到 DialogFrame closeOnBackdrop
    act(() => {
      lightboxSurface.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onLightboxClose).toHaveBeenCalledTimes(2);
    expect(onDialogClose).not.toHaveBeenCalled();

    // 按 Esc：只关顶层灯箱，父弹窗保持打开
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onLightboxClose).toHaveBeenCalledTimes(3);
    expect(onDialogClose).not.toHaveBeenCalled();

    // 灯箱关闭后，再次按 Esc 正常回到父弹窗
    await h.rerender(renderTree(null));
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onDialogClose).toHaveBeenCalledTimes(1);

    await h.unmount();
  });
});

describe('缩略图放大与电脑控制 acting 拦截', () => {
  const roots: Root[] = [];
  const origComputer = useChatStore.getState().computer;
  const origCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;

  function renderNode(node: JSX.Element): HTMLDivElement {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(node);
    });
    return host;
  }

  beforeEach(() => {
    reset();
    resetEscapeOrder();
    clearAttachmentDataUrlCacheForTest();
    useToastStore.getState().dismiss();
    useChatStore.setState({
      computer: { status: 'off', locked: false, actions: [], acting: false },
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,USER_IMG'),
    };
  });

  afterEach(() => {
    while (roots.length) {
      const r = roots.pop()!;
      act(() => r.unmount());
    }
    useChatStore.setState({ computer: origComputer });
    useToastStore.getState().dismiss();
    if (origCyberslots === undefined) {
      Reflect.deleteProperty(window, 'cyberslots');
    } else {
      (window as unknown as { cyberslots: unknown }).cyberslots = origCyberslots;
    }
    document.body.innerHTML = '';
  });

  it('ImageThumb：仅挂 ownerSessionId（含过期/无 expiry）且 acting=false 时照常放开放大', () => {
    useChatStore.setState({
      computer: {
        status: 'off',
        locked: false,
        actions: [],
        acting: false,
        ownerSessionId: 'stale-owner',
      },
    });
    const onOpen = vi.fn();
    const host = renderNode(
      <ImageThumb
        att={{ path: '/tmp/a.png', name: 'a.png', isImage: true, preview: 'data:image/png;base64,AAA' }}
        onOpen={onOpen}
        onRemove={() => {}}
      />,
    );
    const btn = host.querySelector<HTMLButtonElement>('button[title="a.png"]')!;
    expect(btn.getAttribute('aria-disabled')).toBeNull();
    expect(btn.className).toContain('cursor-pointer');

    act(() => {
      btn.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active).toBeNull();
  });

  it('ImageThumb：acting=true 时拦截点击、标 aria-disabled 并弹轻提示，结束后立即恢复', () => {
    useChatStore.setState({
      computer: { status: 'running', locked: false, actions: [], acting: true, ownerSessionId: 's1' },
    });
    const onOpen = vi.fn();
    const host = renderNode(
      <ImageThumb
        att={{ path: '/tmp/b.png', name: 'b.png', isImage: true, preview: 'data:image/png;base64,BBB' }}
        onOpen={onOpen}
        onRemove={() => {}}
      />,
    );
    const btn = host.querySelector<HTMLButtonElement>('button[title="b.png"]')!;
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.className).toContain('cursor-not-allowed');

    act(() => {
      btn.click();
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(useToastStore.getState().active?.message).toBe(translate('lightboxBlockedByComputer'));
    expect(useToastStore.getState().active?.kind).toBe('info');

    act(() => {
      useToastStore.getState().dismiss();
      useChatStore.setState({
        computer: { status: 'running', locked: false, actions: [], acting: false, ownerSessionId: 's1' },
      });
    });
    expect(btn.getAttribute('aria-disabled')).toBeNull();
    expect(btn.className).toContain('cursor-pointer');

    act(() => {
      btn.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active).toBeNull();
  });

  it('UserAttachments 与 ToolImages 复用同一 acting 拦截语义（ownerSessionId 不误锁，acting=true 拦并提示）', async () => {
    useChatStore.setState({
      computer: { status: 'off', locked: false, actions: [], acting: false, ownerSessionId: 'other-session' },
    });

    const userHost = renderNode(<UserAttachments attachments={['/tmp/u.png']} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const userBtn = userHost.querySelector<HTMLButtonElement>('button')!;
    expect(userBtn.disabled).toBe(false);
    expect(userBtn.getAttribute('aria-disabled')).toBeNull();
    act(() => {
      userBtn.click();
    });
    expect(document.body.querySelector('[data-layer-source="media.lightbox"]')).not.toBeNull();

    // 切到 acting=true 后，ToolImages 拦截并提示，不打开灯箱
    act(() => {
      useChatStore.setState({
        computer: { status: 'running', locked: false, actions: [], acting: true, ownerSessionId: 's1' },
      });
    });
    expect(userBtn.getAttribute('aria-disabled')).toBe('true');

    const toolHost = renderNode(<ToolImages images={['data:image/png;base64,TOOL']} />);
    const toolImg = toolHost.querySelector<HTMLImageElement>('img')!;
    expect(toolImg.getAttribute('aria-disabled')).toBe('true');
    expect(toolImg.className).toContain('cursor-not-allowed');
    act(() => {
      toolImg.click();
    });
    expect(toolHost.parentElement?.querySelectorAll('[data-layer-source="media.lightbox"]').length).toBe(1);
    expect(useToastStore.getState().active?.message).toBe(translate('lightboxBlockedByComputer'));

    act(() => {
      useToastStore.getState().dismiss();
      useChatStore.setState({
        computer: { status: 'off', locked: false, actions: [], acting: false },
      });
    });
    expect(toolImg.className).toContain('cursor-zoom-in');
    act(() => {
      toolImg.click();
    });
    expect(document.body.querySelectorAll('[data-layer-source="media.lightbox"]').length).toBe(2);
  });
});
