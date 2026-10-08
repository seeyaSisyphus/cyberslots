/**
 * @vitest-environment jsdom
 *
 * HomePage 工作区分组回归（命名多目录工作区作为一级「位置组」）：
 *  - 工作区会话按 workspaceId 聚组，active 目录切到第二个成员也不裂成两个项目组；
 *  - 组头显示实体名 + 「N 目录」徽标（工作区的核心语义，且不外泄路径）；
 *  - 孤儿 workspaceId（实体已删）回落 cwd 项目组，与桌面 groupSessions 判据同源；
 *  - 设置框可重命名（workspace.rename）；
 *  - **手机端不提供工作区移除入口**（用户决策：删除只在桌面侧栏做）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RpcClientModule from '../rpc/client';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage, { clearCreateCacheForTest } from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { PublicSettings, SessionSummary } from '../rpc/protocol';

const WS = { id: 'ws-agents', name: 'agents', folderCount: 2 };

function makeSettings(workspaces: PublicSettings['workspaces']): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces,
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    autoCompactRatio: 80,
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
  } as unknown as PublicSettings;
}

/** 工作区会话：cwd 是 active 目录（可随 slot 切换），workspaceId 才是身份。 */
function wsSession(id: string, title: string, cwd: string): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd,
    workspaceId: WS.id,
    workspaceRoots: ['D:\\repo\\alpha', 'D:\\repo\\beta'],
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
  } as SessionSummary;
}

