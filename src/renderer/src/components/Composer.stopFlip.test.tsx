// @vitest-environment jsdom
/**
 * Composer 右键「翻面中止」彩蛋契约：
 *
 * 执行中且输入框有草稿时，右下角是「加入等待队列」时钟 —— 老交互死角是
 * 「想中止须先把草稿剪切走、停完再贴回」。契约：
 *   ① 右键时钟 → 就地翻面成中止钮（拦截系统菜单，草稿原样保留）；
 *   ② 点击翻面后的中止钮 → 下发停止，草稿仍在输入框里；
 *   ③ 指针移开 → 自动翻回时钟（含翻回入场动画类）；
 *   ④ 已点停止（cancelling）后指针移开不翻回 —— 「正在停止」是唯一反馈；
 *   ⑤ 回合收尾（busy 落）→ 自动翻回常态发送钮；
 *   ⑥ 无回合可停（busy 竞态）时右键不拦截系统菜单。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import Composer from './Composer';

const SID = 's-stop-flip';

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'codex',
  title: '翻面中止',
  cwd: 'C:\\ws',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const cancelMock = vi.fn(async () => undefined);

const clockBtn = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('button[aria-label="加入等待队列"]');
/** 停止钮两种文案都算（常态「停止」/ 已点停止后的「正在停止…」）。 */
const stopBtn = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('button[aria-label="停止"], button[aria-label="正在停止…"]');
const sendBtn = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
const draftText = (): string =>
  container.querySelector<HTMLElement>('[data-composer-input]')?.textContent ?? '';

/** 右键：React onContextMenu 收 contextmenu 原生事件。 */
function rightClick(el: Element): MouseEvent {
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  act(() => {
    el.dispatchEvent(ev);
  });
  return ev;
}

/** 指针离开：React onPointerLeave 由 pointerout 合成（relatedTarget 在元素外）。 */
function pointerLeave(el: Element): void {
  act(() => {
    el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
  });
}

function mount(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<Composer key={SID} sessionId={SID} />);
  });
}

/** Composer 挂载会触达多处 IPC（改动清单 / 合流探活 / 队列对账…）：
 *  Proxy 把未列举的方法全部兑现为 resolve，避免逐个补桩漏一个就崩。 */
function installBridgeStub(): void {
  const fallback = (): Promise<undefined> => Promise.resolve(undefined);
  const bridge = new Proxy(
    { sessionChangesList: vi.fn(async () => []) },
    { get: (target, key) => (key in target ? Reflect.get(target, key) : fallback) },
  );
  // Proxy 在运行时补齐了完整桥面（类型系统看不见），此转换是刻意的。
  window.cyberslots = bridge as unknown as typeof window.cyberslots;
}

beforeEach(() => {
  document.body.innerHTML = '';
  cancelMock.mockClear();
  installBridgeStub();
  useChatStore.setState({
    sessions: [session()],
    activeSessionId: SID,
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
    },
    drafts: { [SID]: '草稿正文' },
    draftAttachments: {},
    draftSegments: {},
    selections: {},
    ui: {},
    goals: {},
    sending: {},
    cancelling: {},
    dispatching: {},
    undoing: {},
    cancelSession: cancelMock,
  } as never);
  mount();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Composer 右键翻面中止', () => {
  it('★ 右键时钟就地翻面成中止钮，草稿原样保留', () => {
    const clock = clockBtn();
    expect(clock, '执行中且有草稿时应显示排队时钟').not.toBeNull();
    expect(stopBtn(), '翻面前不应有中止钮').toBeNull();

    const ev = rightClick(clock!);
    expect(ev.defaultPrevented, '右键应拦截系统菜单').toBe(true);
    expect(stopBtn(), '右键后应翻面为中止钮').not.toBeNull();
    expect(clockBtn(), '时钟应被替换').toBeNull();
    expect(draftText()).toContain('草稿正文');
  });

  it('★ 点击翻面后的中止钮 → 下发停止，且草稿仍在输入框', () => {
    rightClick(clockBtn()!);
    act(() => {
      stopBtn()!.click();
    });
    expect(cancelMock).toHaveBeenCalledTimes(1);
    expect(draftText()).toContain('草稿正文');
  });

  it('★ 指针移开自动翻回时钟（带翻回入场动画类）', () => {
    rightClick(clockBtn()!);
    pointerLeave(stopBtn()!);
    const clock = clockBtn();
    expect(clock, '指针移开后应翻回时钟').not.toBeNull();
    expect(stopBtn()).toBeNull();
    expect(clock!.className).toContain('composer-flip-back');
  });

  it('★ 已点停止后指针移开不翻回 —— 「正在停止」是唯一反馈', () => {
    rightClick(clockBtn()!);
    act(() => {
      useChatStore.setState((s) => ({ cancelling: { ...s.cancelling, [SID]: true } }));
    });
    const stop = stopBtn();
    expect(stop, 'cancelling 期间应显示正在停止钮').not.toBeNull();
    pointerLeave(stop!);
    expect(stopBtn(), 'cancelling 期间指针移开仍应停在停止钮').not.toBeNull();
    expect(clockBtn()).toBeNull();
  });

  it('★ 回合收尾（busy 落）→ 翻面态自动复位为常态发送钮', () => {
    rightClick(clockBtn()!);
    expect(stopBtn()).not.toBeNull();
    act(() => {
      useChatStore.setState({ sessions: [session({ status: 'idle' })] });
    });
    expect(stopBtn()).toBeNull();
    expect(sendBtn(), '空闲后应回落为发送钮').not.toBeNull();
    expect(draftText()).toContain('草稿正文');
  });

  it('★ 无回合可停（busy 竞态）时右键不拦截系统菜单', () => {
    // dispatching 在途（inFlight 但非 busy）：有草稿 → 显示时钟，但无可停对象。
    act(() => {
      useChatStore.setState({
        sessions: [session({ status: 'idle' })],
        dispatching: { [SID]: true },
      });
    });
    const clock = clockBtn();
    expect(clock).not.toBeNull();
    const ev = rightClick(clock!);
    expect(ev.defaultPrevented, '无回合可停应放行系统菜单').toBe(false);
    expect(stopBtn()).toBeNull();
  });
});
