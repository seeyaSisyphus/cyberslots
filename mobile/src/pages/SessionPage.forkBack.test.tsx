/**
 * @vitest-environment jsdom
 *
 * 手机端切换引擎与 fork 对话后系统返回键直达首页测试：
 *  - forkChat（创建分支）：调用 session.fork 后使用 replaceState 原位替换当前主会话历史，
 *    而非 pushState 压栈，确保按系统返回键直接退回首页，杜绝回溯至原主会话；
 *  - forkToEngine（切换引擎）：选择目标引擎后抽屉立即收起（清理虚拟历史），
 *    调用 session.forkToEngine 成功后同样以 replaceState 覆盖当前历史；
 *  - 切引擎预检：选中引擎后先 session.engineSwitchPlan 纯测量，over 档不静默
 *    fork 而是弹决策框（预检给了 Fit 才有「正文全留」档，否则只剩「取消」——
 *    2026-09-27 下线的「仅带最近 N 轮」不再出现），预检本身失败则不挡路退回全量。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';



vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { clearMobileHostCaches } from '../services/mobileHostCaches';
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
    /** over 档时随预检一并给出「正文全留」档的取舍（keepProseFit）：
     *  true = 窗口已知，可提供该档；缺省/false = 不给该档（决策框只剩「取消」）。 */
    fit?: boolean;
    /** 原生交接可用：over 且估算 > 模型窗口时仅在具备超窗自救出路时才放行直切。 */
    nativeCapable?: boolean;
    /** 目标引擎支持超窗分片压缩（如 omp）。 */
    overflowCompactable?: boolean;
    /** 目标引擎目录/已学最大可用模型窗口（> estTokens 时允许切后换模型自救）。 */
    maxModelWindow?: number;
    /** 覆盖预检的估算/窗口（预留带用例：estTokens ≤ window 但 > 0.75W）。 */
    estTokens?: number;
    window?: number;
    /** 目标模型明确不在目录：应阻断并 toast，不弹 over 框。 */
    targetModelIssue?: 'not-in-catalog';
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
        { id: 'opencode', label: 'opencode', available: true },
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
      const estTokens = opts.estTokens ?? 900_000;
      const window = opts.window ?? (tier === 'over' ? 200_000 : 1_000_000);
      return Promise.resolve({
        tier,
        seedChars: 900_000,
        estTokens,
        window,
        turns: 42,
        targetModelId: 'kimi-k2',
        ratio: estTokens / window,
        ...(opts.nativeCapable ? { nativeCapable: true } : {}),
        ...(opts.overflowCompactable ? { overflowCompactable: true } : {}),
        ...(opts.maxModelWindow !== undefined ? { maxModelWindow: opts.maxModelWindow } : {}),
        ...(opts.targetModelIssue ? { targetModelIssue: opts.targetModelIssue } : {}),
        // 「正文全留」档的真实取舍（与主进程 keepProseFitFor 同形）。
        ...(opts.fit && tier === 'over'
          ? {
              keepProseFit: {
                seedChars: 151_000,
                budgetChars: 150_000,
                keptToolOutputs: 24,
                droppedToolOutputs: 7,
                droppedTurns: 0,
                truncated: false,
                keptSubagentOutputs: 3,
              },
            }
          : {}),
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
    useRemoteStore.setState({ engines: [] });
    // 引擎清单是模块级 TTL 缓存：不在这里清，前一用例写入的 codex/kimi/opencode
    // 会让后续用例的补拉全部短路（listCalls 恒为 0、DSH 按钮缺失）。
    clearMobileHostCaches('host-reset');
    callMock = vi.spyOn(client, 'call');
    // vitest 4 起 vi.restoreAllMocks() 不再重置 automock 的状态，且对**已是 mock** 的
    // 方法再 spyOn 会返回同一个实例（实测 spy === client.call 为 true）。两者叠加
    // 会让 callMock.mock.calls 跨用例累积（断言「只调用 N 次」的用例收到 11 次）。
    // 故在此显式清一次历史；实现由各用例的 seedSession 重新挂载，不受影响。
    callMock.mockClear();
    replaceStateSpy = vi.spyOn(history, 'replaceState');
    pushStateSpy = vi.spyOn(history, 'pushState');
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    // 草稿及引擎清单缓存按会话残留会串到后续用例，测试结束清空。
    useRemoteStore.setState({ drafts: {}, draftImages: {}, toast: null, engines: [], connState: 'disconnected' });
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
    const popupCard = Array.from(host.querySelectorAll('.pop-in')).find((el) => el.textContent?.includes('切换引擎'));
    expect(popupCard).toBeDefined();
    const styleAttr = popupCard?.getAttribute('style') || '';
    expect(styleAttr).toContain('background: var(--bg)');
    expect(styleAttr).toContain('position: fixed');
    expect(popupCard?.classList.contains('border')).toBe(true);
    expect(popupCard?.classList.contains('border-line/60')).toBe(true);
    expect(popupCard?.classList.contains('popup-ambient-shadow')).toBe(true);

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
    const dlg = document.body.querySelector('[role="dialog"]');
    if (!dlg) return undefined;
    return Array.from(dlg.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label),
    ) as HTMLButtonElement | undefined;
  }

  it("预检 tier='over'：不 fork，弹决策框并摆出实测数字（字符 / 窗口 / 占比）", async () => {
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
    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('无法整体交接历史');
    expect(dlg!.textContent).toContain('900,000');
    expect(dlg!.textContent).toContain('200,000');
    expect(dlg!.textContent).toContain('450%');
    // 本 fixture 无 keepProseFit → 决策框里既没有「正文全留」也没有已下线的
    // 「仅带最近 N 轮」，确认键不渲染：只剩「取消」一条出路（不会静默替用户选）。
    expect(dlg!.textContent).not.toContain('仅带最近');
    expect([...dlg!.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['取消']);
    // 未产生任何会话切换
    expect(replaceStateSpy).not.toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

    await act(async () => {
      root.unmount();
    });
  });

  it("预检 tier='over' 但 nativeCapable 且有更大可用模型/超窗压缩：不弹框，直接全量 fork（原生交接）", async () => {
    seedSession('main-sess-1', { plan: 'over', nativeCapable: true, maxModelWindow: 1_000_000 });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    const fork = callMock.mock.calls.find((c) => c[0] === 'session.forkToEngine');
    expect(fork).toBeDefined();
    expect(fork![1]).toMatchObject({ handover: { mode: 'full' } });

    await act(async () => {
      root.unmount();
    });
  });

  it("★ 预检 tier='over' + nativeCapable 但无超窗压缩且无更大可用模型：应阻断并弹决策框", async () => {
    seedSession('main-sess-1', {
      plan: 'over',
      nativeCapable: true,
      estTokens: 1_800_000,
      window: 1_000_000,
      maxModelWindow: 1_000_000,
      fit: true,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it("预检 tier='over' + nativeCapable 但估算未超模型窗口（预留带）：仍弹决策框、不 fork", async () => {
    // 行条只在 used>size 时出现；预留带切过去没有提示 → 必须交决策框。
    seedSession('main-sess-1', { plan: 'over', nativeCapable: true, estTokens: 150_000, window: 200_000 });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it("目标模型不在目录：不弹 over 框、不 fork，给可行动 toast", async () => {
    seedSession('main-sess-1', { plan: 'ok', targetModelIssue: 'not-in-catalog' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);
    expect(useRemoteStore.getState().toast?.message).toContain('不在目标引擎的模型目录里');

    await act(async () => {
      root.unmount();
    });
  });

  it("预检 tier='over' 无 keepProseFit：确认键不渲染，绝不发起 fork", async () => {
    // 2026-09-27 前这里点的是「仅带最近 N 轮」。该档已下线，而「正文全留」需要预检
    // 给出 Fit（预算分母是窗口）—— 两条路都不通时**不能**留一个「确定」：全量种子已
    // 超窗，切过去第一条请求必被拒，摆一个注定失败的键只会让人以为还有无损出路。
    seedSession('main-sess-1', { plan: 'over' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dialogButton(host, '正文全留')).toBeUndefined();
    expect(dialogButton(host, '仅带最近')).toBeUndefined();
    expect(dialogButton(host, '确定')).toBeUndefined();
    expect([...dlg!.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['取消']);
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);
    expect(replaceStateSpy).not.toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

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
      for (let i = 0; i < 40 && document.body.querySelector('[role="dialog"]'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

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
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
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
      engineButton(host, 'opencode').click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(callMock.mock.calls.filter((c) => c[0] === 'session.engineSwitchPlan')).toHaveLength(1);
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);

    // 预检在途重开面板：目标引擎钮全部禁用（锁的界面投影，点击不静默丢失）
    await reopenPicker(host);
    expect(engineButton(host, 'opencode').disabled).toBe(true);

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
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    const cancelBtn = dialogButton(host, '取消');
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      for (let i = 0; i < 40 && document.body.querySelector('[role="dialog"]'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
    });

    // 取消后必须能再切（锁若留到决策框期，这里就永久禁用了）
    await reopenPicker(host);
    const opencode = engineButton(host, 'opencode');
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
    const opencode = engineButton(host, 'opencode');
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

  it("预检 over 给出 keepProseFit：框里摆出该档真实取舍，点「正文全留」以 keep-prose 档 fork", async () => {
    seedSession('main-sess-1', { plan: 'over', fit: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    const text = dlg!.textContent ?? '';
    // 该档按钮带真实条数；说明里摆出留几条、丢几条、子代理全留、本档实际 tokens。
    expect(text).toContain('正文全留（保留 24 条完整输出）');
    expect(text).toContain('全部 42 轮的提问与回答、每条工具调用的标题都会带过去');
    expect(text).toContain('较早的 7 条工具输出只保留标题行与改动标记');
    expect(text).toContain('子代理/任务卡结论 3 条不受裁剪');
    expect(text).toContain('151,000');
    // 视觉子系统已移除：不再出现「含图会话条数只是上界」的披露（加回 → 红）。
    expect(text).not.toContain('预检不做图片转写');
    // 不再出现「先压缩再试」那条无效建议（种子由 IR 历史全量重建，压缩不改交接量）。
    expect(text).not.toContain('压缩');
    // 有该档时确认键同样不渲染：除「取消」外**不存在第二条出路**（不存在「仍然全量切」）。
    expect(dialogButton(host, '确定')).toBeUndefined();
    expect(dialogButton(host, '仅带最近')).toBeUndefined();
    replaceStateSpy.mockClear();

    const keepBtn = dialogButton(host, '正文全留');
    expect(keepBtn).toBeDefined();
    await act(async () => {
      keepBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'kimi', handover: { mode: 'keep-prose' } },
      120_000,
    );
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#session/engine-sess-888');

    await act(async () => {
      root.unmount();
    });
  });

  it('预检 over 但无 keepProseFit → 不提供该档，也不再有确认键（只剩「取消」）', async () => {
    seedSession('main-sess-1', { plan: 'over' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
    });
    await pickEngine(host, 'Kimi');

    const dlg = document.body.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent ?? '').not.toContain('正文全留');
    expect(dialogButton(host, '正文全留')).toBeUndefined();
    // 「仅带最近 N 轮」已下线，确认键随之整颗消失（见上一个用例的取舍说明）
    expect(dialogButton(host, '仅带最近')).toBeUndefined();
    expect(dialogButton(host, '确定')).toBeUndefined();
    expect([...dlg!.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['取消']);

    await act(async () => {
      root.unmount();
    });
  });

  function waitMs(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  it('切换引擎弹层复用 EnginePicker：非 dsh 会话点 DSH 先展开模式附翼，再点模式触发预检与 fork（关闭重开后复位）', async () => {
    seedSession('main-sess-1');
    const base = callMock.getMockImplementation()!;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'engine.listAvailable') {
        return Promise.resolve([
          { id: 'codex', label: 'Codex', available: true },
          { id: 'dsh', label: 'DeepSeek Harness', available: true },
          { id: 'kimi', label: 'Kimi Code', available: true },
        ]);
      }
      if (method === 'engine.settingsCatalog') {
        return Promise.resolve({
          dsh: {
            models: [],
            presets: [
              { id: 'standard', isDefault: true },
              { id: 'ptc' },
              { id: 'minimal' },
              { id: 'cordis' },
            ],
          },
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

    // 打开弹层（触发懒拉 settingsCatalog）
    await reopenPicker(host);
    await act(async () => {
      await Promise.resolve();
    });

    // 当前为 codex：DSH 附翼收起，按钮展示短名 DSH
    const popup = host.querySelector('.pop-in') as HTMLElement | null;
    expect(popup).not.toBeNull();
    expect(popup!.querySelector('.collapsible')?.classList.contains('open')).toBe(false);

    // 1. 点击 DSH：仅展开底部模式条，不直接触发预检或 fork，且不展示冗长描述文案
    const dshBtn = engineButton(popup!, 'DSH');
    await act(async () => {
      dshBtn.click();
      await Promise.resolve();
    });
    expect(popup!.querySelector('.collapsible')?.classList.contains('open')).toBe(true);
    expect(popup!.textContent).toContain('模式');
    expect(popup!.textContent).toContain('极简模式');
    expect(popup!.textContent).not.toContain('处理代码、文件和资料');
    expect(callMock.mock.calls.some((c) => c[0] === 'session.engineSwitchPlan')).toBe(false);
    expect(callMock.mock.calls.some((c) => c[0] === 'session.forkToEngine')).toBe(false);

    // 点遮罩关闭再重新打开：展开态复位回当前会话引擎（codex，附翼收起）
    await act(async () => {
      (popup!.parentElement as HTMLElement).click();
      await waitMs(200);
    });
    await reopenPicker(host);
    const reopenedPopup = host.querySelector('.pop-in') as HTMLElement;
    expect(reopenedPopup.querySelector('.collapsible')?.classList.contains('open')).toBe(false);

    // 2. 再次点 DSH 展开 → 点「极简模式」立即携带 agentPreset: 'minimal' 预检并 fork
    await act(async () => {
      engineButton(reopenedPopup, 'DSH').click();
      await Promise.resolve();
    });
    const minimalBtn = engineButton(reopenedPopup, '极简模式');
    await act(async () => {
      minimalBtn.click();
      await waitMs(20);
    });

    expect(callMock).toHaveBeenCalledWith('session.engineSwitchPlan', {
      sessionId: 'main-sess-1',
      engineId: 'dsh',
      agentPreset: 'minimal',
    });
    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'main-sess-1', engineId: 'dsh', handover: { mode: 'full' }, agentPreset: 'minimal' },
      120_000,
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('当前会话已是 DSH 时，打开切引擎弹层默认展开附翼并高亮当前 agentPreset，点其它模式一步直切', async () => {
    useRemoteStore.setState({
      sessionsLoaded: true,
      sessions: [
        {
          id: 'dsh-sess-1',
          title: 'DSH 会话',
          engine: 'dsh',
          agentPreset: 'minimal',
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
          id: 'dsh-sess-1',
          title: 'DSH 会话',
          engine: 'dsh',
          agentPreset: 'minimal',
          status: 'idle',
          cwd: 'D:/proj',
          modelId: 'deepseek-chat',
          createdAt: now,
          updatedAt: now,
        });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'deepseek-chat', available: ['deepseek-chat'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          capabilities: { fork: true },
        });
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: 0, items: [] });
      }
      if (method === 'engine.listAvailable') {
        return Promise.resolve([
          { id: 'dsh', label: 'DeepSeek Harness', available: true },
          { id: 'codex', label: 'Codex', available: true },
        ]);
      }
      if (method === 'engine.settingsCatalog') {
        return Promise.resolve({
          dsh: {
            models: [],
            presets: [
              { id: 'standard', isDefault: true },
              { id: 'ptc' },
              { id: 'minimal' },
              { id: 'cordis' },
            ],
          },
        });
      }
      if (method === 'session.engineSwitchPlan') {
        return Promise.resolve({
          tier: 'ok',
          seedChars: 500,
          estTokens: 500,
          window: 128_000,
          turns: 2,
          targetModelId: 'deepseek-chat',
          ratio: 0.004,
        });
      }
      if (method === 'session.forkToEngine') {
        const p = params as { engineId: string; agentPreset?: string };
        return Promise.resolve({
          newSessionId: 'dsh-sess-2',
          inPlace: false,
          session: {
            id: 'dsh-sess-2',
            title: 'DSH 会话',
            engine: p.engineId,
            agentPreset: p.agentPreset,
            status: 'idle',
            cwd: 'D:/proj',
            createdAt: now + 100,
            updatedAt: now + 100,
          },
        });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="dsh-sess-1" />);
      await Promise.resolve();
    });

    await reopenPicker(host);
    await act(async () => {
      await Promise.resolve();
    });

    const popup = host.querySelector('.pop-in') as HTMLElement;
    expect(popup.querySelector('.collapsible')?.classList.contains('open')).toBe(true);
    expect(engineButton(popup, '极简模式').getAttribute('aria-pressed')).toBe('true');
    expect(engineButton(popup, '标准模式').getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      engineButton(popup, 'PTC 模式').click();
      await waitMs(20);
    });

    expect(callMock).toHaveBeenCalledWith(
      'session.forkToEngine',
      { sessionId: 'dsh-sess-1', engineId: 'dsh', handover: { mode: 'full' }, agentPreset: 'ptc' },
      120_000,
    );

    await act(async () => {
      root.unmount();
    });
  });

  // ── 引擎清单冷启动 / 断连恢复 / 空白盒防回归 ───────────────────────────────

  /** 在 DOM 中定位当前打开的「切换引擎」弹层节点。 */
  function findSwitchPopup(host: HTMLElement): HTMLElement {
    const titleEl = Array.from(host.querySelectorAll('div')).find((el) =>
      el.textContent?.trim() === '切换引擎（将 fork 新会话）',
    );
    expect(titleEl).toBeDefined();
    return titleEl!.parentElement!.parentElement as HTMLElement;
  }

  it('引擎清单请求在途时打开切换菜单，显示加载态而非空白边框盒，就绪后自动填充引擎按钮', async () => {
    seedSession('main-sess-1');
    useRemoteStore.setState({ connState: 'ready' });
    const base = callMock.getMockImplementation()!;
    let resolveEngines: ((v: unknown) => void) | null = null;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'engine.listAvailable') {
        return new Promise((resolve) => {
          resolveEngines = resolve;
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

    await reopenPicker(host);

    const popup = findSwitchPopup(host);
    expect(popup.textContent).toContain('正在获取引擎…');
    expect(popup.querySelector('.grid')).toBeNull();

    // 在菜单打开期间完成引擎探测返回，应就地显示可用引擎按钮
    await act(async () => {
      resolveEngines?.([
        { id: 'codex', label: 'Codex', available: true },
        { id: 'kimi', label: 'Kimi', available: true },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(popup.textContent).not.toContain('正在获取引擎…');
    expect(engineButton(host, 'Kimi')).toBeDefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('挂载时连接尚未 ready 导致首轮拉取失败，连接进入 ready 后自动补拉并填充菜单', async () => {
    seedSession('main-sess-1');
    useRemoteStore.setState({ connState: 'connecting' });
    const base = callMock.getMockImplementation()!;
    let listCalls = 0;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'engine.listAvailable') {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.reject(new Error('not connected'));
        }
        return Promise.resolve([
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi', available: true },
        ]);
      }
      return base(method, params);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listCalls).toBe(1);

    await act(async () => {
      useRemoteStore.setState({ connState: 'ready' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listCalls).toBe(2);

    await reopenPicker(host);
    expect(engineButton(host, 'Kimi')).toBeDefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('初始拉取遇 4029 失败后，打开菜单显示可点击重试按钮且绝不渲染空白框，点击重试携带 force: true 恢复', async () => {
    seedSession('main-sess-1');
    useRemoteStore.setState({ connState: 'ready' });
    const base = callMock.getMockImplementation()!;
    const calls: Array<{ params: unknown; timeout?: number }> = [];
    callMock.mockImplementation((method: string, params?: unknown, timeout?: number) => {
      if (method === 'engine.listAvailable') {
        calls.push({ params, timeout });
        if (calls.length <= 2) {
          return Promise.reject(new Error('4029 rate limited'));
        }
        return Promise.resolve([
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi', available: true },
        ]);
      }
      return base(method, params);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // 第 1 次挂载探测失败；打开菜单触发第 2 次补拉也失败，此时必须显示重试入口而非空白框
    await reopenPicker(host);
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls.length).toBe(2);
    const popup = findSwitchPopup(host);
    expect(popup.querySelector('.grid')).toBeNull();
    const retryBtn = Array.from(popup.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retryBtn).toBeDefined();
    expect(retryBtn!.textContent).toContain('暂无可用选项');

    // 点击重试应强制刷新并带上 30_000 超时
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls.length).toBe(3);
    expect(calls[2]).toEqual({ params: { force: true }, timeout: 30_000 });
    expect(engineButton(host, 'Kimi')).toBeDefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('会话从 starting 完成过渡到 idle 后，自动补拉引擎清单', async () => {
    seedSession('main-sess-1');
    useRemoteStore.setState((s) => ({
      connState: 'ready',
      sessions: s.sessions.map((item) => ({ ...item, status: 'starting' as const })),
    }));
    const base = callMock.getMockImplementation()!;
    let listCalls = 0;
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'engine.listAvailable') {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.reject(new Error('startup busy'));
        }
        return Promise.resolve([
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi', available: true },
        ]);
      }
      return base(method, params);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listCalls).toBe(1);

    await act(async () => {
      useRemoteStore.setState((s) => ({
        sessions: s.sessions.map((item) => ({ ...item, status: 'idle' as const })),
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listCalls).toBe(2);

    await reopenPicker(host);
    expect(engineButton(host, 'Kimi')).toBeDefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('主进程初始返回全部 available: false 时，打开菜单显示重试且触发 { force: true }，刷新可用后正常渲染', async () => {
    seedSession('main-sess-1');
    useRemoteStore.setState({ connState: 'ready' });
    const base = callMock.getMockImplementation()!;
    const calls: unknown[] = [];
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'engine.listAvailable') {
        calls.push(params);
        if (calls.length <= 2) {
          return Promise.resolve([
            { id: 'codex', label: 'Codex', available: false },
            { id: 'kimi', label: 'Kimi', available: false },
          ]);
        }
        return Promise.resolve([
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi', available: true },
        ]);
      }
      return base(method, params);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SessionPage sessionId="main-sess-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // 打开菜单时因已有全不可用快照，应自动以 { force: true } 强制探测，且在仍全不可用时展示重试而非空网格
    await reopenPicker(host);
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls.length).toBe(2);
    expect(calls[1]).toEqual({ force: true });
    const popup = findSwitchPopup(host);
    expect(popup.querySelector('.grid')).toBeNull();
    const retryBtn = Array.from(popup.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls.length).toBe(3);
    expect(calls[2]).toEqual({ force: true });
    expect(engineButton(host, 'Kimi')).toBeDefined();

    await act(async () => {
      root.unmount();
    });
  });
});
