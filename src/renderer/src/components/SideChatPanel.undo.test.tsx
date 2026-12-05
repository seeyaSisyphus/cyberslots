// @vitest-environment jsdom
/**
 * SideChatPanel 回退提问回填契约（2026-10-02 用户报障实证）：
 * 分支面板里点「回退到此处」后，`chatStore.undoToMessage` 把被移除的提问写进
 * `composerDrafts[sessionId]`（nonce 驱动、消费即清）——但该通道此前唯一的消费者
 * 是主 Composer（按**它自己**的 sessionId 取值），分支迷你输入框从不消费，
 * 回退后提问文本直接丢失、永远回不到分支输入框（投递期中止回填同病）。
 *
 * 本文件钉死：
 *  - 分支面板必须把 composerDrafts 回填进**自己的**输入框（文本 + 图片附件）；
 *  - 消费即清（composerDrafts 复位，不重复回填）；
 *  - 不回填其他会话的回退草稿（按 sessionId 隔离）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetSessionSettingControllerForTest } from '../store/sessionSettingController';
import SideChatPanel from './SideChatPanel';

const SID = 's-sidechat-undo';

// jsdom 无 ResizeObserver —— useStickToBottom / ModelPicker 依赖它（与既有 Composer 用例同款补桩）。
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const session = (id: string): SessionMeta => ({
  id,
  engine: 'codex',
  title: id,
  cwd: 'C:\\proj',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: true,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  sidechat: true,
});

let container: HTMLDivElement;
let root: Root;

function textarea(): HTMLTextAreaElement {
  const el = container.querySelector('textarea');
  if (!el) throw new Error('sidechat 输入框未挂载');
  return el;
}

beforeEach(() => {
  document.body.innerHTML = '';
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,AAA='),
      sessionSetMode: vi.fn(async (_sid: string, mode: string) => mode),
    },
    {
      get: (target, key) =>
        key in target
          ? (target as Record<PropertyKey, unknown>)[key]
          : vi.fn(async () => undefined),
    },
  );
  useChatStore.setState({
    sessions: [session(SID)],
    drafts: {},
    draftAttachments: {},
    composerDrafts: {},
    sending: {},
    dispatching: {},
    cancelling: {},
    undoing: {},
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<SideChatPanel sessionId={SID} width={400} />));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('SideChatPanel · 回退提问回填分支输入框', () => {
  it('composerDrafts 到达：文本回填 textarea、图片附件回附件行、消费即清', async () => {
    expect(textarea().value).toBe('');
    act(() => {
      useChatStore.setState((s) => ({
        composerDrafts: {
          ...s.composerDrafts,
          [SID]: { text: '哪个对应实际的id，哪个是显示的名字', attachments: ['C:\\tmp\\shot.png'], nonce: 1 },
        },
      }));
    });
    expect(textarea().value).toBe('哪个对应实际的id，哪个是显示的名字');
    // 消费即清：下一次同值不会重复回填。
    expect(useChatStore.getState().composerDrafts[SID]).toBeUndefined();
    // 图片附件进附件行并异步回填预览（缩略图是真实 img，不是空白占位图标）；
    // act 冲刷读盘 Promise，避免异步回填落在 act 之外。
    await act(async () => {});
    expect(container.querySelector('img[src^="data:image/png"]')).toBeTruthy();
  });

  it('其他会话的回退草稿不回填本分支输入框', () => {
    act(() => {
      useChatStore.setState((s) => ({
        composerDrafts: {
          ...s.composerDrafts,
          's-other-main': { text: '主会话的提问', nonce: 2 },
        },
      }));
    });
    expect(textarea().value).toBe('');
    // 别的会话的草稿不被本面板消费（留给主 Composer）。
    expect(useChatStore.getState().composerDrafts['s-other-main']).toBeTruthy();
  });

  it('连续两次回退：第二次（新 nonce）仍然回填', () => {
    for (const [nonce, text] of [
      [1, '第一版提问'],
      [2, '改过的第二版'],
    ] as const) {
      act(() => {
        useChatStore.setState((s) => ({
          composerDrafts: { ...s.composerDrafts, [SID]: { text, nonce } },
        }));
      });
      expect(textarea().value).toBe(text);
      expect(useChatStore.getState().composerDrafts[SID]).toBeUndefined();
    }
  });
});

describe('SideChatPanel · 权限设置入口', () => {
  it('展示分支继承的权限档，切换时显式带分支 sessionId（绝不串主会话）', async () => {
    resetSessionSettingControllerForTest();
    const sessionSetMode = vi.spyOn(window.cyberslots, 'sessionSetMode').mockResolvedValue('yolo');
    useChatStore.setState({
      activeSessionId: 's-main-parent',
      sessions: [
        { ...session('s-main-parent'), sidechat: undefined, permissionMode: 'default' },
        { ...session(SID), engine: 'codex', permissionMode: 'auto', planMode: false },
      ],
      settings: { language: 'zh' } as never,
    } as never);
    act(() => root.render(<SideChatPanel sessionId={SID} width={360} />));

    const trigger = container.querySelector('button[aria-label="全自动"]') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const menu = document.querySelector('[class~="min-w-40"]') as HTMLElement | null;
    expect(menu).not.toBeNull();
    const options = Array.from(menu!.querySelectorAll('button'));
    expect(options.length).toBe(3);
    await act(async () => {
      options[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(sessionSetMode).toHaveBeenCalledWith(SID, 'yolo');
    sessionSetMode.mockRestore();
    resetSessionSettingControllerForTest();
  });

  it('单档引擎（Pi）在 Sidechat 输入框隐藏权限入口', () => {
    useChatStore.setState({
      sessions: [{ ...session(SID), engine: 'pi', permissionMode: 'default', planMode: false }],
      settings: { language: 'zh' } as never,
    } as never);
    act(() => root.render(<SideChatPanel sessionId={SID} width={360} />));

    expect(container.querySelector('button[aria-label="每次询问"]')).toBeNull();
    expect(container.querySelector('button[aria-label="全自动"]')).toBeNull();
    expect(container.querySelector('button[aria-label="YOLO"]')).toBeNull();
  });
});
