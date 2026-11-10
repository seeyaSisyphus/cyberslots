// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import MdLink, { markdownUrlTransform, parseLocalFileHref } from './MdLink';

type AnyBridge = Record<string, unknown>;
const bridge = (): AnyBridge => (window as unknown as { cyberslots?: AnyBridge }).cyberslots ?? {};

describe('parseLocalFileHref', () => {
  it('parses path:line:col', () => {
    expect(parseLocalFileHref('src/renderer/src/App.tsx:12:3')).toMatchObject({
      path: 'src/renderer/src/App.tsx',
      line: 12,
      column: 3,
    });
  });

  it('parses path#L ranges', () => {
    expect(parseLocalFileHref('src/a.ts#L10-L20')).toMatchObject({ path: 'src/a.ts', line: 10, endLine: 20 });
  });

  it('parses file:///C:/ paths and strips leading slash before drive', () => {
    expect(parseLocalFileHref('file:///C:/work/app.ts:5')).toMatchObject({ path: 'C:/work/app.ts', line: 5 });
  });

  it('rejects non-file config-like strings', () => {
    expect(parseLocalFileHref('reasoning: true')).toBeNull();
    expect(parseLocalFileHref('chain_valid')).toBeNull();
  });
});

describe('markdownUrlTransform', () => {
  it('keeps file/custom protocols and Windows drive paths', () => {
    expect(markdownUrlTransform('D:/a/b.html')).toBe('D:/a/b.html');
    expect(markdownUrlTransform('file:///D:/a/b.html')).toBe('file:///D:/a/b.html');
    expect(markdownUrlTransform('vscode://file/D:/a.ts')).toBe('vscode://file/D:/a.ts');
    expect(markdownUrlTransform('src/a.ts:12')).toBe('src/a.ts:12');
  });

  it('blanks script-injection protocols', () => {
    expect(markdownUrlTransform('javascript:alert(1)')).toBe('');
    expect(markdownUrlTransform('java\nscript:alert(1)')).toBe('');
    expect(markdownUrlTransform('vbscript:msgbox(1)')).toBe('');
    expect(markdownUrlTransform('data:text/html,x')).toBe('');
  });
});

function setSession(chatMode: 'work' | 'chat' = 'work'): void {
  useChatStore.setState({
    activeSessionId: 's-test',
    sessions: [{ id: 's-test', chatMode, cwd: 'D:/work' } as never],
    settings: undefined,
  } as never);
}

function installBridge(extra: AnyBridge = {}): AnyBridge {
  const cyberslots: AnyBridge = {
    fsResolve: vi.fn().mockResolvedValue('D:/work/a.ts'),
    openIn: vi.fn().mockResolvedValue(undefined),
    webOpen: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
  (window as unknown as { cyberslots?: AnyBridge }).cyberslots = cyberslots;
  return cyberslots;
}

async function mountLink(href: string, sessionId?: string): Promise<{ root: ReturnType<typeof createRoot>; a: HTMLAnchorElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MdLink href={href} sessionId={sessionId}>link</MdLink>);
  });
  const a = container.querySelector('a');
  if (!a) throw new Error('no anchor');
  return { root, a };
}

