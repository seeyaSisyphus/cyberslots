/**
 * @vitest-environment jsdom
 *
 * 手机端切换引擎与 fork 对话后系统返回键直达首页测试：
 *  - forkChat（创建分支）：调用 session.fork 后使用 replaceState 原位替换当前主会话历史，
 *    而非 pushState 压栈，确保按系统返回键直接退回首页，杜绝回溯至原主会话；
 *  - forkToEngine（切换引擎）：选择目标引擎后抽屉立即收起（清理虚拟历史），
 *    调用 session.forkToEngine 成功后同样以 replaceState 覆盖当前历史；
 *  - 切引擎预检：选中引擎后先 session.engineSwitchPlan 纯测量，over 档不静默
 *    fork 而是弹决策框（取消 / 仅带最近 N 轮），预检本身失败则不挡路退回全量。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';



vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

// callMock 必须在 beforeEach 里重新挂：afterEach 的 vi.restoreAllMocks() 会把
// spy 摘掉（client.call 落回类里返回 {} 的桩），不复挂则第二个用例全部 mock 失效。
let callMock: MockInstance;
const now = 1_700_000_000_000;

function seedSession(
  id: string,
  opts: {
    plan?: 'ok' | 'tight' | 'over' | 'unknown';
    planFails?: boolean;
    /** fork 挂起不返回：用于在 fork 收尾前检查瞬态（如 toast 单槽内容）。 */
    forkHangs?: boolean;
  } = {},
): void {
  useRemoteStore.setState({
    sessionsLoaded: true,
    sessions: [
      {
        id,
        title: '主测试会话',
        engine: 'codex',
        status: 'idle',
        cwd: 'D:/proj',
        updatedAt: now,
        createdAt: now,
      } as never,
    ],
  });
  callMock.mockImplementation((method: string, params?: unknown) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id,
        title: '主测试会话',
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
        capabilities: { fork: true },
      });
    }
    if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'engine.listAvailable') {
      return Promise.resolve([
        { id: 'codex', label: 'Codex', available: true },
        { id: 'kimi', label: 'Kimi', available: true },
        { id: 'opencode', label: 'OpenCode', available: true },
      ]);
    }
    if (method === 'session.fork') {
      return Promise.resolve({
        sessionId: 'fork-sess-999',
        session: {
          id: 'fork-sess-999',
          title: '主测试会话 (分支)',
          engine: 'codex',
          status: 'idle',
          cwd: 'D:/proj',
          createdAt: now + 100,
          updatedAt: now + 100,
        },
      });
    }
    if (method === 'session.engineSwitchPlan') {
      // 切引擎预检（纯测量）：缺省 ok = 全量装得下 → 直接全量切。
      if (opts.planFails) return Promise.reject(new Error('method not found'));
      const tier = opts.plan ?? 'ok';
      return Promise.resolve({
        tier,
        seedChars: 900_000,
        estTokens: 900_000,
        window: tier === 'over' ? 200_000 : 1_000_000,
        turns: 42,
        targetModelId: 'kimi-k2',
        ratio: tier === 'over' ? 4.5 : 0.9,
      });
    }
    if (method === 'session.forkToEngine') {
      if (opts.forkHangs) return new Promise(() => undefined);
      const targetEngine = typeof params === 'object' && params !== null && 'engineId' in params ? String(params.engineId) : 'kimi';
      return Promise.resolve({
        newSessionId: 'engine-sess-888',
        inPlace: false,
        session: {
          id: 'engine-sess-888',
          title: '主测试会话',
          engine: targetEngine,
          status: 'idle',
          cwd: 'D:/proj',
          createdAt: now + 100,
          updatedAt: now + 100,
        },
      });
    }
    return Promise.resolve({});
  });
}

