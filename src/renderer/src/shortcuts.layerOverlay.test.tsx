// @vitest-environment jsdom
/**
 * shortcuts × layer 浮层集成回归：
 * DialogFrame 打开时，Esc 必须关弹窗而不是收起后台审批；数字键不得误应答，
 * 可打印字符不得穿透到后台 Composer。该用例走真实 installGlobalShortcuts +
 * DialogFrame/useLayerEscape，而不是只测 anyOverlayOpen 的布尔值。
 */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import DialogFrame from './components/DialogFrame';
import { reset } from './layers/layerStore';
import { mountWithLayerRoot, type LayerTestHarness } from './layers/testUtils';
import { installGlobalShortcuts, registerComposerHandler, type ComposerKeyHandler } from './shortcuts';
import { useChatStore } from './store/chatStore';
import { useRaceStore } from './store/raceStore';
import { useWebSendGateStore } from './store/webSendGateStore';

const permission = {
  kind: 'permission',
  requestId: 'req-update-dialog',
  answeredOptionId: undefined,
  options: [{ optionId: 'allow', kind: 'allow' }],
} as unknown as Extract<UnifiedMessage, { kind: 'permission' }>;

let harness: LayerTestHarness | undefined;
let uninstallShortcuts: (() => void) | undefined;
let unregisterComposer: (() => void) | undefined;
let composer: ComposerKeyHandler;
let snoozeDecision: ReturnType<typeof vi.fn>;
let answerPermission: ReturnType<typeof vi.fn>;

async function mountDialog(onClose: () => void): Promise<void> {
  harness = await mountWithLayerRoot(
    'window',
    <DialogFrame open onClose={onClose}>
      <button data-autofocus>later</button>
    </DialogFrame>,
  );
  await act(async () => {
    document.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  reset();
  snoozeDecision = vi.fn();
  answerPermission = vi.fn(async () => undefined);
  useChatStore.setState({
    activeSessionId: 'session-shortcut-layer',
    settingsOpen: false,
    usageOpen: false,
    cronOpen: false,
    archivedOpen: false,
    sidebarSearchOpen: false,
    snoozedDecisions: {},
    ui: { 'session-shortcut-layer': { messages: [permission] } },
    snoozeDecision,
    sessionAnswerPermission: answerPermission,
  } as never);
  useRaceStore.setState({ setupOpen: false, tuneOpen: false, activeRaceId: null });
  useWebSendGateStore.setState({ pending: null });
  composer = { focus: vi.fn(), insertText: vi.fn() };
  unregisterComposer = registerComposerHandler(composer);
  // 与生产一致：App 启动先注册全局快捷键，弹窗后打开才注册 layer Esc。
  uninstallShortcuts = installGlobalShortcuts();
});

afterEach(async () => {
  uninstallShortcuts?.();
  uninstallShortcuts = undefined;
  unregisterComposer?.();
  unregisterComposer = undefined;
  if (harness) await harness.unmount();
  harness = undefined;
  reset();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('shortcuts × DialogFrame layer', () => {
  it('Esc 关闭弹窗，不收起后台待审批卡', async () => {
    const onClose = vi.fn();
    await mountDialog(onClose);
    const target = document.querySelector<HTMLElement>('[data-autofocus]')!;
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(snoozeDecision).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it('数字键与可打印字符都留在弹层内，不应答也不穿透输入', async () => {
    await mountDialog(vi.fn());
    const target = document.querySelector<HTMLElement>('[data-autofocus]')!;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(answerPermission).not.toHaveBeenCalled();
    expect(composer.insertText).not.toHaveBeenCalled();
    expect(snoozeDecision).not.toHaveBeenCalled();
  });
});