describe('MdLink component', () => {
  beforeEach(() => {
    setSession('work');
    installBridge();
  });

  afterEach(() => {
    delete (window as unknown as { cyberslots?: AnyBridge }).cyberslots;
  });

  it('uses browser setting for plain web URL and explicit browser target for Ctrl', async () => {
    useChatStore.setState({ settings: { language: 'zh', browser: { urlOpenPreference: 'external' } } } as never);
    const b = installBridge();
    const { root, a } = await mountLink('https://nodejs.org/', 's-test');
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(true);
    expect(b.openIn).toHaveBeenCalledWith('browser', 'https://nodejs.org/');

    const ctrl = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
    await act(async () => a.dispatchEvent(ctrl));
    expect(ctrl.defaultPrevented).toBe(true);
    expect(b.openIn).toHaveBeenCalledTimes(2);

    await act(async () => root.unmount());
  });

  it('keeps Alt / Ctrl+Shift web gestures going to the built-in browser', async () => {
    const webOpenInPanel = vi.fn();
    useChatStore.setState({ webOpenInPanel } as never);
    const { root, a } = await mountLink('https://nodejs.org/', 's-test');
    const alt = new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true });
    await act(async () => a.dispatchEvent(alt));
    expect(alt.defaultPrevented).toBe(true);
    expect(webOpenInPanel).toHaveBeenCalledWith('s-test', 'https://nodejs.org/');
    webOpenInPanel.mockClear();
    const ctrlShift = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, shiftKey: true });
    await act(async () => a.dispatchEvent(ctrlShift));
    expect(ctrlShift.defaultPrevented).toBe(true);
    expect(webOpenInPanel).toHaveBeenCalledWith('s-test', 'https://nodejs.org/', true);
    await act(async () => root.unmount());
  });

  it('requests workspace file preview on plain local-file click', async () => {
    const b = installBridge();
    const { root, a } = await mountLink('D:/work/a.ts', 's-test');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(b.fsResolve).toHaveBeenCalledWith('s-test', 'D:/work/a.ts');
    await act(async () => { await Promise.resolve(); });
    expect(useChatStore.getState().pendingFilePreview['s-test']?.path).toBe('D:/work/a.ts');
    await act(async () => root.unmount());
  });

  it('多根工作区：非 active 根的绝对路径仍走预览，不再误走 explorer 兜底', async () => {
    useChatStore.setState({
      activeSessionId: 's-test',
      sessions: [{ id: 's-test', chatMode: 'work', cwd: 'D:/work/a', workspaceRoots: ['D:/work/a', 'D:/work/b'] } as never],
      settings: undefined,
    } as never);
    const b = installBridge({ fsResolve: vi.fn().mockResolvedValue('D:/work/b/notes.md') });
    const { root, a } = await mountLink('D:/work/b/notes.md', 's-test');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(ev));
    await act(async () => { await Promise.resolve(); });
    expect(b.openIn).not.toHaveBeenCalled();
    expect(b.fsResolve).toHaveBeenCalledWith('s-test', 'D:/work/b/notes.md');
    expect(useChatStore.getState().pendingFilePreview['s-test']?.path).toBe('D:/work/b/notes.md');
    await act(async () => root.unmount());
  });

  it('多根工作区：相对引用交给主进程按会话全部根解析（wire 不再只传 cwd）', async () => {
    useChatStore.setState({
      activeSessionId: 's-test',
      sessions: [{ id: 's-test', chatMode: 'work', cwd: 'D:/work/a', workspaceRoots: ['D:/work/a', 'D:/work/b'] } as never],
      settings: undefined,
    } as never);
    const b = installBridge({ fsResolve: vi.fn().mockResolvedValue('D:/work/b/config/config.uat.json') });
    const { root, a } = await mountLink('app-api/config/config.uat.json', 's-test');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(ev));
    await act(async () => { await Promise.resolve(); });
    expect(b.fsResolve).toHaveBeenCalledWith('s-test', 'app-api/config/config.uat.json');
    expect(useChatStore.getState().pendingFilePreview['s-test']?.path).toBe('D:/work/b/config/config.uat.json');
    await act(async () => root.unmount());
  });

  it('opens HTML workspace files in built-in browser on Alt and system browser on Ctrl', async () => {
    const webOpenInPanel = vi.fn();
    useChatStore.setState({ webOpenInPanel } as never);
    const b = installBridge({ fsResolve: vi.fn().mockResolvedValue('D:/work/index.html') });
    const { root, a } = await mountLink('D:/work/index.html', 's-test');
    const alt = new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true });
    await act(async () => a.dispatchEvent(alt));
    await act(async () => { await Promise.resolve(); });
    expect(webOpenInPanel).toHaveBeenCalledWith('s-test', 'file:///D:/work/index.html');
    const ctrl = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
    await act(async () => a.dispatchEvent(ctrl));
    await act(async () => { await Promise.resolve(); });
    expect(b.openIn).toHaveBeenCalledWith('browser', 'D:/work/index.html');
    await act(async () => root.unmount());
  });

  it('纯文本类型（md）不再进浏览器：Alt / Ctrl 点击回落预览面板', async () => {
    const webOpenInPanel = vi.fn();
    useChatStore.setState({ webOpenInPanel } as never);
    const b = installBridge({ fsResolve: vi.fn().mockResolvedValue('D:/work/notes.md') });
    const { root, a } = await mountLink('D:/work/notes.md', 's-test');
    for (const mods of [{ altKey: true }, { ctrlKey: true }]) {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, ...mods });
      await act(async () => a.dispatchEvent(ev));
      await act(async () => { await Promise.resolve(); });
      expect(ev.defaultPrevented).toBe(true);
    }
    expect(webOpenInPanel).not.toHaveBeenCalled();
    expect(b.openIn).not.toHaveBeenCalledWith('browser', 'D:/work/notes.md');
    expect(b.fsResolve).toHaveBeenLastCalledWith('s-test', 'D:/work/notes.md');
    expect(useChatStore.getState().pendingFilePreview['s-test']?.path).toBe('D:/work/notes.md');
    await act(async () => root.unmount());
  });

  it('PDF：Alt 也走系统浏览器（内置 WebContentsView 不渲染 PDF）', async () => {
    const webOpenInPanel = vi.fn();
    useChatStore.setState({ webOpenInPanel } as never);
    const b = installBridge({ fsResolve: vi.fn().mockResolvedValue('D:/work/manual.pdf') });
    const { root, a } = await mountLink('D:/work/manual.pdf', 's-test');
    const alt = new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true });
    await act(async () => a.dispatchEvent(alt));
    await act(async () => { await Promise.resolve(); });
    expect(webOpenInPanel).not.toHaveBeenCalled();
    expect(b.openIn).toHaveBeenCalledWith('browser', 'D:/work/manual.pdf');
    await act(async () => root.unmount());
  });

  it('md 链接悬浮提示不再宣传浏览器入口（纯文本只留预览面板一行）', async () => {
    installBridge();
    const { root, a } = await mountLink('D:/work/notes.md', 's-test');
    await act(async () => {
      a.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 12, clientY: 12 }));
      await new Promise((r) => setTimeout(r, 450));
    });
    const tip = document.body.querySelector('[role="tooltip"]');
    expect(tip).not.toBeNull();
    expect(tip?.textContent).toContain('普通点击');
    expect(tip?.textContent).not.toContain('内置浏览器');
    expect(tip?.textContent).not.toContain('系统默认浏览器');
    await act(async () => root.unmount());
    tip?.remove();
  });

  it('falls back to explorer for plain clicks outside the workspace', async () => {
    const b = installBridge();
    const { root, a } = await mountLink('D:/other/a.ts', 's-test');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(b.openIn).toHaveBeenCalledWith('explorer', 'D:/other/a.ts');
    expect(b.fsResolve).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('opens external engine artifact documents in-app instead of falling back to explorer', async () => {
    const agyPlan =
      '/home/user/.config/CyberSlots/antigravity/accounts/slot-2/home/.gemini/antigravity-cli/brain/e7f167a9-4d07-4aa3-9328-02c7083eecbd/engine-compat-final-plan.md';
    const b = installBridge({ fsResolve: vi.fn().mockResolvedValue(agyPlan) });
    const { root, a } = await mountLink(agyPlan, 's-test');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(b.fsResolve).toHaveBeenCalledWith('s-test', agyPlan);
    expect(b.openIn).not.toHaveBeenCalled();
    expect(useChatStore.getState().pendingFilePreview['s-test']?.path).toBe(agyPlan);
    await act(async () => root.unmount());
  });
});

describe('MdLink unsupported', () => {
  it('intercepts unrecognized non-http links', async () => {
    const { root, a } = await mountLink('custom-app://unknown');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => a.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    await act(async () => root.unmount());
  });
});
