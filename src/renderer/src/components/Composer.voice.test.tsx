// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import type { VoiceClientCallbacks } from '@shared/sttProtocol';
import { useChatStore } from '../store/chatStore';
import { spliceVoiceIntoDraftSnapshot } from '../hooks/useDesktopVoiceInput';
import Composer from './Composer';

const SID = 's-composer-voice';
const SID_B = 's-composer-voice-b';
const roots: Root[] = [];
let mockCardWidth = 800;
let lastVoiceCallbacks: VoiceClientCallbacks | null = null;
const mockStart = vi.fn(async (_sid: string, cb: VoiceClientCallbacks) => {
  lastVoiceCallbacks = cb;
  cb.onReady?.();
});
const mockStop = vi.fn();
const mockAbort = vi.fn();

vi.mock('../services/stt/voiceClient', () => ({
  createDesktopVoiceClientHolder: () => ({
    acquire: () => ({ start: mockStart, stop: mockStop, abort: mockAbort }),
    current: () => ({ start: mockStart, stop: mockStop, abort: mockAbort }),
    stop: mockStop,
    abort: mockAbort,
    release: () => {},
  }),
  resolveLiveOptions: () => ({ languageCodes: [], customVocabulary: [] }),
}));

class FakeResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element): void {
    Object.defineProperty(target, 'clientWidth', { configurable: true, get: () => mockCardWidth });
    this.cb([], this as unknown as ResizeObserver);
  }
  unobserve(): void {}
  disconnect(): void {}
}

function makeMeta(id: string, status: SessionMeta['status'] = 'idle', capabilities?: SessionMeta['capabilities']): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `voice-${id}`,
    cwd: '/tmp/voice',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    capabilities: capabilities ?? ({ goal: true, swarm: false, tower: false } as SessionMeta['capabilities']),
  } as SessionMeta;
}

function setupStore(
  stt?: { enabled: boolean; desktopEnabled?: boolean; provider?: string },
  opts?: { status?: SessionMeta['status']; capabilities?: SessionMeta['capabilities']; dispatching?: boolean },
): void {
  const metaA = makeMeta(SID, opts?.status ?? 'idle', opts?.capabilities);
  const metaB = makeMeta(SID_B, 'idle');
  useChatStore.setState({
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
      engineOrder: ['codex'],
      defaultPermissionMode: 'default',
      stt: stt ? { languageCodes: [], customVocabulary: [], provider: 'tencent-asr', ...stt } : undefined,
    } as never,
    sessions: [metaA, metaB],
    activeSessionId: SID,
    drafts: { [SID]: '', [SID_B]: '' },
    draftAttachments: {},
    draftSegments: {},
    selections: {},
    ui: {
      [SID]: {
        messages: [],
        models: { current: 'sonnet', available: ['sonnet'] },
        modes: { current: 'default', available: ['default', 'auto'], planMode: false },
        commands: [],
        usage: { used: 1000, size: 100000 },
        bgPending: opts?.capabilities?.steer ? { alive: 1, pending: 0 } : undefined,
      },
      [SID_B]: {
        messages: [],
        models: { current: 'sonnet', available: ['sonnet'] },
        modes: { current: 'default', available: ['default', 'auto'], planMode: false },
        commands: [],
        usage: { used: 0, size: 0 },
      },
    },
    goals: {},
    efforts: {},
    sending: {},
    cancelling: {},
    dispatching: opts?.dispatching ? { [SID]: true } : {},
    undoing: {},
    queues: {},
    composerDrafts: {},
    pendingComposerFiles: {},
    codexCatalog: [],
    kimiModels: [],
    claudeModelLabels: {},
    ompCatalog: null,
    dshCatalog: null,
    piModels: [],
  } as never);
}

function mount(sessionId = SID): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<Composer sessionId={sessionId} />);
  });
  return { container, root };
}

function plusButton(container: HTMLElement): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.querySelector('svg.lucide-plus'),
  );
  if (!btn) throw new Error('+ button not found');
  return btn;
}