describe('HomePage 工作区分组', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let calls: Array<{ method: string; params: unknown }>;

  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };
  /** 组头按钮：`title` 就是组名（组内还挂着徽标，文本精确匹配会落空）。 */
  const headerByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[title="${label}"]`);
  const buttonByText = (text: string, scope: ParentNode = host): HTMLElement | undefined =>
    [...scope.querySelectorAll<HTMLElement>('button, [role="button"]')].find(
      (b) => (b.textContent ?? '').trim() === text || b.getAttribute('aria-label') === text || b.getAttribute('title') === text,
    );
  /** 组行（左滑手势载体）：`.select-none` 根节点。 */
  const headerRow = (label: string): HTMLElement | null => headerByLabel(label)?.closest('.select-none') ?? null;
  /** 组头「×N」目录数微标：**纯展示 span**（非按钮，故 buttonByText 匹配不到）。 */
  const folderChip = (): HTMLElement | undefined =>
    [...host.querySelectorAll<HTMLElement>('span')].find((s) => /^×\d+$/u.test((s.textContent ?? '').trim()));

  /** 模拟一次横向拖拽（touchstart → touchmove → touchend），与 SessionCard 用例同款。
   *  `release: false` 表示**不松手**（用于采样拖拽中途状态）。 */
  const swipe = async (
    row: HTMLElement,
    from: number,
    to: number,
    opts: { release?: boolean; dy?: number } = {},
  ): Promise<void> => {
    const dy = opts.dy ?? 0;
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: from, clientY: 100 } as unknown as Touch] }));
      row.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: to, clientY: 100 + dy } as unknown as Touch] }));
    });
    if (opts.release === false) return;
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
  };

  /** 一次**连续**拖拽：起手一次，随后逐点移动（每点后回调采样），最后可选松手。
   *  必须这样驱动 —— 每次重新 touchstart 都会重读真实位移当基准，
   *  连发多次「独立 swipe」等于把位移累加，测不出「同一次拖拽内的渐显」。 */
  const drag = async (
    row: HTMLElement,
    xs: number[],
    onSample?: (x: number) => void,
    opts: { release?: boolean; dy?: number } = {},
  ): Promise<void> => {
    const dy = opts.dy ?? 0;
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: xs[0]!, clientY: 100 } as unknown as Touch] }));
    });
    for (const x of xs) {
      await act(async () => {
        row.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: x, clientY: 100 + dy } as unknown as Touch] }));
      });
      onSample?.(x);
    }
    if (opts.release === false) return;
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
  };

  /** 组行「新建」露出层（右滑，屏幕左侧）：opacity 由 paint 按拖拽进度驱动。 */
  const hintLayer = (label: string): HTMLElement | null =>
    headerRow(label)?.querySelector('button[aria-label="新建对话"]')?.closest('.swipe-hint') as HTMLElement | null;
  /** 组行「工作区设置」露出层（左滑，屏幕右侧）。 */
  const settingsHintLayer = (label: string): HTMLElement | null =>
    headerRow(label)?.querySelector('button[aria-label="工作区设置"]')?.closest('.swipe-hint') as HTMLElement | null;
  /** 组行滑动层（`.swipe-track`）：位移真源。 */
  const trackLayer = (label: string): HTMLElement | null =>
    headerRow(label)?.querySelector('.swipe-track') ?? null;

  beforeEach(() => {
    calls = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      settings: makeSettings([WS]),
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      // 全局单行互斥态必须逐例归零：它挂在 zustand store 上、跨用例存活，
      // 上一例滑开的行会让下一例「未滑开时不可点」之类的断言直接失效。
      activeSwipeId: null,
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      calls.push({ method, params });
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [WS];
      if (method === 'worktree.pendingSummary') return {};
      return {};
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  const render = async (): Promise<void> => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('工作区会话聚成一个命名组（active 目录不同也不分裂），组头呈现紧随微标 ×N，展开态去卡片化直接呈现会话', async () => {
    useRemoteStore.setState({
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha'), wsSession('s2', '乙', 'D:\\repo\\beta')],
    });
    await render();
    const header = headerByLabel('agents');
    expect(header, '应渲染工作区组头').toBeTruthy();
    // 组头呈现紧凑微标 ×2（对齐桌面端，不占额外黄色大横条）
    expect(headerRow('agents')!.textContent).toContain('×2');
    // 展开态去卡片化：不再插入抢视线的独立目录大黄条
    expect(host.textContent).not.toContain('2 目录');
    // 两个 active 目录不同但同组：不出现按 cwd 拆出的项目组头
    expect(headerByLabel('alpha')).toBeNull();
    expect(headerByLabel('beta')).toBeNull();
    expect(host.textContent).toContain('甲');
    expect(host.textContent).toContain('乙');
  });

  it('孤儿 workspaceId（实体已删）回落项目组，不渲染工作区组头', async () => {
    useRemoteStore.setState({ settings: makeSettings([]), sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    expect(headerByLabel('agents')).toBeNull();
    // 回落按 cwd 项目组：组头名取目录基名
    expect(headerByLabel('alpha')).toBeTruthy();
  });

  it('「×N」微标是纯展示信息、不绑任何点击（防误触），项目组无此微标', async () => {
    // 用户实测反馈「点击那个 ×4 太容易误触了」——微标紧邻组名、与整行折叠热区重叠，
    // 故收敛为纯展示：不得带 role=button / tabIndex / onClick，点击落点归整行折叠热区。
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
    });
    await render();
    const chip = folderChip();
    expect(chip, '目录数微标仍应渲染').toBeTruthy();
    expect(chip!.getAttribute('role'), '不得再是按钮').toBeNull();
    expect(chip!.getAttribute('tabindex'), '不得可聚焦').toBeNull();
    // 点它不应弹出任何浮层（目录清单 / 设置窗都不弹）
    await click(chip);
    const text = host.textContent ?? '';
    expect(text, '×N 不应弹目录清单').not.toContain('工作区目录');
    expect(buttonByText('重命名'), '×N 不应弹设置窗').toBeUndefined();
  });

  it('旧桌面形态（实体无 folders，只有会话 workspaceRoots）→ 设置窗目录清单仍完整', async () => {
    // 实测回归：旧桌面 PublicSettings.workspaces 只有 id/name/folderCount，实体不带
    // folders；只认 folders 会让清单整块空白（用户报障「点开没显示具体包含哪个项目」）。
    useRemoteStore.setState({
      settings: makeSettings([WS]),
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
    });
    await render();
    // 设置窗只能经左滑手势进入（×N 已收敛为纯展示微标）
    await swipe(headerRow('agents')!, 200, 130);
    await click(host.querySelector('button[aria-label="工作区设置"]'));
    const sheetText = host.textContent ?? '';
    expect(sheetText).toContain('alpha');
    expect(sheetText).toContain('beta');
    expect(sheetText).toContain('主目录');
    expect(sheetText).not.toContain('还没有添加目录');
  });

  it('设置框去冗余化：专注呈现包含目录，不再重复平铺包含对话', async () => {
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [
        { ...wsSession('s1', '甲', 'D:\\repo\\alpha'), pinned: true },
        wsSession('s2', '乙', 'D:\\repo\\beta'),
      ],
    });
    await render();
    // 设置窗现在只能经左滑手势进入（×N 已收敛为纯展示微标）
    await swipe(headerRow('agents')!, 200, 130);
    await click(host.querySelector('button[aria-label="工作区设置"]'));
    const text = host.textContent ?? '';
    // 目录清单完整呈现
    expect(text).toContain('alpha');
    expect(text).toContain('beta');
    expect(text).toContain('主目录');
    // 去除冗余的包含对话平铺
    expect(text).not.toContain('包含对话');
  });

  it('组行不再常驻 ⋯ 按钮（操作入口改为滑动露出）', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    expect(host.querySelector('button[aria-label="工作区操作"]')).toBeNull();
    // 露出层的设置钮常驻 DOM（保证手势期零挂载抖动），但未滑开时必须不可点
    const inertBtn = host.querySelector('button[aria-label="工作区设置"]');
    const layer = inertBtn?.parentElement;
    expect(layer?.className ?? '').toContain('pointer-events-none');
  });

  it('未滑开时两侧露出层都不可点；左滑才露出设置（右滑露出的是新建）', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    const row = headerRow('agents');
    expect(row).toBeTruthy();
    // 未滑开：两侧都不可点
    expect(host.querySelector('button[aria-label="工作区设置"]')?.closest('.swipe-hint')?.className ?? '').toContain('pointer-events-none');
    expect(row!.querySelector('button[aria-label="新建对话"]')?.closest('.swipe-hint')?.className ?? '').toContain('pointer-events-none');
    // 右滑 = 新建（主操作，屏幕左侧露出），设置层仍不可点
    await swipe(row!, 100, 180);
    expect(trackLayer('agents')!.style.transform).toContain('translateX(104');
    expect(row!.querySelector('button[aria-label="新建对话"]')?.closest('.swipe-hint')?.className ?? '').toContain('pointer-events-auto');
    expect(host.querySelector('button[aria-label="工作区设置"]')?.closest('.swipe-hint')?.className ?? '').toContain('pointer-events-none');
    // 复位后左滑 = 设置
    await swipe(row!, 180, 100);
    await swipe(row!, 200, 130);
    expect(trackLayer('agents')!.style.transform).toContain('translateX(-104');
    expect(host.querySelector('button[aria-label="工作区设置"]')?.closest('.swipe-hint')?.className ?? '').toContain('pointer-events-auto');
  });

  it('左滑停留态：向左短滑露出「工作区设置」圆钮（右侧），点它打开设置框', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    const row = headerRow('agents');
    expect(row, '应存在组行手势载体').toBeTruthy();
    // 向左短滑（from 200 to 130, dx = -70，未达深滑阈值 140）→ 吸附停留露出按钮
    await swipe(row!, 200, 130);
    const settingsBtn = host.querySelector('button[aria-label="工作区设置"]');
    expect(settingsBtn, '停留态应露出设置圆钮').toBeTruthy();
    await click(settingsBtn);
    expect(host.textContent).toContain('工作区设置');
    // 设置框就地展示包含目录 + 包含对话 + 两个动作
    expect(buttonByText('重命名')).toBeTruthy();
    // 移除入口已下架（手机端不做工作区删除）
    expect(buttonByText('从首页移除')).toBeUndefined();
  });

  it('右滑深滑贯穿松手：直接打开「在 xxx 中新建对话」面板，预置该工作区', async () => {
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [wsSession('s1', '设计评审对话', 'D:\\repo\\alpha')],
    });
    await render();
    const row = headerRow('agents');
    // 向右深拉（from 60 to 240, dx = +180 >= WS_COMMIT_DEEP 140）
    await swipe(row!, 60, 240);
    const text = host.textContent ?? '';
    // 深滑主操作 = 在该 cwd 下新建对话
    expect(text).toContain('在「agents」中新建对话');
    // 工作区只下发显示名（路径不外发），副标题横向微胶囊流给主目录 + 包含的项目 + 目录数
    expect(text).toContain('主目录 alpha');
    expect(text).toContain('beta');
    expect(text).toContain('2 个目录');
    // 预置面板自带引擎选择器与金色主按钮
    expect(buttonByText('开始对话')).toBeTruthy();
    // 设置入口仍然可达：左滑停留后点 ⚙ 圆钮
    await swipe(row!, 200, 130);
    await click(host.querySelector('button[aria-label="工作区设置"]'));
    expect(host.textContent ?? '').toContain('工作区目录');
    expect(buttonByText('重命名')).toBeTruthy();
    // 移除入口已下架（手机端不做工作区删除）
    expect(buttonByText('从首页移除')).toBeUndefined();
  });

  it('左滑深滑贯穿松手：直接打开设置框（与会话卡左滑归档同侧同源）', async () => {
    // 回归：7669bd3a 把贯穿语义整条挪给右滑时，左滑侧既丢了贯穿出口、阻尼基准
    // 又从露出宽度（104）起算把位移钳在 ~128px —— 左滑永远够不到 140 阈值，
    // 「深滑直接弹设置窗」这条既有心智整条消失（真机表现为「往左滑不弹设置窗了」）。
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [wsSession('s1', '设计评审对话', 'D:\\repo\\alpha')],
    });
    await render();
    const row = headerRow('agents');
    // 向左深拉（from 300 to 120, |-dx| = 180 >= WS_COMMIT_DEEP 140）→ 松手直达设置框
    await swipe(row!, 300, 120);
    const text = host.textContent ?? '';
    // 贯穿 = 直接开设置框，不需要再点 ⚙ 圆钮
    expect(text, '左滑贯穿应直接弹设置框').toContain('工作区目录');
    expect(text).toContain('alpha');
    expect(text).toContain('主目录');
    expect(buttonByText('重命名')).toBeTruthy();
    // 不得误弹右滑的主操作面板（两侧各管一件事）
    expect(text).not.toContain('中新建对话');
  });

  it('左滑深滑蓄势区不被提前阻尼钳住：104 → 140 之间位移必须真的走得动', async () => {
    // 阻尼基准红线（契约 332）：若从露出宽度 104 就阻尼，位移被钳在 ~128px，
    // 深滑贯穿（≥140）永远触发不了。这里逐点采样拖拽中途的真实位移钉住这条。
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    const row = headerRow('agents');
    const samples: number[] = [];
    // 一次连续左拖 -60 → -120 → -150 → -170（全程不松手），越过 140 阈值
    await drag(
      row!,
      [220, 160, 100, 70, 50],
      () => {
        const m = /translateX\((-?[\d.]+)px\)/.exec(trackLayer('agents')!.style.transform);
        samples.push(m ? Number(m[1]) : 0);
      },
      { release: false },
    );
    // 起手点位移 0，之后必须单调向左推进且真的越过深滑阈值
    const reach = Math.min(...samples);
    expect(reach, `左滑应能越过深滑阈值 140（实测最远 ${reach}，采样 ${samples.join(' → ')}）`).toBeLessThanOrEqual(-140);
  });

  it('贯穿蓄势态按侧门控：左滑深拉只点亮 ⚙，不误点亮另一侧的 ✦', async () => {
    // 与 revealedDir 同一套按侧门控原则：单布尔 deepArmed 会让左滑深拉时
    // 把另一侧不可见的 ✦ 圆钮也点成实心金底。
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    const row = headerRow('agents');
    const newDisc = (): HTMLElement | null =>
      row!.querySelector('button[aria-label="新建对话"] .swipe-disc');
    const setDisc = (): HTMLElement | null =>
      host.querySelector('button[aria-label="工作区设置"] .swipe-disc');

    // 左滑深拉（越过 140）——⚙ 进入贯穿蓄势态，✦ 必须保持非蓄势
    await drag(row!, [300, 240, 180, 140, 110], undefined, { release: false });
    expect(setDisc()!.className, '左滑深拉：⚙ 应进入贯穿蓄势态').toContain('disc-deep-armed');
    expect(newDisc()!.className, '左滑深拉：✦ 不得被误点亮').not.toContain('disc-deep-armed');
    await act(async () => {
      row!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });

    // 反向对照：右滑深拉只点亮 ✦
    await drag(row!, [40, 100, 160, 200, 230], undefined, { release: false });
    expect(newDisc()!.className, '右滑深拉：✦ 应进入贯穿蓄势态').toContain('disc-deep-armed');
    expect(setDisc()!.className, '右滑深拉：⚙ 不得被误点亮').not.toContain('disc-deep-armed');
  });

  it('设置框内重命名走 workspace.rename 并把新名字打进请求', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\repo\alpha')] });
    await render();
    // 左滑停留 → 点 ⚙ 圆钮（右滑归「新建对话」主操作，设置走左侧滑次级钮）
    await swipe(headerRow('agents')!, 200, 130);
    await click(host.querySelector('button[aria-label="工作区设置"]'));
    expect(host.textContent ?? '').toContain('工作区目录');
    await click(buttonByText('重命名'));
    const input = host.querySelector('input') as HTMLInputElement | null;
    expect(input, '重命名输入框应出现').toBeTruthy();
    expect(input!.value).toBe('agents');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input!, 'agents-2');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(buttonByText('确定'));
    const rename = calls.find((c) => c.method === 'workspace.rename');
    expect(rename, '应调用 workspace.rename').toBeTruthy();
    expect(rename!.params).toEqual({ id: WS.id, name: 'agents-2' });
  });

  it('设置框不提供移除入口（删除工作区只在桌面端做）', async () => {
    // 用户决策：手机端不需要删除 workspace。此前那项既容易误触、措辞也难说清
    //（实测问过「删除workspace是什么」），故整条路径下架 —— 这里钉住它不再回来。
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\repo\alpha')] });
    await render();
    await swipe(headerRow('agents')!, 200, 130);
    await click(host.querySelector('button[aria-label="工作区设置"]'));
    expect(buttonByText('重命名')).toBeTruthy();
    expect(buttonByText('删除')).toBeUndefined();
    expect(buttonByText('从首页移除')).toBeUndefined();
    expect(buttonByText('移除工作区')).toBeUndefined();
    // 也不应有任何移除 RPC 发出
    expect(calls.some((c) => c.method === 'workspace.remove')).toBe(false);
  });
  it('长按组头不弹任何面板（用户决策：长按不需要弹窗，设置走左滑）', async () => {
    vi.useFakeTimers();
    try {
      useRemoteStore.setState({
        settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
        sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
      });
      await render();
      const row = headerRow('agents');
      expect(row).toBeTruthy();

      await act(async () => {
        row!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 100, clientY: 100 } as unknown as Touch] }));
        vi.advanceTimersByTime(900);
      });
      await act(async () => {
        row!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });

      // 长按不再呼出任何面板：设置框 / 预置新建面板 / 分组操作面板都不应出现
      const text = host.textContent ?? '';
      expect(text).not.toContain('工作区目录');
      expect(text).not.toContain('在此新建对话');
      expect(text).not.toContain('分组操作');
      expect(text).not.toContain('中新建对话');
    } finally {
      vi.useRealTimers();
    }
  });

  it('「×N」纯展示不可点：目录清单只经左滑手势进入设置窗查看', async () => {
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
    });
    await render();
    // 微标本身不弹任何东西
    await click(folderChip());
    expect(host.textContent ?? '', '×N 不应弹目录清单').not.toContain('工作区目录');
    // 目录清单改由左滑手势进入的设置窗承载
    await swipe(headerRow('agents')!, 200, 130);
    await click(host.querySelector('button[aria-label="工作区设置"]'));
    const text = host.textContent ?? '';
    expect(text).toContain('工作区目录');
    expect(text).toContain('alpha');
    expect(text).toContain('主目录');
  });

  it('长按后拖动松手：不弹任何面板，位移干净归零', async () => {
    vi.useFakeTimers();
    try {
      useRemoteStore.setState({
        sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
      });
      await render();
      const row = headerRow('agents');
      expect(row).toBeTruthy();

      await act(async () => {
        row!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 100, clientY: 100 } as unknown as Touch] }));
        vi.advanceTimersByTime(900);
        row!.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 140, clientY: 100 } as unknown as Touch] }));
      });
      await act(async () => {
        row!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(600);
      });

      const text = host.textContent ?? '';
      // 长按不再弹面板；随后的右拖属于正常右滑语义，可正常展开「新建」停留态
      expect(text).not.toContain('工作区目录');
      expect(text).not.toContain('中新建对话');
      expect(trackLayer('agents')!.style.transform).toContain('translateX(104');
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * 左滑入口「反复滑动才出现」回归（用户报障：工作区设置不像归档一滑动就有）。
   *
   * 真机链路探针（probes/_mobile-ws-header/drive7·8·9·10）复现出两条实现层缺陷：
   *  ① 拖拽全程 hint 层恒为 opacity:0（只由 swipeOpen 驱动，而 swipeOpen 松手后才真）
   *     ⇒ 用户拖到一半什么都看不见，没够到阈值就完全无感；
   *  ② 被清位/被抢位的行停在 translateX(-104) 但露出层不可见不可点（错位卡死），
   *     下一次起手基准又从 0 起算 ⇒ 「怎么滑都够不到阈值」。
   * 下面四条分别钉住这两条。
   */
  describe('右滑入口可达性（反复滑动才出现的回归）', () => {
    it('拖拽中途（未松手）露出层随位移渐显，不再全程不可见', async () => {
      useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
      await render();
      const row = headerRow('agents');
      expect(row).toBeTruthy();

      // 一次连续右拖 +40 → +70 → +100px，**全程不松手**（右滑 = 新建主操作）。
      // 若透明度只由 swipeOpen 驱动（松手后才为真），这三处会恒为 0。
      const samples: number[] = [];
      await drag(row!, [100, 140, 170, 200], () => {
        samples.push(Number(hintLayer('agents')!.style.opacity));
      });
      // samples[0] 是起手点（位移 0，透明度 0），从第 2 点开始才是拖拽反馈
      const dragSamples = samples.slice(1);
      expect(dragSamples[0], `拖拽即应有可见反馈（实测 ${samples.join(' → ')}）`).toBeGreaterThan(0.2);
      expect(dragSamples[1]).toBeGreaterThan(dragSamples[0]);
      expect(dragSamples[2]).toBeGreaterThan(dragSamples[1]);
    });

    it('滑开一行后再滑另一行：前一行自愈回位，不留「歪着且不可见」的错位态', async () => {
      useRemoteStore.setState({
        settings: makeSettings([WS, { id: 'ws-b', name: 'beta', folderCount: 1 }]),
        sessions: [
          wsSession('s1', '甲', 'D:\\repo\\alpha'),
          { ...wsSession('s2', '乙', 'D:\\repo\\beta'), workspaceId: 'ws-b' },
        ],
      });
      await render();
      const rowA = headerRow('agents');
      const rowB = headerRow('beta');
      expect(rowA && rowB, '应渲染两个工作区组头').toBeTruthy();

      await swipe(rowA!, 100, 190);
      expect(trackLayer('agents')!.style.transform).toContain('translateX(104');

      // 滑 B：A 的 activeSwipeId 被抢走
      await swipe(rowB!, 100, 190);
      expect(trackLayer('beta')!.style.transform).toContain('translateX(104');

      // 关键：A 必须已经自愈归位（旧实现因 locked 残留 'h' 而整段跳过，永久停在 -104）
      const aTransform = trackLayer('agents')!.style.transform;
      expect(aTransform, `A 应自愈回位，实测 ${aTransform}`).not.toContain('translateX(104');
      const aHint = hintLayer('agents')!;
      expect(aHint.className).toContain('pointer-events-none');
      expect(Number(aHint.style.opacity)).toBeLessThan(0.01);
    });

    it('错位态下起手，基准取真实位移而非状态推断（够得到阈值）', async () => {
      useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
      await render();
      const row = headerRow('agents');

      // 先滑开（右滑位移 +104，状态真）
      await swipe(row!, 100, 190);
      expect(trackLayer('agents')!.style.transform).toContain('translateX(104');

      // 模拟「状态被清位但 DOM 仍停在 +104」的错位态：直接把 store 置空，
      // 等价于列表滚动 handleHomeScroll 清 activeSwipeId 的后果。
      await act(async () => {
        useRemoteStore.getState().setActiveSwipeId(null);
      });
      // 自愈 effect 应把它弹回（新行为）；这里断言的是「弹回后基准正确」
      const x = trackLayer('agents')!.style.transform;

      // 再起手右滑：基准无论取 0 还是真实值，位移都必须真正落到 +104
      await swipe(row!, 100, 190);
      expect(trackLayer('agents')!.style.transform, `错位后应仍能滑到位（前态 ${x}）`).toContain('translateX(104');
      expect(hintLayer('agents')!.className).toContain('pointer-events-auto');
    });

    it('滑动后露出层可点性由状态驱动：停留态可点、回位后不可点', async () => {
      useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
      await render();
      const row = headerRow('agents');

      expect(hintLayer('agents')!.className, '未滑开时不可点').toContain('pointer-events-none');
      await swipe(row!, 100, 190);
      expect(hintLayer('agents')!.className, '停留态应可点').toContain('pointer-events-auto');

      // 反向左滑收起 → 立即不可点
      await swipe(row!, 200, 96);
      expect(hintLayer('agents')!.className, '收起后应不可点').toContain('pointer-events-none');
    });

    it('慢滑（起手按住后移动）不留半途偏移', async () => {
      // 真机链路实测：真人慢滑起手常先按住几十毫秒，500ms 长按计时器会在拖动途中点火，
      // 弹出设置框并清掉 activeSwipeId，手指还按着的那一行停在半途偏移上
      //（表现为关掉设置框后看到一行「歪着」）。这里钉住：位移超过死区即取消长按。
      vi.useFakeTimers();
      try {
        useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
        await render();
        const row = headerRow('agents');
        expect(row).toBeTruthy();

        // 起手后先按住 300ms，再开始移动
        await act(async () => {
          row!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 200, clientY: 100 } as unknown as Touch] }));
          vi.advanceTimersByTime(300);
        });
        // 移动越过死区（>4px）→ 右移命中右滑主操作方向
        await act(async () => {
          row!.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 220, clientY: 100 } as unknown as Touch] }));
          vi.advanceTimersByTime(300); // 累计 600ms（长按已下架，这里只验证拖动路径）
        });
        expect(host.textContent ?? '', '移动后不应弹出设置框').not.toContain('工作区目录');

        // 松手：位移 -20px 未达 32px 阈值 → 应干净回位，不留半途偏移
        await act(async () => {
          row!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
          vi.advanceTimersByTime(50);
        });
        const transform = trackLayer('agents')!.style.transform;
        expect(transform, `未达阈值应回位到 0，实测 ${transform}`).toContain('translateX(0px)');
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