describe('SessionPage fork 与切换引擎返回键历史栈覆盖测试', () => {
  let replaceStateSpy: MockInstance;
  let pushStateSpy: MockInstance;

  beforeEach(() => {
    window.location.hash = '#session/main-sess-1';
    useI18nStore.setState({ locale: 'zh' });
    callMock = vi.spyOn(client, 'call');
    replaceStateSpy = vi.spyOn(history, 'replaceState');
    pushStateSpy = vi.spyOn(history, 'pushState');
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    // 草稿按会话残留会串到后续用例，测试结束清空。
    useRemoteStore.setState({ drafts: {}, draftImages: {}, toast: null });
  });

  it('点击「创建分支」时，成功后调用 replaceState 原位覆盖主会话，不压栈', async () => {
    seedSession('main-sess-1');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });

    // 找到标题按钮打开标题菜单
    const titleBtn = host.querySelector('button[aria-label="对话操作"]');
    expect(titleBtn).not.toBeNull();
    await act(async () => {
      (titleBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // 找到创建分支按钮
    const forkBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建分支'),
    );
    expect(forkBtn).toBeDefined();

    replaceStateSpy.mockClear();
    pushStateSpy.mockClear();

    await act(async () => {
      forkBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    // 验证调用 session.fork
    expect(callMock).toHaveBeenCalledWith('session.fork', { sessionId: 'main-sess-1' }, 120_000);

    // 验证以 replaceState 更新 hash 到新分支，防止后退时回跳到原主会话
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#session/fork-sess-999');

    await act(async () => {
      root.unmount();
    });
  });

  it('切换引擎生成新分支时，抽屉立即关闭，成功后调用 replaceState 原位覆盖主会话', async () => {
    seedSession('main-sess-1');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });

    // 找到标题按钮打开标题菜单
    const titleBtn = host.querySelector('button[aria-label="对话操作"]');
    await act(async () => {
      (titleBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // 「切换引擎」入口 = 输入框控件行的引擎图标钮（标题菜单无此项），点开引擎选择弹层
    const engineMenuBtn = host.querySelector('button[aria-label^="引擎："]');
    expect(engineMenuBtn).not.toBeNull();

    await act(async () => {
      (engineMenuBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });
    // 验证弹窗卡片具有实体背景色与浮层边框、且挂载定位样式，绝非无样式裸露在顶部
    const popupCard = host.querySelector('.pop-in');
    expect(popupCard).not.toBeNull();
    const styleAttr = popupCard?.getAttribute('style') || '';
    expect(styleAttr).toContain('background: var(--bg)');
    expect(styleAttr).toContain('position: fixed');
    expect(popupCard?.classList.contains('border')).toBe(true);


    // 在抽屉中选择 Kimi 引擎
    const kimiBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Kimi'),
    );
    expect(kimiBtn).toBeDefined();

    replaceStateSpy.mockClear();

    await act(async () => {
      kimiBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    // 验证 session.forkToEngine 调用（预检 ok → 显式带全量交接档）
    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'kimi', handover: { mode: 'full' } },
      120_000,
    );

    // 验证以 replaceState 更新 hash 到新会话
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

    await act(async () => {
      root.unmount();
    });
  });

  it('切换引擎生成新分支时，把当前输入框正文与图片草稿复制到新会话，原会话草稿保留', async () => {
    seedSession('main-sess-1');
    const draftImages = [
      { mime: 'image/jpeg', dataBase64: 'ZmFrZQ==', previewUrl: 'data:image/jpeg;base64,ZmFrZQ==' },
    ];
    useRemoteStore.setState({
      drafts: { 'main-sess-1': '把这段草稿带到新引擎' },
      draftImages: { 'main-sess-1': draftImages },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });

    const engineMenuBtn = host.querySelector('button[aria-label^="引擎："]');
    expect(engineMenuBtn).not.toBeNull();
    await act(async () => {
      (engineMenuBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });

    const kimiBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Kimi'),
    );
    expect(kimiBtn).toBeDefined();

    await act(async () => {
      kimiBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(useRemoteStore.getState().drafts['engine-sess-888']).toBe('把这段草稿带到新引擎');
    expect(useRemoteStore.getState().draftImages['engine-sess-888']).toEqual(draftImages);
    // 原会话草稿仍在：切回原会话还能继续编辑，不会被「搬空」。
    expect(useRemoteStore.getState().drafts['main-sess-1']).toBe('把这段草稿带到新引擎');
    expect(useRemoteStore.getState().draftImages['main-sess-1']).toEqual(draftImages);

    await act(async () => {
      root.unmount();
    });
  });

  // ── 切引擎预检（contract：先测量再决策，over 档不静默裁剪）───────────────

  /** 打开引擎选择器并点选目标引擎（含预检 await 的 act 冲刷）。 */
  async function pickEngine(host: HTMLElement, label: string): Promise<void> {
    const engineMenuBtn = host.querySelector('button[aria-label^="引擎："]');
    expect(engineMenuBtn).not.toBeNull();
    await act(async () => {
      (engineMenuBtn as HTMLButtonElement).click();
      await Promise.resolve();
    });
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label),
    );
    expect(btn).toBeDefined();
    await act(async () => {
      btn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  /** 决策框（role=dialog）内按文案找按钮 —— 避免误命中页面内同文案的其它按钮。 */
  function dialogButton(host: HTMLElement, label: string): HTMLButtonElement | undefined {
    const dlg = host.querySelector('[role="dialog"]');
    if (!dlg) return undefined;
    return Array.from(dlg.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label),
    ) as HTMLButtonElement | undefined;
  }

  it("预检 tier='over'：不 fork，弹决策框并摆出实测数字（≈tokens / 窗口 / 占比）", async () => {
    seedSession('main-sess-1', { plan: 'over' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    // 核心断言：over 档绝不静默 fork（主进程会把历史压成有损种子）
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);
    const dlg = host.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('无法整体交接历史');
    expect(dlg!.textContent).toContain('900,000');
    expect(dlg!.textContent).toContain('200,000');
    expect(dlg!.textContent).toContain('450%');
    expect(dialogButton(host, '仅带最近 6 轮')).toBeDefined();
    // 未产生任何会话切换
    expect(replaceStateSpy).not.toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

    await act(async () => {
      root.unmount();
    });
  });

  it("预检 tier='over' 点「仅带最近 N 轮」：以 handover recent/turns=6 发起 forkToEngine", async () => {
    seedSession('main-sess-1', { plan: 'over' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    const recentBtn = dialogButton(host, '仅带最近 6 轮');
    expect(recentBtn).toBeDefined();
    replaceStateSpy.mockClear();

    await act(async () => {
      recentBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'kimi', handover: { mode: 'recent', turns: 6 } },
      120_000,
    );
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

    await act(async () => {
      root.unmount();
    });
  });

  it("预检 tier='over' 点「取消」：既不 fork 也不换会话", async () => {
    seedSession('main-sess-1', { plan: 'over' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    const cancelBtn = dialogButton(host, '取消');
    expect(cancelBtn).toBeDefined();

    await act(async () => {
      cancelBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);
    expect(replaceStateSpy).not.toHaveBeenCalledWith(null, '', '#session/engine-sess-888');
    // 离场动画结束后应真正卸载（轮询而非钉死时长：act 内计时器落点随环境浮动）
    await act(async () => {
      for (let i = 0; i < 40 && host.querySelector('[role="dialog"]'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('预检 RPC 失败（方法不存在/断网）：不挡路，仍按全量交接直切', async () => {
    // fork 挂起：在 fork 收尾前断言瞬态 toast（fork 成功文案会盖掉它）
    seedSession('main-sess-1', { planFails: true, forkHangs: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'kimi', handover: { mode: 'full' } },
      120_000,
    );
    // 失败降级不弹决策框（预检没结论，主进程闸门兜底）
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    // 说明文案必须真的可见：toast 是单槽，若另起一次 showToast 会被「正在分叉到…」
    // 顶掉看不见 —— 故这里断言当前槽位就是降级说明，而不是进度文案。
    expect(useRemoteStore.getState().toast?.message).toBe('预检失败，按全量交接继续');

    await act(async () => {
      root.unmount();
    });
  });

  // ── 预检单飞锁（预检在途不得被第二次触发插队）─────────────────────────────

  /** 重开引擎选择器（预检在途/决策框后都要重新点开工具栏引擎钮）。 */
  async function reopenPicker(host: HTMLElement): Promise<void> {
    const btn = host.querySelector('button[aria-label^="引擎："]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
  }

  function engineButton(host: HTMLElement, label: string): HTMLButtonElement {
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    expect(btn).toBeDefined();
    return btn as HTMLButtonElement;
  }

  it('预检在途：重复点击不发起第二次预检，引擎面板禁用（点击不静默丢失）', async () => {
    seedSession('main-sess-1');
    // 预检挂起：把第一次预检停在「在途」观察后续点击
    const base = callMock.getMockImplementation()!;
    let resolvePlan: ((v: unknown) => void) | null = null;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.engineSwitchPlan') {
        return new Promise((resolve) => {
          resolvePlan = resolve;
        });
      }
      return base(method, params);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    // 同 tick 连点两个引擎：此时 React 还没来得及把 disabled 落到 DOM 上，
    // 全靠预检锁（ref 同步真源）挡住第二次 —— 这是用户双击/快速改点的真实形态。
    await act(async () => {
      const engineMenuBtn = host.querySelector('button[aria-label^="引擎："]') as HTMLButtonElement;
      engineMenuBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      engineButton(host, 'Kimi').click();
      engineButton(host, 'OpenCode').click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(callMock.mock.calls.filter((c) => c[0] === 'session.engineSwitchPlan')).toHaveLength(1);
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);

    // 预检在途重开面板：目标引擎钮全部禁用（锁的界面投影，点击不静默丢失）
    await reopenPicker(host);
    expect(engineButton(host, 'OpenCode').disabled).toBe(true);

    // 结算第一次预检（全量装得下）→ 只 fork 一次，目标仍是第一次点的 Kimi
    await act(async () => {
      resolvePlan!({ tier: 'ok', seedChars: 1000, estTokens: 1000, window: 100_000, turns: 3, targetModelId: 'kimi-k2', ratio: 0.01 });
      await new Promise((r) => setTimeout(r, 20));
    });
    const forks = callMock.mock.calls.filter((c) => c[0] === 'session.forkToEngine');
    expect(forks).toHaveLength(1);
    expect(forks[0]![1]).toMatchObject({ engineId: 'kimi' });

    await act(async () => {
      root.unmount();
    });
  });

  it("预检 over 弹决策框后锁已释放：取消后入口恢复可用，能再次预检", async () => {
    seedSession('main-sess-1', { plan: 'over' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    const cancelBtn = dialogButton(host, '取消');
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      for (let i = 0; i < 40 && host.querySelector('[role="dialog"]'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
    });

    // 取消后必须能再切（锁若留到决策框期，这里就永久禁用了）
    await reopenPicker(host);
    const opencode = engineButton(host, 'OpenCode');
    expect(opencode.disabled).toBe(false);
    await act(async () => {
      opencode.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    const plans = callMock.mock.calls.filter((c) => c[0] === 'session.engineSwitchPlan');
    expect(plans).toHaveLength(2);
    expect(plans[1]![1]).toMatchObject({ engineId: 'opencode' });

    await act(async () => {
      root.unmount();
    });
  });

  it('预检抛错后不卡死入口：仍按全量切，切完还能再次预检', async () => {
    seedSession('main-sess-1', { planFails: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');
    // 预检不可用不挡路：仍以全量档 fork
    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'kimi', handover: { mode: 'full' } },
      120_000,
    );

    // 降级路径同样要放锁：入口恢复可用，第二次选引擎仍会重新预检
    await reopenPicker(host);
    const opencode = engineButton(host, 'OpenCode');
    expect(opencode.disabled).toBe(false);
    await act(async () => {
      opencode.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(callMock.mock.calls.filter((c) => c[0] === 'session.engineSwitchPlan')).toHaveLength(2);

    await act(async () => {
      root.unmount();
    });
  });
});