function installCyberslots(sessionPrompt = vi.fn().mockResolvedValue(undefined)): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {
      sessionChangesList: vi.fn(async () => []),
      onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
      sessionPrompt,
      sessionSteer: vi.fn().mockResolvedValue(undefined),
      xagentComposerPresence: vi.fn(),
    },
    { get: (t, k) => (k in t ? Reflect.get(t, k) : () => Promise.resolve(undefined)) },
  );
}

beforeEach(() => {
  mockCardWidth = 800;
  lastVoiceCallbacks = null;
  mockStart.mockClear();
  mockStop.mockClear();
  mockAbort.mockClear();
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  installCyberslots();
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('Composer · 桌面端语音输入与窄宽退避', () => {
  it('桌面语音开关关闭时不显示内联麦克风也不进 + 菜单', () => {
    setupStore({ enabled: true, desktopEnabled: false });
    const { container } = mount();
    const micWrapper = container.querySelector('[data-voice-mic-btn]')?.closest('[data-composer-bar-item]');
    expect(micWrapper?.getAttribute('data-composer-bar-item')).toBe('hidden');
    act(() => plusButton(container).click());
    expect(document.querySelector('[data-testid="add-menu-voice"]')).toBeNull();
  });

  it('宽屏开启桌面语音时显示内联麦克风且不重复进入 + 菜单', () => {
    mockCardWidth = 800;
    setupStore({ enabled: true, desktopEnabled: true });
    const { container } = mount();
    const micWrapper = container.querySelector('[data-voice-mic-btn]')?.closest('[data-composer-bar-item]');
    expect(micWrapper?.getAttribute('data-composer-bar-item')).toBe('visible');
    act(() => plusButton(container).click());
    expect(document.querySelector('[data-testid="add-menu-voice"]')).toBeNull();
  });

  it('窄宽时退避进 + 菜单，点击菜单项启动录音并强制显示内联停止按钮，点击浮层完成停止结算', async () => {
    mockCardWidth = 340;
    setupStore({ enabled: true, desktopEnabled: true });
    const { container } = mount();

    const micWrapperBefore = container.querySelector('[data-voice-mic-btn]')?.closest('[data-composer-bar-item]');
    expect(micWrapperBefore?.getAttribute('data-composer-bar-item')).toBe('hidden');

    act(() => plusButton(container).click());
    const menuVoice = document.querySelector<HTMLButtonElement>('[data-testid="add-menu-voice"]');
    expect(menuVoice).not.toBeNull();

    await act(async () => {
      menuVoice!.click();
    });

    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-voice-overlay]')).not.toBeNull();
    const micBtnActive = container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="active"]');
    expect(micBtnActive).not.toBeNull();
    expect(micBtnActive!.closest('[data-composer-bar-item]')?.getAttribute('data-composer-bar-item')).toBe('visible');

    act(() => {
      lastVoiceCallbacks?.onInterim?.('你好世界', 1);
    });
    expect(container.querySelector('[data-voice-overlay]')?.textContent).toContain('你好世界');

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.disabled).toBe(false);

    act(() => {
      container.querySelector<HTMLElement>('[data-voice-overlay]')!.click();
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
    act(() => {
      lastVoiceCallbacks?.onStopped?.();
    });
    expect(container.querySelector('[data-voice-overlay]')).toBeNull();
    expect(container.querySelector('[data-composer-input]')?.textContent).toBe('你好世界');
  });

  it('录音期间关闭 desktopEnabled 或 enabled 会立即结算并 abort 释放麦克风', async () => {
    setupStore({ enabled: true, desktopEnabled: true });
    const { container } = mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('关闭前说的话', 1);
    });
    expect(container.querySelector('[data-voice-overlay]')).not.toBeNull();

    act(() => {
      useChatStore.setState((s) => ({
        settings: { ...s.settings!, stt: { ...s.settings!.stt!, desktopEnabled: false } },
      }));
    });
    expect(mockAbort).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-voice-overlay]')).toBeNull();
    expect(container.querySelector('[data-composer-input]')?.textContent).toBe('关闭前说的话');

    // 重新开启后再测试关闭总开关 enabled
    mockAbort.mockClear();
    act(() => {
      useChatStore.setState((s) => ({
        settings: { ...s.settings!, stt: { ...s.settings!.stt!, desktopEnabled: true } },
      }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('总开关前文本', 1);
    });
    act(() => {
      useChatStore.setState((s) => ({
        settings: { ...s.settings!, stt: { ...s.settings!.stt!, enabled: false } },
      }));
    });
    expect(mockAbort).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-voice-overlay]')).toBeNull();
    expect(container.querySelector('[data-composer-input]')?.textContent).toContain('总开关前文本');
  });

  it('录音期间直接点发送会同步结算在途转写文本并提交', async () => {
    const sessionPrompt = vi.fn().mockResolvedValue(undefined);
    installCyberslots(sessionPrompt);
    setupStore({ enabled: true, desktopEnabled: true });
    const { container } = mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('马上发送这句话', 1);
    });
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
    });
    expect(sessionPrompt).toHaveBeenCalledTimes(1);
    expect(sessionPrompt.mock.calls[0]?.[0]?.text).toBe('马上发送这句话');
    expect(container.querySelector('[data-voice-overlay]')).toBeNull();
  });

  it('引擎 running / dispatching / injectable 且仅有在途语音文本时显示排队或注入钮而非停止钮', async () => {
    // 1. running -> 加入等待队列
    const enqueueTo = vi.fn().mockResolvedValue(true);
    const sessionSteer = vi.fn().mockResolvedValue(undefined);
    setupStore({ enabled: true, desktopEnabled: true }, { status: 'running' });
    useChatStore.setState({ enqueueTo, sessionSteer } as never);
    const { container, root } = mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('排队语音消息', 1);
    });
    const queueBtn = container.querySelector<HTMLButtonElement>('button[aria-label="加入等待队列"]')!;
    expect(queueBtn).not.toBeNull();
    await act(async () => {
      queueBtn.click();
    });
    expect(enqueueTo).toHaveBeenCalledWith(SID, '排队语音消息', undefined, undefined, {
      raceHandoffEligible: true,
    });
    act(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);

    // 2. dispatching -> 加入等待队列
    const enqueueTo2 = vi.fn().mockResolvedValue(true);
    setupStore({ enabled: true, desktopEnabled: true }, { status: 'idle', dispatching: true });
    useChatStore.setState({ enqueueTo: enqueueTo2 } as never);
    const m2 = mount();
    await act(async () => {
      m2.container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('投递中排队消息', 1);
    });
    expect(m2.container.querySelector('button[aria-label="加入等待队列"]')).not.toBeNull();
    act(() => m2.root.unmount());
    roots.splice(roots.indexOf(m2.root), 1);

    // 3. injectable (steer + alive bg) -> 注入当前回合
    const steerLive3 = vi.fn().mockResolvedValue('steered');
    setupStore(
      { enabled: true, desktopEnabled: true },
      { status: 'running', capabilities: { goal: true, swarm: false, tower: false, steer: true } as SessionMeta['capabilities'] },
    );
    useChatStore.setState({ steerLive: steerLive3 } as never);
    const m3 = mount();
    await act(async () => {
      m3.container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('注入语音消息', 1);
    });
    const steerBtn = m3.container.querySelector<HTMLButtonElement>('button[aria-label="注入当前回合"]')!;
    expect(steerBtn).not.toBeNull();
    await act(async () => {
      steerBtn.click();
    });
    expect(steerLive3).toHaveBeenCalledWith(SID, '注入语音消息', undefined, undefined, undefined, undefined);
  });

  it('无 key 复用 Composer 切换会话 A → B → A 时，A 的在途语音文本完整保留不丢失不串写', async () => {
    setupStore({ enabled: true, desktopEnabled: true });
    const { container, root } = mount(SID);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('属于A的语音', 1);
    });

    // 无 key 复用同一 Composer 实例切换 sessionId: SID -> SID_B
    act(() => {
      root.render(<Composer sessionId={SID_B} />);
    });
    expect(mockAbort).toHaveBeenCalled();
    expect(useChatStore.getState().drafts[SID]).toBe('属于A的语音');
    expect(useChatStore.getState().drafts[SID_B]).toBe('');

    // 切回 SID 仍可看到完整草稿
    act(() => {
      root.render(<Composer sessionId={SID} />);
    });
    expect(container.querySelector('[data-composer-input]')?.textContent).toBe('属于A的语音');
  });

  it('spliceVoiceIntoDraftSnapshot 原位插入语音文本并完整保留行内胶囊拓扑与两侧锚点', () => {
    const fileChip = { type: 'file' as const, name: 'a.ts', path: '/tmp/a.ts', dir: false };
    const res = spliceVoiceIntoDraftSnapshot(
      {
        text: '请看 这里',
        segments: [
          { type: 'text', text: '请看 ' },
          fileChip,
          { type: 'text', text: '这里' },
        ],
      },
      { start: 3, end: 3, startChips: 0, endChips: 0 },
      '这个文件',
    );
    expect(res.text).toBe('请看 这个文件这里');
    expect(res.segments.segments).toEqual([
      { type: 'text', text: '请看 这个文件' },
      fileChip,
      { type: 'text', text: '这里' },
    ]);

    // 尾胶囊无选区追加：必须落在胶囊之后而非前面
    const trailing = spliceVoiceIntoDraftSnapshot(
      { text: 'hi', segments: [{ type: 'text', text: 'hi' }, fileChip] },
      null,
      'yo',
    );
    expect(trailing.segments.segments).toEqual([
      { type: 'text', text: 'hi' },
      fileChip,
      { type: 'text', text: ' yo' },
    ]);

    // 单首胶囊：无选区追加落胶囊后；startChips=0 明确插在胶囊前
    const leadAppend = spliceVoiceIntoDraftSnapshot(
      { text: '', segments: [fileChip] },
      null,
      'hello',
    );
    expect(leadAppend.segments.segments).toEqual([fileChip, { type: 'text', text: 'hello' }]);

    const leadBefore = spliceVoiceIntoDraftSnapshot(
      { text: '', segments: [fileChip] },
      { start: 0, end: 0, startChips: 0, endChips: 0 },
      'hello',
    );
    expect(leadBefore.segments.segments).toEqual([{ type: 'text', text: 'hello' }, fileChip]);

    // 跨胶囊选区：保留中间胶囊，仅替换前后文字（英文字母与 X 之间按 spliceVoiceText 规则补空格）
    const spanned = spliceVoiceIntoDraftSnapshot(
      { text: 'abcd', segments: [{ type: 'text', text: 'ab' }, fileChip, { type: 'text', text: 'cd' }] },
      { start: 1, end: 3, startChips: 0, endChips: 1 },
      'X',
    );
    expect(spanned.segments.segments).toEqual([
      { type: 'text', text: 'a X ' },
      fileChip,
      { type: 'text', text: 'd' },
    ]);

    // 紧接胶囊后的非折叠选区替换必须留在胶囊右侧
    const afterChipReplace = spliceVoiceIntoDraftSnapshot(
      { text: 'hiworld', segments: [{ type: 'text', text: 'hi' }, fileChip, { type: 'text', text: 'world' }] },
      { start: 2, end: 7, startChips: 1, endChips: 1 },
      'Alice',
    );
    expect(afterChipReplace.segments.segments).toEqual([
      { type: 'text', text: 'hi' },
      fileChip,
      { type: 'text', text: ' Alice' },
    ]);
    expect(afterChipReplace.cursorChips).toBe(1);
  });

  it('带胶囊草稿录音中变为 archived 时不丢语音文本，浮层仅在自身内存在选区时跳过停录', async () => {
    setupStore({ enabled: true, desktopEnabled: true });
    useChatStore.setState({
      drafts: { [SID]: '前缀', [SID_B]: '' },
      draftSegments: {
        [SID]: {
          text: '前缀',
          segments: [
            { type: 'text', text: '前缀' },
            { type: 'file', name: 'a.ts', path: '/tmp/a.ts', dir: false },
          ],
        },
      },
      draftAttachments: {
        [SID]: [{ name: 'a.ts', path: '/tmp/a.ts', dir: false, isImage: false }],
      },
    } as never);
    const { container, root } = mount(SID);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('锁定前说完的话', 1);
    });

    // 外部（浮层外）留有选区时点击浮层仍正常触发停录
    const outside = document.createElement('div');
    outside.textContent = 'outside text';
    document.body.appendChild(outside);
    const range = document.createRange();
    range.setStart(outside.firstChild!, 0);
    range.setEnd(outside.firstChild!, 7);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    act(() => {
      container.querySelector<HTMLElement>('[data-voice-overlay]')!.click();
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
    sel?.removeAllRanges();
    outside.remove();

    // 归档（meta.archived=true → ChipInput disabled=true）触发 resetVoiceInput，随后卸载也不得丢语音文本或打乱胶囊拓扑
    act(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === SID ? { ...m, archived: true } : m)),
      }));
    });
    expect(useChatStore.getState().drafts[SID]).toContain('锁定前说完的话');
    expect(useChatStore.getState().draftSegments[SID]?.text).toContain('锁定前说完的话');
    act(() => {
      root.unmount();
    });
    roots.splice(roots.indexOf(root), 1);
    expect(useChatStore.getState().drafts[SID]).toContain('锁定前说完的话');
    expect(useChatStore.getState().draftSegments[SID]?.segments.some((seg) => seg.type === 'file' && seg.path === '/tmp/a.ts')).toBe(true);
  });

  it('带胶囊草稿录音中同 tick 归档并立即卸载（Path B）仍保留语音文本与胶囊拓扑', async () => {
    setupStore({ enabled: true, desktopEnabled: true });
    useChatStore.setState({
      drafts: { [SID]: '前缀', [SID_B]: '' },
      draftSegments: {
        [SID]: {
          text: '前缀',
          segments: [
            { type: 'text', text: '前缀' },
            { type: 'file', name: 'a.ts', path: '/tmp/a.ts', dir: false },
          ],
        },
      },
      draftAttachments: {
        [SID]: [{ name: 'a.ts', path: '/tmp/a.ts', dir: false, isImage: false }],
      },
    } as never);
    const { container, root } = mount(SID);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    act(() => {
      lastVoiceCallbacks?.onInterim?.('同帧归档语音', 1);
    });
    // 同一个 act 内先置 archived 再立即 unmount（模拟 setText 尚未提交的竞态）
    act(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === SID ? { ...m, archived: true } : m)),
      }));
      root.unmount();
    });
    roots.splice(roots.indexOf(root), 1);
    expect(useChatStore.getState().drafts[SID]).toContain('同帧归档语音');
    expect(useChatStore.getState().draftSegments[SID]?.text).toContain('同帧归档语音');
    expect(useChatStore.getState().draftSegments[SID]?.segments.some((seg) => seg.type === 'file' && seg.path === '/tmp/a.ts')).toBe(true);
  });

  it('无 key 切入无 draftSegments 但含非图片 draftAttachments 的会话 B 保留附件，切入 archived B 不泄漏 A 胶囊', async () => {
    setupStore({ enabled: true, desktopEnabled: true });
    useChatStore.setState({
      drafts: { [SID]: '甲', [SID_B]: '乙' },
      draftSegments: {
        [SID]: {
          text: '甲',
          segments: [
            { type: 'text', text: '甲' },
            { type: 'file', name: 'a.ts', path: '/tmp/a.ts', dir: false },
          ],
        },
      },
      draftAttachments: {
        [SID]: [{ name: 'a.ts', path: '/tmp/a.ts', dir: false, isImage: false }],
        [SID_B]: [{ name: 'b.ts', path: '/tmp/b.ts', dir: false, isImage: false }],
      },
    } as never);
    const { container, root } = mount(SID);
    expect(container.querySelector('[data-filepath="/tmp/a.ts"]')).not.toBeNull();

    act(() => {
      root.render(<Composer sessionId={SID_B} />);
    });
    expect(container.querySelector('[data-filepath="/tmp/a.ts"]')).toBeNull();
    expect(container.querySelector('[data-filepath="/tmp/b.ts"]')).not.toBeNull();

    act(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === SID ? { ...m, archived: true } : m)),
      }));
      root.render(<Composer sessionId={SID} />);
    });
    expect(container.querySelector('[data-filepath="/tmp/b.ts"]')).toBeNull();
  });

  it('窄宽隐藏内联麦克风时容器标 inert/aria-hidden；无 key 切换带胶囊会话 A → B → A 不泄漏胶囊', async () => {
    mockCardWidth = 340;
    setupStore({ enabled: true, desktopEnabled: true });
    useChatStore.setState({
      drafts: { [SID]: '前缀', [SID_B]: '' },
      draftSegments: {
        [SID]: {
          text: '前缀',
          segments: [
            { type: 'text', text: '前缀' },
            { type: 'file', name: 'a.ts', path: '/tmp/a.ts', dir: false },
          ],
        },
      },
      draftAttachments: {
        [SID]: [{ name: 'a.ts', path: '/tmp/a.ts', dir: false, isImage: false }],
      },
    } as never);
    const { container, root } = mount(SID);
    const hiddenWrap = container.querySelector('[data-voice-mic-btn]')?.closest('[data-composer-bar-item]');
    expect(hiddenWrap?.getAttribute('aria-hidden')).toBe('true');
    expect(hiddenWrap?.hasAttribute('inert')).toBe(true);
    expect(container.querySelector('[data-filepath="/tmp/a.ts"], [data-path="/tmp/a.ts"]')).not.toBeNull();

    // 切到 B：B 的 DOM 与 draftSegments 不得携带 A 的胶囊
    act(() => {
      root.render(<Composer sessionId={SID_B} />);
    });
    expect(container.querySelector('[data-filepath="/tmp/a.ts"], [data-path="/tmp/a.ts"]')).toBeNull();
    expect(useChatStore.getState().draftSegments[SID_B]?.segments ?? []).toEqual([]);

    // 切回 A：胶囊仍在
    act(() => {
      root.render(<Composer sessionId={SID} />);
    });
    expect(container.querySelector('[data-filepath="/tmp/a.ts"], [data-path="/tmp/a.ts"]')).not.toBeNull();
  });

  it('删除会话后卸载不得复活孤儿草稿；录音期间空 Enter 不中断录音', async () => {
    setupStore({ enabled: true, desktopEnabled: true });
    const { container, root } = mount(SID);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-voice-mic-btn="idle"]')!.click();
    });
    // 静音录音中按 Enter（无任何文本/附件）不得停止录音
    const input = container.querySelector<HTMLElement>('[data-composer-input]')!;
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(mockStop).not.toHaveBeenCalled();

    // 收到识别文本后删除会话并卸载，不得写回已删除会话草稿
    act(() => {
      lastVoiceCallbacks?.onInterim?.('即将丢弃的孤儿文字', 1);
      useChatStore.setState((s) => ({
        sessions: s.sessions.filter((m) => m.id !== SID),
        drafts: { [SID_B]: '' },
      }));
    });
    act(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    expect(useChatStore.getState().drafts[SID]).toBeUndefined();
  });
});
