// @vitest-environment jsdom
/**
 * RacePage 手机端赛马详情测试：
 * - 进度栏不再展示顶栏阶段名与 "1/6" 步数指示；
 * - 正在进行的环节圆球节点挂载行星环绕天体公转 loading 效果；
 * - 比赛打断（interrupted）或完成（done）时不渲染活跃公转行星轨道。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingApproval, PublicSettings, RemoteEngineSettingsCatalog } from '../rpc/protocol';
import type { RaceRole } from '@shared/race';
import type { RaceRoleViewModel, RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  toTestRemoteRaceGroup,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';
import { applyRacePullSingle } from '../store/raceSnapshotReducer';

let testEngineCatalog: RemoteEngineSettingsCatalog = {};

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    // raceViewModels 由用例驱动（直接 setState），按方法包装为带 viewModel 的 wire 投影回传。
    call: async (method: string, params?: unknown) => {
      if (method === 'engine.settingsCatalog') return testEngineCatalog;
      if (method === 'race.list') {
        return Object.values(useRemoteStore.getState().raceViewModels ?? {}).map(toTestRemoteRaceGroup);
      }
      if (method === 'race.get') {
        const vms = useRemoteStore.getState().raceViewModels ?? {};
        const rid = (params as { raceId?: string } | undefined)?.raceId;
        const vm = (rid ? vms[rid] : undefined) ?? Object.values(vms)[0];
        return vm ? toTestRemoteRaceGroup(vm) : null;
      }
      if (method === 'session.list') {
        return [];
      }
      return null;
    },
  }),
);

import RacePage from './RacePage';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

interface TestRaceOptions extends MakeTestRaceViewModelOptions {
  roleViewPatches?: Partial<Record<RaceRole, Partial<RaceRoleViewModel>>>;
}

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  vmOverrides: Partial<RaceViewModel<string>> = {},
  options: TestRaceOptions = {},
): RaceViewModel<string> {
  const { roleViewPatches, ...restOptions } = options;
  const vm = makeTestRaceViewModel(
    {
      id: 'race-test-1',
      prompt: '通读代码并设计架构',
      stage: 'planning',
      roles: {
        racerA: {
          engine: 'codex',
          modelId: 'deepseek-flash',
          effort: 'high',
        },
        racerB: {
          engine: 'kimi',
          modelId: 'k3-256k',
          effort: 'high',
        },
      },
      sessions: { racerA: 'sess-a', racerB: 'sess-b' },
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    vmOverrides as Partial<RaceViewModel>,
    {
      includeBodies: false,
      sessionStatuses: { racerA: 'running', racerB: 'running' },
      activities: { racerA: '正在规划', racerB: '正在规划' },
      ...restOptions,
    },
  );
  if (!roleViewPatches) return vm;
  const roleViews = { ...vm.roleViews };
  for (const [role, patch] of Object.entries(roleViewPatches)) {
    const r = role as RaceRole;
    if (patch && roleViews[r]) {
      roleViews[r] = { ...roleViews[r]!, ...patch };
    }
  }
  return { ...vm, roleViews };
}

describe('RacePage · 进度栏与行星环绕 Loading 测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    testEngineCatalog = {};
    useI18nStore.setState({ locale: 'zh' });
    // ���物正文缓存跨用例复位，避免缓存命中让「拉取失败」用例变成顺序相关的偶发
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {}, approvals: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('进度栏不渲染旧顶栏阶段名与 "1/6"，直接由 6 节点轨道呈现赛程', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 进度卡片内不应该存在 "1/6" 文本
    expect(container.textContent).not.toContain('1/6');

    // 6 个短阶段名依然在时间轴节点下方完整呈现，与桌面端保持一致
    expect(container.textContent).toContain('双规划');
    expect(container.textContent).toContain('交叉反驳');
    expect(container.textContent).toContain('裁判');
    expect(container.textContent).toContain('执行');
    expect(container.textContent).toContain('审计');
    expect(container.textContent).toContain('统计');
  });

  it('选手有待审批时角色卡显示待审批操作与去审批入口', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    const approval: PendingApproval = {
      sessionId: 'sess-b',
      requestId: 'computer:activate-race-b',
      isQuestion: false,
      title: '[桌面] 激活窗口 handle 81788932',
      dangerous: false,
      origin: 'computer',
      options: [{ optionId: 'allow_once', name: '允许一次', kind: 'allow_once' }],
      createdAt: 2100,
    };
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
      approvals: [approval],
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const racerB = container.querySelector<HTMLElement>('[data-race-role-card="racerB"]');
    const racerA = container.querySelector<HTMLElement>('[data-race-role-card="racerA"]');
    expect(racerB?.getAttribute('data-awaiting-approval')).toBe('true');
    expect(racerB?.textContent).toContain('待审批操作');
    expect(racerB?.textContent).toContain('去审批');
    expect(racerB?.textContent).not.toContain('进行中');
    expect(racerA?.textContent).toContain('进行中');
    expect(racerA?.getAttribute('data-awaiting-approval')).toBeNull();
  });

  it('冷启动首次目录返回后也刷新赛马投影，不停留在兜底名', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    const refreshRaces = vi.fn(async () => undefined);
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
      refreshRaces,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
      await Promise.resolve();
    });

    expect(refreshRaces).toHaveBeenCalled();
  });

  it('老快照无嵌套 viewModel 时，目录就绪后仍显示 DSH 目录别名', async () => {
    const race = makeRace(
      { roles: { racerA: { engine: 'dsh', modelId: 'common-agent' } } },
      {},
      { roleViewPatches: { racerA: { displayModelLabel: 'common-agent' } } },
    );
    const legacy = { ...toTestRemoteRaceGroup(race), viewModel: undefined };
    const snapshot = applyRacePullSingle(
      { races: [], raceViewModels: {}, raceCursors: {} },
      legacy,
    );
    testEngineCatalog = {
      dsh: { models: [{ value: 'common-agent', label: 'deepseek-v4.1-flash', efforts: [] }] },
    };
    useRemoteStore.setState({
      ...snapshot,
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
      refreshRaces: vi.fn(async () => undefined),
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('deepseek-v4.1-flash');
  });

  it('custom ACP 老快照在目录就绪后显示生产目录别名', async () => {
    const race = makeRace(
      { roles: { racerA: { engine: 'acp', modelId: 'acp-raw' } } },
      {},
      { roleViewPatches: { racerA: { displayModelLabel: 'acp-raw' } } },
    );
    const legacy = { ...toTestRemoteRaceGroup(race), viewModel: undefined };
    const snapshot = applyRacePullSingle(
      { races: [], raceViewModels: {}, raceCursors: {} },
      legacy,
    );
    testEngineCatalog = {
      acp: {
        models: [{ value: 'acp-raw', label: 'Custom ACP Pretty', efforts: [] }],
        modelLabels: { 'acp-raw': 'Custom ACP Pretty' },
      },
    };
    useRemoteStore.setState({
      ...snapshot,
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
      refreshRaces: vi.fn(async () => undefined),
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Custom ACP Pretty');
  });

  it('有三个选手时，赛程轨道首节点呈现「三规划」', async () => {
    const race = makeRace({
      roles: {
        racerA: { engine: 'codex', modelId: 'm1' },
        racerB: { engine: 'codex', modelId: 'm2' },
        racerC: { engine: 'codex', modelId: 'm3' },
        judge: { engine: 'codex', modelId: 'm1' },
        builder: { engine: 'codex', modelId: 'm1' },
      },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    expect(container.textContent).toContain('三规划');
    expect(container.textContent).toContain('交叉反驳');
    expect(container.textContent).toContain('裁判');
    expect(container.textContent).toContain('执行');
    expect(container.textContent).toContain('审计');
    expect(container.textContent).toContain('统计');
  });

  it('正在进行的环节（planning）：当前圆球节点渲染行星环绕天体动效', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 应该包含引力星轨圆环（r="14"）
    const orbitCircle = container.querySelector('circle[r="14"]');
    expect(orbitCircle).not.toBeNull();
    expect(orbitCircle?.getAttribute('stroke')).toBe('var(--accent)');

    // 应该包含公转的 engine-orbit-ring 组
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).not.toBeNull();

    // 应该包含主行星天体与伴星芒
    const sparkleStar = container.querySelector('.brand-sparkle');
    expect(sparkleStar).not.toBeNull();

    // 节点文案应带有 mt-2.5 预留垂直间距，防星芒重叠
    const labelSpan = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.trim() === '双规划',
    );
    expect(labelSpan?.className).toContain('mt-2.5');
  });

  it('比赛打断（interrupted=true）：当前时间轴节点不渲染公转中的行星环绕动画', async () => {
    const race = makeRace(
      {
        stage: 'planning',
        interrupted: true,
      },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'idle' },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 暂停/打断状态下不渲染活跃公转动画
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).toBeNull();
  });

  it('比赛完成（stage=done）：全部节点已完成，不渲染公转中的行星环绕动画', async () => {
    const race = makeRace(
      {
        stage: 'done',
        interrupted: false,
        delivered: true,
      },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'idle' },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).toBeNull();
  });

  it('选手对决区：进行中选手引擎图标挂载行星loading效果且无独立小点，已完成选手显示“已冲线 🏁”', async () => {
    const race = makeRace(
      {
        stage: 'planning',
        interrupted: false,
        artifacts: { planA: '1' },
      },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'running' },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 1. 进行中的选手 B：引擎图标圆片上挂载行星引力星轨（r="14"）
    const racerOrbit = container.querySelector('circle[r="14"]');
    expect(racerOrbit).not.toBeNull();

    // 2. 选手卡片头部不再有独立的小圆点（原 dotStyle 的 7x7 圆点）
    const statusDots = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.style.width === '7px' && el.style.height === '7px',
    );
    expect(statusDots.length).toBe(0);

    // 3. 已完成的选手 A：显示桌面同款终点旗帜“已冲线 🏁”
    expect(container.textContent).toContain('已冲线 🏁');
  });

  it('裁判环节（AI 写入方案中）：步骤条高亮线停在第 3 步（2/5）且第 3 步圆形数字「3」与行星轨道拆为兄弟节点', async () => {
    const race = makeRace({ stage: 'judging', interrupted: false, adopt: { strategy: 'adoptA' } });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 进度条不能因 fillRank=3 越过裁判画到第 4 步（building）
    // calc((100% - 100% / 6) * 0.4) -> calc(33.3333%)（若误用 fillRank=3 则是 50%）
    const fillBar = Array.from(container.querySelectorAll('div')).find(
      (el) => el.style.background === 'var(--accent)' && el.style.width.includes('calc('),
    );
    expect(fillBar).toBeTruthy();
    expect(fillBar?.style.width).toMatch(/33\.33/);

    // 第 3 步节点圆形徽标「3」独立于行星轨道 SVG（兄弟节点而非嵌套在 scale-110 容器里）
    const stepBadge = Array.from(container.querySelectorAll('div.rounded-full')).find(
      (el) => el.textContent?.trim() === '3',
    );
    expect(stepBadge).toBeTruthy();
    expect(stepBadge?.querySelector('svg')).toBeNull();
    expect(stepBadge?.parentElement?.querySelector('circle[r="15"]')).not.toBeNull();
  });

  it('初审执行失败（stopped）：初审卡片保留并同时提供「重试」与「调整角色」（预聚焦 preJudge）', async () => {
    const race = makeRace(
      {
        stage: 'judging',
        interrupted: false,
        preJudgeMode: 'suggest',
        preJudgeSettled: true,
        roles: {
          racerA: { engine: 'codex', modelId: 'm1' },
          racerB: { engine: 'codex', modelId: 'm2' },
          preJudge: { engine: 'kimi', modelId: 'k3.1-pro' },
          judge: { engine: 'codex', modelId: 'm1' },
          builder: { engine: 'codex', modelId: 'm1' },
        },
        sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
      },
      {},
      { sessionStatuses: { preJudge: 'error' } },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 定位包含「初审」的卡片，确认同一张卡既有「重试」也有「调整角色」
    const preJudgeCard = Array.from(container.querySelectorAll('div.rounded-2xl')).find(
      (el) =>
        (el.textContent ?? '').includes('初审') &&
        el.querySelector('button[aria-label="重试"]') &&
        el.querySelector('button[aria-label="调整角色"]'),
    );
    expect(preJudgeCard).toBeTruthy();
    const preJudgeTuneBtn = preJudgeCard!.querySelector('button[aria-label="调整角色"]') as HTMLButtonElement;
    await act(async () => {
      preJudgeTuneBtn.click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.querySelector('[data-race-tune-sheet]')).not.toBeNull();
    expect(document.body.querySelector('[data-tune-role="preJudge"]')).not.toBeNull();
    expect(document.body.querySelector('[data-tune-role="judge"]')).toBeNull();
  });

  it('选手对决区：Token 用量一律展示为 M/k 紧凑格式，彻底杜绝千分位逗号', async () => {
    const race = makeRace(
      {
        stage: 'planning',
        interrupted: false,
        artifacts: { planA: '1' },
      },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'running' },
        roleViewPatches: {
          racerA: { inputTokens: 5_391_052, outputTokens: 44_509 },
          racerB: { inputTokens: 619_307, outputTokens: 9_040 },
        },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 选手 A：5.39M 与 44.5k
    expect(container.textContent).toContain('5.39M');
    expect(container.textContent).toContain('44.5k');
    // 选手 B：619.3k 与 9k
    expect(container.textContent).toContain('619.3k');
    expect(container.textContent).toContain('9k');

    // 彻底杜绝千分位逗号
    expect(container.textContent).not.toContain('5,391,052');
    expect(container.textContent).not.toContain('44,509');
    expect(container.textContent).not.toContain('619,307');
    expect(container.textContent).not.toContain('9,040');
  });

  it('选手卡 Token 行尾追加预估费用（主进程算价，按显示币种折算；部分无价只报下限）', async () => {
    const race = makeRace(
      { stage: 'done', interrupted: false, delivered: true },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'idle' },
        roleViewPatches: {
          racerA: { inputTokens: 43_100, outputTokens: 883, costUsd: 0.05 },
          racerB: { inputTokens: 1_000, outputTokens: 20, costUsd: 0.3, costPartial: true },
        },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
      // 展示币种与用量页/统计卡同源：主进程只下发 USD，端内按汇率折算。
      settings: { displayCurrency: 'cny', cnyRate: 7.2 } as unknown as PublicSettings,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // A：0.05 USD → ≈¥0.36；B：0.3 USD 但含未匹配费率的模型 → ≥¥2.16。
    // 元素级断言（RoleCost 根节点）：相邻 span 的 textContent 无空白，符号与
    // 金额是拼在一起的，全局 toContain 无法区分「前缀错了」还是「没渲染」。
    const costTexts = Array.from(container.querySelectorAll('[data-testid="race-role-cost"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(costTexts).toContain('≈¥0.36');
    expect(costTexts).toContain('≥¥2.16');
    // 费用必须紧跟在 token 数量之后（同一行），不是另起一行。
    const row = Array.from(container.querySelectorAll('div.inline-flex')).find(
      (el) => el.textContent?.includes('43.1k') && el.textContent?.includes('¥0.36'),
    );
    expect(row).toBeTruthy();

    // 极小额（<¥0.07）但 costPartial=true 时仍保留「≥」下限符号，不得误标成精确上限
    const smallPartial = makeRace(
      { stage: 'done', interrupted: false, delivered: true },
      {},
      {
        sessionStatuses: { racerA: 'idle' },
        roleViewPatches: {
          racerA: { inputTokens: 100, outputTokens: 10, costUsd: 0.0001, costPartial: true },
        },
      },
    );
    useRemoteStore.setState({ raceViewModels: { [smallPartial.id]: smallPartial } });
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    const smallTexts = Array.from(container.querySelectorAll('[data-testid="race-role-cost"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(smallTexts).toContain('≥<¥0.07');
    expect(row?.textContent).toContain('↓');

    // 复位展示币种，避免影响同文件后续用例（store 是单例）。挂载后的 store 写入
    // 必须走 act，否则 React 会报 act(...) 警告。
    act(() => {
      useRemoteStore.setState({ settings: null });
    });
  });

  it('仅台账费用（无 token 汇总）与执行角色卡同样展示；极小额不叠「≈」前缀', async () => {
    const race = makeRace(
      {
        stage: 'done',
        interrupted: false,
        delivered: true,
        roles: {
          racerA: { engine: 'codex', modelId: 'deepseek-flash', effort: 'high' },
          racerB: { engine: 'kimi', modelId: 'k3-256k', effort: 'high' },
          builder: { engine: 'codex', modelId: 'deepseek-flash', effort: 'high' },
        },
        sessions: { racerA: 'sess-a', racerB: 'sess-b', builder: 'sess-builder' },
      },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'idle', builder: 'idle' },
        roleViewPatches: {
          racerA: { costUsd: 0.005 },
          builder: { costUsd: 0.2 },
        },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
      settings: { displayCurrency: 'cny', cnyRate: 7.2 } as unknown as PublicSettings,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 0.005 USD → 0.036 CNY < 0.07 阈值：fmtCost 已给 `<¥0.07`，不得再拼前缀。
    // 必须做元素级断言：相邻 span 的 textContent 无空白（旧实现会渲染成
    // `≈<¥0.07`），`toContain('<¥0.07')` 在旧实现里同样通过，抓不到回归。
    const costTexts = Array.from(container.querySelectorAll('[data-testid="race-role-cost"]')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(costTexts).toContain('<¥0.07');
    expect(costTexts.some((text) => text.startsWith('≈<') || text.startsWith('≥<'))).toBe(false);
    // 执行角色卡（builder）同样带费用：0.2 USD → ≈¥1.44。
    expect(costTexts).toContain('≈¥1.44');

    act(() => {
      useRemoteStore.setState({ settings: null });
    });
  });

  it('顶栏方案一整改：纯图标返回/中止、单行大标题；所属对话面包屑已移除', async () => {
    const parent = { id: 'sess-parent', title: '主对话' };
    const race = makeRace({
      parentSessionId: 'sess-parent',
      prompt: '通读代码并设计架构',
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [parent as never],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 1. 顶栏 h1 包含主标题
    const h1 = container.querySelector('h1');
    expect(h1).not.toBeNull();
    expect(h1?.textContent).toContain('通读代码并设计架构');

    // 2. 顶栏返回按钮为纯图标，不含汉字
    const backBtn = container.querySelector('button[aria-label="返回对话"]');
    expect(backBtn).not.toBeNull();
    expect(backBtn?.textContent?.trim()).toBe('');
    // 3. 顶栏中止按钮为纯图标，不含汉字
    const stopBtn = container.querySelector('button[aria-label="中止"]');
    expect(stopBtn).not.toBeNull();
    expect(stopBtn?.textContent?.trim()).toBe('');

    // 4. 第二行「所属对话」面包屑已移除（左上角返回键即回对话，不重复占位）
    expect(container.textContent).not.toContain('所属对话');

    // 5. 返回键真的回到所属对话（不是只回首页）
    await act(async () => {
      (backBtn as HTMLButtonElement).click();
    });
    expect(window.location.hash).toBe('#session/sess-parent');
    window.location.hash = '';
  });

  it('产物列表：产物芯片上展示对应引擎图标与模型名称', async () => {
    const race = makeRace({
      stage: 'judging',
      artifacts: { planA: '1', planB: '1' },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    expect(container.textContent).toContain('方案 A');
    expect(container.textContent).toContain('deepseek-flash');
    expect(container.textContent).toContain('方案 B');
    expect(container.textContent).toContain('k3-256k');
  });

  it('产物区域：每个选手占独立一行，包含其方案与反驳', async () => {
    const race = makeRace({
      stage: 'judging',
      roles: {
        racerA: { engine: 'codex', modelId: 'deepseek-flash' },
        racerB: { engine: 'kimi', modelId: 'k3-256k' },
        racerC: { engine: 'opencode', modelId: 'workbuddy/glm-5.3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
      },
      artifacts: {
        planA: '1',
        rebuttalA: '1',
        planB: '1',
        rebuttalB: '1',
        planC: '1',
      },
      finalPlan: 'plan',
      finalPlanVersion: 1,
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 1. 选手 A 的行：独立包含方案 A 与 A 的反驳，两列严格网格对齐
    const rowA = container.querySelector('[data-racer-row="A"]');
    expect(rowA).not.toBeNull();
    expect(rowA?.className).toContain('grid-cols-2');
    expect(rowA?.textContent).toContain('方案 A');
    expect(rowA?.textContent).toContain('A 的反驳');
    expect(rowA?.textContent).not.toContain('方案 B');
    expect(rowA?.textContent).not.toContain('B 的反驳');
    // 2. 选手 B 的行：独立包含方案 B 与 B 的反驳
    const rowB = container.querySelector('[data-racer-row="B"]');
    expect(rowB).not.toBeNull();
    expect(rowB?.className).toContain('grid-cols-2');
    expect(rowB?.textContent).toContain('方案 B');
    expect(rowB?.textContent).toContain('B 的反驳');
    expect(rowB?.textContent).not.toContain('方案 A');
    expect(rowB?.textContent).not.toContain('A 的反驳');
    // 3. 选手 C 的行：包含方案 C
    const rowC = container.querySelector('[data-racer-row="C"]');
    expect(rowC).not.toBeNull();
    expect(rowC?.textContent).toContain('方案 C');
    expect(rowC?.textContent).not.toContain('方案 A');
    expect(rowC?.textContent).not.toContain('方案 B');

    // 4. 最终方案独立展示
    expect(container.textContent).toContain('最终方案');
  });

  it('参赛选手标题栏纯净排版：右侧不展示多余的“已采纳方案”文字噪声', async () => {
    const race = makeRace({
      stage: 'done',
      adopt: { strategy: 'adoptA' },
      roles: {
        racerA: { engine: 'codex', modelId: 'deepseek-flash' },
        racerB: { engine: 'kimi', modelId: 'k3-256k' },
      },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 选手区卡片内仍有金色 [已采纳] 徽章
    expect(container.textContent).toContain('已采纳');
    // 但标题栏右侧绝对不挂冗余裸字 "已采纳方案"
    expect(container.textContent).not.toContain('已采纳方案');
  });

  it('审计报告兜底摘要走 i18n：中/英均按当前语言呈现，不再是硬编码中文', async () => {
    const race = makeRace({
      stage: 'done',
      roles: {
        racerA: { engine: 'codex', modelId: 'deepseek-flash' },
        racerB: { engine: 'kimi', modelId: 'k3-256k' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      audit: { passed: true, issues: [], body: 'full' },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    // 页面挂载后会先异步拉一次投影，统一用宏任务冲净，避免 act 噪音
    const settle = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    await settle();

    const auditChip = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('审计报告'),
    );
    expect(auditChip).toBeTruthy();
    await act(async () => {
      auditChip?.click();
    });
    await settle();
    await settle();

    // 正文经 race.artifact 拉取（此处 mock 环境拉取失败），首帧起就有本地摘要
    expect(container.textContent).toContain('审计结论：通过');
    expect(container.textContent).toContain('正文加载失败');
    expect(container.textContent).not.toContain('Audit verdict');

    // 切英文后，同一份兜底摘要必须按英文呈现
    await act(async () => {
      useI18nStore.setState({ locale: 'en' });
    });
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    await settle();
    expect(container.textContent).toContain('Audit verdict: passed');
  });

  it('审计未通过：兜底摘要带「发现的问题」条目，不再出现暂无内容', async () => {
    const race = makeRace({
      stage: 'done',
      roles: {
        racerA: { engine: 'codex', modelId: 'deepseek-flash' },
        racerB: { engine: 'kimi', modelId: 'k3-256k' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      audit: { passed: false, issues: ['问题一', '问题二'], body: 'full' },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    const settle = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    await settle();

    const auditChip = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('审计报告'),
    );
    expect(auditChip).toBeTruthy();
    await act(async () => {
      auditChip?.click();
    });
    await settle();

    expect(container.textContent).toContain('审计结论：未通过');
    expect(container.textContent).toContain('发现的问题');
    expect(container.textContent).toContain('问题一');
    expect(container.textContent).toContain('问题二');
    expect(container.textContent).not.toContain('暂无内容');
  });

  // 2026-09-30 用户报障「回看看不到初审意见」：初审意见是产出物而非一次性提示，
  // 采纳后（含 auto 自动采纳）必须在产物区常驻全文入口。
  it('产物区：初审推荐存在时提供「初审详情」入口（采纳后仍可达）', async () => {
    const race = makeRace({
      stage: 'judging',
      preJudgeMode: 'suggest',
      roles: {
        racerA: { engine: 'codex', modelId: 'deepseek-flash' },
        racerB: { engine: 'kimi', modelId: 'k3-256k' },
        preJudge: { engine: 'codex', modelId: 'gpt-5' },
      },
      artifacts: { planA: '1', planB: '1' },
      adopt: { strategy: 'adoptA' },
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A 更稳', detail: 'detail' },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const chip = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('初审详情'),
    );
    expect(chip).toBeTruthy();
    expect(container.querySelector('[data-testid="race-artifact-scroll"]')).toBeNull();
    // 入口必须真打开查看器（渲染层出口，不是死按钮）
    await act(async () => {
      chip?.click();
    });
    expect(container.querySelector('[data-testid="race-artifact-scroll"]')).not.toBeNull();
  });

  it('产物区：无初审推荐时不渲染初审详情入口（不伪造产出物）', async () => {
    const race = makeRace({
      stage: 'judging',
      artifacts: { planA: '1', planB: '1' },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const chip = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('初审详情'),
    );
    expect(chip).toBeFalsy();
  });
});

/**
 * 打断态「调整角色」入口回归 —— 2026-10-05 用户报障。
 *
 * 报障现场：赛马被应用重启打断（`interrupted=true` 且 `error` 为空，见
 * `RaceManager.loadPersisted`），停在审计阶段。手机端「调整角色」此前只挂在
 * **错误横幅**上（门 = `race.error`），重启后 error 为空 → 够不着入口，只能沿用
 * 同一审计员重跑。新增页面级打断横幅入口，门 = `有可调角色 && interrupted && !error`
 * （单一真源 tuneableRolesForStage），与桌面 RaceView 打断横幅严格同门。
 */
describe('RacePage · 打断态调整角色入口', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function setRace(race: RaceViewModel<string>): void {
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });
  }

  const tuneButtons = (): HTMLButtonElement[] =>
    Array.from(container.querySelectorAll('button')).filter((b) =>
      (b.textContent ?? '').includes('调整角色'),
    ) as HTMLButtonElement[];

  /** 抽屉开合 / 目录拉取需要一次宏任务冲刷（Sheet 进场调度）。 */
  async function flushMacrotask(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  }

  it('审计阶段被打断（无 error）→ 出现调整角色入口，点击打开调校抽屉', async () => {
    setRace(
      makeRace({
        stage: 'auditing',
        interrupted: true,
        roles: {
          racerA: { engine: 'codex', modelId: 'm' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          auditor: { engine: 'kimi', modelId: 'k3-256k' },
        },
      }),
    );

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const btn = tuneButtons()[0];
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 抽屉展开（data-race-tune-sheet 挂载在 body 中）
    expect(document.body.querySelector('[data-race-tune-sheet]')).not.toBeNull();
    expect(document.body.textContent).toContain('调整角色');
  });

  it('健康运行中（未 interrupted）→ 顶栏总控 + 角色卡各一个入口（分组头不再重复）', async () => {
    // 2026-10-28 用户裁决：分组头右侧的「调整角色」与顶栏总控重复，删除；
    // 入口收敛为「顶栏整场总控」+「角色卡按角色 ⚙」两类。
    setRace(
      makeRace({
        stage: 'auditing',
        interrupted: false,
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
      }),
    );

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 分组头文字入口已移除（顶栏总控覆盖全集）
    expect(tuneButtons()).toHaveLength(0);
    // 顶栏总控入口常驻
    expect(container.querySelector('button[aria-label="调整整场角色"]')).not.toBeNull();
    // 角色卡图标入口出现，且点击即打开调校抽屉。
    const cardTune = Array.from(container.querySelectorAll('button[aria-label="调整角色"]')) as HTMLButtonElement[];
    expect(cardTune).toHaveLength(1);
    await act(async () => {
      cardTune[0]!.click();
      await flushMacrotask();
    });
    expect(document.body.querySelector('[data-race-tune-sheet]')).not.toBeNull();
    expect(document.body.textContent).toContain('调整角色');
  });

  it('顶栏总控：点击列出全部角色（可提前配置后续环节执行者）', async () => {
    setRace(
      makeRace({
        stage: 'planning',
        roles: {
          racerA: { engine: 'codex', modelId: 'm' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'm' },
          builder: { engine: 'codex', modelId: 'm' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
      }),
    );
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    const globalBtn = container.querySelector('button[aria-label="调整整场角色"]') as HTMLButtonElement | null;
    expect(globalBtn).not.toBeNull();
    await act(async () => {
      globalBtn!.click();
      await flushMacrotask();
      await flushMacrotask();
    });
    const sheet = document.body.querySelector('[data-race-tune-sheet]');
    expect(sheet).not.toBeNull();
    // 规划阶段也能看到并提前配置执行者/审计
    expect(document.body.querySelector('[data-tune-role="builder"]')).not.toBeNull();
    expect(document.body.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
    expect(document.body.querySelector('[data-tune-role="builder"] [data-tune-phase]')?.getAttribute('data-tune-phase')).toBe('upcoming');
  });

  it('顶栏总控：done 隐藏（已终结无角色可调）', async () => {
    setRace(makeRace({ stage: 'done', finalPlan: 'plan', delivered: true }));
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    expect(container.querySelector('button[aria-label="调整整场角色"]')).toBeNull();
  });

  it('角色运行中：卡面「停止此角色」支持 3 秒二段原地确认（含执行者），不触发整卡打开与单点直接终止', async () => {
    vi.useFakeTimers();
    try {
      const stopRaceRole = vi.fn().mockResolvedValue(true);
      useRemoteStore.setState({ stopRaceRole });
      setRace(
        makeRace(
          {
            stage: 'building',
            interrupted: false,
            roles: { builder: { engine: 'kimi', modelId: 'k3-256k' } },
            sessions: { builder: 'sess-builder' },
          },
          {},
          {
            sessionStatuses: { builder: 'running' },
            activities: { builder: '正在修改代码' },
          },
        ),
      );

      await act(async () => {
        root.render(<RacePage raceId="race-test-1" />);
      });

      const stop = container.querySelector('button[aria-label="停止此角色"]') as HTMLButtonElement | null;
      expect(stop).not.toBeNull();
      expect(stop?.textContent).not.toContain('确认停止？');

      // 首次点击：进入原地确认态，不调用 stopRaceRole，也不冒泡打开执行过程抽屉
      await act(async () => {
        stop!.click();
      });
      expect(stopRaceRole).not.toHaveBeenCalled();
      expect(stop?.textContent).toContain('确认停止？');
      expect(stop?.getAttribute('aria-label')).toBe('确认停止？');
      expect(document.body.textContent).not.toContain('执行者 · 执行过程');

      // 3 秒未确认自动复位
      await act(async () => {
        vi.advanceTimersByTime(3100);
      });
      expect(stopRaceRole).not.toHaveBeenCalled();
      expect(stop?.textContent).not.toContain('确认停止？');
      expect(stop?.getAttribute('aria-label')).toBe('停止此角色');

      // 再次武装并二次点击：触发 race.stopRole（不是整场 race.stop）
      await act(async () => {
        stop!.click();
      });
      expect(stop?.textContent).toContain('确认停止？');
      await act(async () => {
        stop!.click();
      });
      expect(stopRaceRole).toHaveBeenCalledTimes(1);
      expect(stopRaceRole).toHaveBeenCalledWith('race-test-1', 'builder');
    } finally {
      vi.useRealTimers();
    }
  });

  it('整场 interrupted=true 且角色会话仍在飞（running）：卡面如实显示运行中与「停止此角色」，不出「重试」', async () => {
    const stopRaceRole = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ stopRaceRole });
    setRace(
      makeRace(
        {
          stage: 'building',
          interrupted: true,
          error: '自动发送已拦截（会话正忙（running））',
          roles: { builder: { engine: 'antigravity', modelId: 'gemini-pro-orchestrator' } },
          sessions: { builder: 'sess-builder' },
        },
        {},
        {
          sessionStatuses: { builder: 'running' },
          activities: { builder: '⚙ Read' },
        },
      ),
    );

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    expect(container.textContent).toContain('自动发送已拦截');
    expect(container.querySelector('button[aria-label="停止此角色"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="重试"]')).toBeNull();
    // 状态文本为进行中，而非已停止
    expect(container.textContent).toContain('进行中');
    expect(container.textContent).not.toContain('已停止');
  });

  it('审计停摆（interrupted + error）→ 全页恰一个（由错误横幅同一入口覆盖）', async () => {
    setRace(
      makeRace({
        stage: 'auditing',
        interrupted: true,
        error: '审计员未输出裁决行，已停下等你处理（可调整/更换审计角色后点「重试当前阶段」）',
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
      }),
    );

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 错误横幅带「调整角色」；打断横幅必须让位，否则同一 CTA 出现两次
    expect(tuneButtons()).toHaveLength(1);
  });

  it('审计停摆 ✕ 关掉错误横幅后 → 打断横幅接管，入口不灭（恰一个）', async () => {
    // 手机端 errorDismissed 是组件态：关掉错误横幅后，若打断横幅仍吃持久化
    // race.error 而隐藏，则全页换角色入口归零 —— 正是本 bug 的同一困境换条路径。
    setRace(
      makeRace({
        stage: 'auditing',
        interrupted: true,
        error: '审计员未输出裁决行，已停下等你处理（可调整/更换审计角色后点「重试当前阶段」）',
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
      }),
    );

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    expect(tuneButtons()).toHaveLength(1);

    // ✕ 关掉错误横幅
    const dismiss = container.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    expect(dismiss).toBeTruthy();
    await act(async () => {
      dismiss!.click();
    });

    // 打断横幅接管 → 仍恰一个入口（错误横幅已隐藏，不再重复）
    expect(tuneButtons()).toHaveLength(1);
  });

  it('执行阶段被打断 → 也出现调整角色入口（单一真源覆盖全部环节，不再只修审计）', async () => {
    setRace(
      makeRace({
        stage: 'building',
        interrupted: true,
        roles: { builder: { engine: 'codex', modelId: 'm' } },
      }),
    );

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    expect(tuneButtons().length).toBeGreaterThan(0);
  });
});

describe('RacePage · 角色区与产物区顺序', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  async function render(race: RaceViewModel<string>): Promise<string> {
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    return container.textContent ?? '';
  }

  it('执行期：角色区上提到产物之前（先看谁在跑）', async () => {
    const text = await render(
      makeRace({
        stage: 'planning',
        artifacts: { planA: '1', planB: '1' },
      }),
    );
    expect(text).toContain('参赛选手');
    expect(text).toContain('产物');
    expect(text.indexOf('参赛选手')).toBeLessThan(text.indexOf('产物'));
  });

  it('完赛：产物仍最前（赛后回看先看交付物）', async () => {
    const text = await render(
      makeRace(
        {
          stage: 'done',
          delivered: true,
          artifacts: { planA: '1', planB: '1', rebuttalA: '1', rebuttalB: '1' },
        },
        {},
        {
          sessionStatuses: { racerA: 'idle', racerB: 'idle' },
        },
      ),
    );
    expect(text.indexOf('产物')).toBeLessThan(text.indexOf('参赛选手'));
  });
});

describe('RacePage · 调整角色入口全环节覆盖', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  async function render(race: RaceViewModel<string>): Promise<HTMLButtonElement[]> {
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    return Array.from(container.querySelectorAll('button')).filter((b) => {
      const label = b.getAttribute('aria-label') ?? '';
      return (b.textContent ?? '').includes('调整角色') || label.includes('调整角色');
    }) as HTMLButtonElement[];
  }

  const STAGE_ROLES: Partial<
    Record<RaceViewModel<string>['stage'], { group: TestRaceGroupOverrides; options?: TestRaceOptions }>
  > = {
    planning: { group: {} },
    rebuttal: { group: {} },
    judging: {
      group: {
        roles: { preJudge: { engine: 'codex', modelId: 'm' }, judge: { engine: 'codex', modelId: 'm' } },
        sessions: { judge: 'sess-judge' },
      },
    },
    building: {
      group: {
        roles: { builder: { engine: 'codex', modelId: 'm' } },
        sessions: { builder: 'sess-builder' },
      },
      options: { sessionStatuses: { builder: 'running' } },
    },
    auditing: {
      group: {
        roles: { auditor: { engine: 'kimi', modelId: 'k3' } },
        sessions: { auditor: 'sess-auditor' },
      },
      options: { sessionStatuses: { auditor: 'running' } },
    },
    repairing: {
      group: {
        roles: { builder: { engine: 'codex', modelId: 'm' }, auditor: { engine: 'kimi', modelId: 'k3' } },
        sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
      },
      options: { sessionStatuses: { builder: 'running', auditor: 'running' } },
    },
  };

  it.each(['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'] as const)(
    '%s 阶段：页面内有「调整角色」入口',
    async (stage) => {
      const spec = STAGE_ROLES[stage];
      const entries = await render(makeRace({ stage, ...spec?.group }, {}, spec?.options));
      expect(entries.length).toBeGreaterThanOrEqual(1);
    },
  );

  it('done：无可调角色 → 不出现入口', async () => {
    const entries = await render(
      makeRace({ stage: 'done', artifacts: { planA: '1', planB: '1' }, delivered: true }),
    );
    expect(entries).toHaveLength(0);
  });

  it('打断态：页面横幅独占入口（角色卡/分组头让位）', async () => {
    const spec = STAGE_ROLES.building!;
    const entries = await render(makeRace({ stage: 'building', interrupted: true, ...spec.group }, {}, spec.options));
    // 打断横幅的「调整角色」恰一个，角色卡与分组头不再重复。
    expect(entries).toHaveLength(1);
  });
});

describe('RacePage · 手动停止后的横幅文案', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('用户手动停止：错误横幅如实说「已手动停止」；✕ 后改用中性「已停下」，不谎报重启', async () => {
    const msg = '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）';
    const race = makeRace(
      {
        stage: 'building',
        interrupted: true,
        error: msg,
        roles: { builder: { engine: 'codex', modelId: 'm' } },
        sessions: { builder: 'sess-builder' },
      },
      {},
      { sessionStatuses: { builder: 'closed' } },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    expect(container.textContent).toContain('已手动停止');
    expect(container.textContent).not.toContain('被应用重启打断');

    // ✕ 关掉错误横幅 → 打断横幅接管（入口不灭），但文案中性。
    const dismiss = container.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    expect(dismiss).not.toBeNull();
    await act(async () => {
      dismiss!.click();
    });
    expect(container.textContent).toContain('此赛马已停下');
    expect(container.textContent).not.toContain('被应用重启打断');
  });
});

describe('RacePage · 审计执行过程去重', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('审计中：实时活动只在审计角色卡出现一次，审计结论卡不重复同播', async () => {
    const race = makeRace(
      {
        stage: 'auditing',
        roles: { auditor: { engine: 'kimi', modelId: 'k3' } },
        sessions: { auditor: 'sess-auditor' },
      },
      {},
      {
        sessionStatuses: { auditor: 'running' },
        activities: { auditor: '⚙ Read…' },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const text = container.textContent ?? '';
    // 同一个活动行只允许一个出口（审计角色卡）；审计卡整卡让位。
    expect((text.match(/⚙ Read…/g) ?? []).length).toBe(1);
    expect(text).not.toContain('🛡');
    // 角色卡仍在（可点开执行过程抽屉）。
    expect(text).toContain('审计');

    // 角色卡头部行必须使用 items-center 实现图标与文字严格水平居中对齐，严禁使用 items-baseline
    const auditSpan = Array.from(container.querySelectorAll('span')).find(
      (s) => s.textContent === '审计' && s.className.includes('text-[13px]'),
    );
    expect(auditSpan).toBeTruthy();
    expect(auditSpan?.className).toContain('leading-none');

    const roleRow = auditSpan?.parentElement;
    expect(roleRow?.className).toContain('items-center');
    expect(roleRow?.className).not.toContain('items-baseline');

    const modelSpan = roleRow?.querySelector('span.font-mono');
    expect(modelSpan?.className).toContain('leading-[1.2]');
  });
});

describe('RacePage · 选手卡片剔除按钮布局', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, racesLoaded: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('三人在场时剔除按钮与状态文本同在 ml-auto 右侧容器内，贴靠状态文本', async () => {
    const race = makeRace(
      {
        roles: {
          racerA: { engine: 'codex', modelId: 'deepseek-flash', effort: 'high' },
          racerB: { engine: 'kimi', modelId: 'k3-256k', effort: 'high' },
          racerC: { engine: 'omp', modelId: 'claude-3-5', effort: 'high' },
        },
        sessions: { racerA: 'sess-a', racerB: 'sess-b', racerC: 'sess-c' },
      },
      {},
      {
        sessionStatuses: { racerA: 'running', racerB: 'running', racerC: 'running' },
        activities: { racerA: '正在规划', racerB: '正在规划', racerC: '正在规划' },
      },
    );
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, racesLoaded: true });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const eliminateBtn = buttons.find((b) => b.textContent?.includes('剔除'));
    expect(eliminateBtn).toBeTruthy();

    const rightContainer = eliminateBtn?.parentElement;
    expect(rightContainer?.className).toContain('ml-auto');
    expect(rightContainer?.className).toContain('items-center');

    const statusSpan = rightContainer?.querySelector('span.whitespace-nowrap');
    expect(statusSpan?.textContent).toBe('进行中');
    expect(rightContainer?.querySelector('.font-mono')).toBeNull();

    // 契约 517：型号名在左侧身份簇内、独占剩余弹性宽度；剔除按钮只属右侧簇，
    // 严禁插在选手标识与型号名之间挤压型号名可用宽度。
    const headerRow = rightContainer!.parentElement!;
    const headerChildren = Array.from(headerRow.children) as HTMLElement[];
    const modelIdx = headerChildren.findIndex(
      (el) => el.className.includes('font-mono') && el.className.includes('truncate'),
    );
    expect(modelIdx).toBeGreaterThanOrEqual(0);
    expect(headerChildren.indexOf(rightContainer!)).toBeGreaterThan(modelIdx);
    expect(headerChildren[modelIdx]!.className).toContain('min-w-0');
    expect(headerChildren[modelIdx]!.className).not.toContain('shrink-0');
  });
});

describe('RacePage · 顶栏中止二段确认', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, racesLoaded: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('点击中止按钮进入武装二段态，再次点击才触发 stopRace，3秒未确认自动复位', async () => {
    const stopRace = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ stopRace });
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, racesLoaded: true });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const topBar = container.querySelector('div.flex.shrink-0.items-center.gap-2.px-3.py-2');
    expect(topBar).toBeTruthy();
    const buttons = Array.from(topBar!.querySelectorAll('button'));
    const stopBtn = buttons.find((b) => b.getAttribute('aria-label') === '中止');
    expect(stopBtn).toBeTruthy();
    expect(stopBtn?.textContent).not.toContain('确认中止？');

    // 第一次点击：武装态，不触发 stopRace
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopRace).not.toHaveBeenCalled();
    expect(stopBtn?.textContent).toContain('确认中止？');
    expect(stopBtn?.getAttribute('aria-label')).toBe('确认中止？');

    // 3秒后自动复位
    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(stopBtn?.textContent).not.toContain('确认中止？');
    expect(stopBtn?.getAttribute('aria-label')).toBe('中止');
    expect(stopRace).not.toHaveBeenCalled();

    // 再次点击进入武装态，并在3秒内二次点击：触发 stopRace
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopBtn?.textContent).toContain('确认中止？');

    await act(async () => {
      stopBtn!.click();
    });
    expect(stopRace).toHaveBeenCalledWith('race-test-1');
  });

  it('赛马处于打断态时，按钮显示为「继续」，点击直接触发 resumeRace 无需二段确认', async () => {
    const resumeRace = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ resumeRace });
    const race = makeRace({ stage: 'planning', interrupted: true });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, racesLoaded: true });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const topBar = container.querySelector('div.flex.shrink-0.items-center.gap-2.px-3.py-2');
    const buttons = Array.from(topBar!.querySelectorAll('button'));
    const resumeBtn = buttons.find((b) => b.getAttribute('aria-label') === '继续');
    expect(resumeBtn).toBeTruthy();

    await act(async () => {
      resumeBtn!.click();
    });
    expect(resumeRace).toHaveBeenCalledWith('race-test-1');
  });

  it('武装态在换场（raceId 变化）与赛马转打断态时自动复位（契约 516）', async () => {
    const stopRace = vi.fn().mockResolvedValue(true);
    const resumeRace = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ stopRace, resumeRace });
    const raceA = makeRace({ id: 'race-test-1', stage: 'planning', interrupted: false });
    const raceB = makeRace({ id: 'race-test-2', stage: 'planning', interrupted: false });
    useRemoteStore.setState({ raceViewModels: { [raceA.id]: raceA }, racesLoaded: true });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    const topBar = container.querySelector('div.flex.shrink-0.items-center.gap-2.px-3.py-2');
    const stopBtn = Array.from(topBar!.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '中止',
    );
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopBtn?.getAttribute('aria-label')).toBe('确认中止？');

    // 换场：旧场的武装态不得带到新一场（新场首次点击必须仍是武装，而不是直接中止）。
    useRemoteStore.setState({ raceViewModels: { [raceA.id]: raceA, [raceB.id]: raceB } });
    await act(async () => {
      root.render(<RacePage raceId="race-test-2" />);
    });
    const nextTopBar = container.querySelector('div.flex.shrink-0.items-center.gap-2.px-3.py-2');
    const nextBtn = Array.from(nextTopBar!.querySelectorAll('button')).find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('中止'),
    );
    expect(nextBtn?.getAttribute('aria-label')).toBe('中止');
    await act(async () => {
      nextBtn!.click();
    });
    expect(stopRace).not.toHaveBeenCalled();
    expect(nextBtn?.getAttribute('aria-label')).toBe('确认中止？');

    // 转打断态：武装态复位，按钮直接变成「继续」（恢复不是破坏性动作，单次直通）。
    const raceBInterrupted = makeRace({ id: 'race-test-2', stage: 'planning', interrupted: true });
    useRemoteStore.setState({ raceViewModels: { [raceA.id]: raceA, [raceB.id]: raceBInterrupted } });
    await act(async () => {
      root.render(<RacePage raceId="race-test-2" />);
    });
    const resumeBtn = Array.from(
      container.querySelector('div.flex.shrink-0.items-center.gap-2.px-3.py-2')!.querySelectorAll('button'),
    ).find((b) => b.getAttribute('aria-label') === '继续');
    expect(resumeBtn).toBeTruthy();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(resumeRace).toHaveBeenCalledWith('race-test-2');
    expect(stopRace).not.toHaveBeenCalled();
  });

  it('从 RacePage 引用产物写入 draftSelections 魔法贴并跳回宿主对话，不写入裸 markdown 原文', async () => {
    const race = makeRace({
      id: 'race-quote-1',
      parentSessionId: 'host-sess-1',
      stage: 'done',
      delivered: true,
      finalPlan: 'plan',
      finalPlanVersion: 2,
      artifacts: { rebuttalB: '1' },
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      sessions: [{ id: 'host-sess-1', engine: 'codex', title: '宿主对话', status: 'idle', updatedAt: 1 }] as never,
      sessionsLoaded: true,
      drafts: {},
      draftSelections: {},
      raceArtifacts: {
        'race-quote-1:rebuttalB': '## 选手 B 反驳\n\n细节论证。',
      },
    });
    location.hash = '#race/race-quote-1';

    await act(async () => {
      root.render(<RacePage raceId="race-quote-1" />);
    });

    const rebuttalBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('B 的反驳'),
    );
    expect(rebuttalBtn).toBeTruthy();
    await act(async () => {
      rebuttalBtn!.click();
    });

    const quoteBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('引用到对话'),
    );
    expect(quoteBtn).toBeTruthy();
    await act(async () => {
      quoteBtn!.click();
    });

    expect(useRemoteStore.getState().drafts['host-sess-1'] ?? '').toBe('');
    expect(useRemoteStore.getState().draftSelections['host-sess-1']).toEqual([
      expect.objectContaining({
        kind: 'race_artifact',
        raceId: 'race-quote-1',
        artifactKind: 'rebuttalB',
        title: 'B 的反驳',
        roleLabel: '选手 B',
        text: '## 选手 B 反驳\n\n细节论证。',
      }),
    ]);
    expect(location.hash).toBe('#session/host-sess-1');
  });
});

describe('RacePage · 终局摘要与同步态及执行⇄审计闭环细分状态回归（方案 B）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {}, racesLoaded: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('终局摘要区分 aborted 与 undelivered，且以 racesLoaded 区分同步中与不存在（契约 73/250）', async () => {
    const aborted = makeRace({
      id: 'race-aborted',
      stage: 'done',
      outcome: 'aborted',
      delivered: false,
    });
    const undelivered = makeRace({
      id: 'race-undelivered',
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      repairRound: 3,
      maxRepairRounds: 3,
      audit: { passed: false, issues: ['still broken'] },
    });

    const origRefreshRaces = useRemoteStore.getState().refreshRaces;
    const origLoadRace = useRemoteStore.getState().loadRace;
    const pendingRefresh = vi.fn(() => new Promise<void>(() => undefined));
    try {
      useRemoteStore.setState({
        raceViewModels: {},
        racesLoaded: false,
        refreshRaces: pendingRefresh,
        loadRace: vi.fn().mockResolvedValue(null),
      });
      await act(async () => {
        root.render(<RacePage raceId="race-missing" />);
      });
      expect(container.textContent).toContain('赛马同步中…');
      expect(container.textContent).not.toContain('赛马不存在或尚未同步');

      useRemoteStore.setState({ raceViewModels: {}, racesLoaded: true });
      await act(async () => {
        root.render(<RacePage raceId="race-missing" />);
      });
      expect(container.textContent).toContain('赛马不存在或尚未同步');

      useRemoteStore.setState({
        raceViewModels: { [aborted.id]: aborted, [undelivered.id]: undelivered },
        racesLoaded: true,
      });
      await act(async () => {
        root.render(<RacePage raceId="race-aborted" />);
      });
      expect(container.textContent).toContain('赛马已结束');
      expect(container.textContent).not.toContain('赛马已终结 · 未交付');

      await act(async () => {
        root.render(<RacePage raceId="race-undelivered" />);
      });
      expect(container.textContent).toContain('赛马已终结 · 未交付');
    } finally {
      useRemoteStore.setState({ refreshRaces: origRefreshRaces, loadRace: origLoadRace });
    }
  });

  it('repairing（repairRound=1）：执行者显「修复中」、审计显「待复审」，无假冲线与假停止/假重试钮', async () => {
    const vm = makeRace(
      {
        stage: 'repairing',
        repairRound: 1,
        audit: { passed: false, issues: ['历史问题'], body: 'audit' },
        roles: {
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
      },
      {},
      {
        sessionStatuses: { builder: 'running', auditor: 'idle' },
        activities: { builder: '正在修复', auditor: '一审结论' },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [vm.id]: vm },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('修复中');
    expect(text).toContain('待复审');
    expect(text).not.toContain('已冲线');
    expect(text).not.toContain('🏁');
    expect(text).not.toContain('已停止');
    // 审计卡不应在修复期间给出「重试」按钮
    expect(container.querySelector('button[aria-label="重试"]')).toBeNull();
  });

  it('二次审计（auditing, repairRound=1 首轮复审起, 保留旧 FAIL）：执行者显「待审阅」、审计显「复审中」且恢复星轨与停止钮', async () => {
    const vm = makeRace(
      {
        stage: 'auditing',
        repairRound: 1,
        audit: { passed: false, issues: ['历史问题'], body: 'audit' },
        roles: {
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
      },
      {},
      {
        sessionStatuses: { builder: 'idle', auditor: 'running' },
        activities: { builder: '修复已完成', auditor: '⚙ Read…' },
        roleViewPatches: {
          auditor: {
            turnElapsedMs: 54_000,
            turnClockId: 'race-test-1:auditing:auditor:2',
            stageRoleDurationMs: 928_000,
          },
        },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [vm.id]: vm },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('待审阅');
    expect(text).toContain('复审中');
    expect(text).not.toContain('已冲线');
    expect(text).not.toContain('🏁');
    // 审计恢复实时计时（15m 28s）、审计卡挂载公转星轨与单角色停止按钮；待审阅的执行者卡无星轨
    expect(text).toContain('15m 28s');
    const roleCards = [...container.querySelectorAll('div.cursor-pointer.rounded-2xl')];
    const builderCard = roleCards.find((el) => el.textContent?.includes('执行者'));
    const auditorCard = roleCards.find((el) => el.textContent?.includes('审计'));
    expect(builderCard).toBeDefined();
    expect(auditorCard).toBeDefined();
    expect(builderCard?.querySelector('.engine-orbit-ring')).toBeNull();
    expect(auditorCard?.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(auditorCard?.querySelector('button[aria-label="停止此角色"]')).not.toBeNull();
  });

  it('二次审计前置 changesDigest 窗口（preparing=true + 会话空闲）：审计显「待复审」且不出「已停止」或停止/重试按钮', async () => {
    const vm = makeRace(
      {
        stage: 'auditing',
        repairRound: 1,
        preparingRoles: ['auditor'],
        audit: { passed: false, issues: ['历史问题'], body: 'audit' },
        roles: {
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
      },
      {},
      {
        sessionStatuses: { builder: 'idle', auditor: 'idle' },
        activities: { builder: '修复已完成', auditor: '上轮旧输出' },
      },
    );
    useRemoteStore.setState({
      raceViewModels: { [vm.id]: vm },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('待审阅');
    expect(text).toContain('待复审');
    expect(text).not.toContain('已停止');
    expect(text).not.toContain('已冲线');
    expect(container.querySelector('button[aria-label="停止此角色"]')).toBeNull();
    expect(container.querySelector('button[aria-label="重试"]')).toBeNull();
  });

  it('完赛（done）：执行者与审计统一收束为「已冲线 🏁」', async () => {
    const vm = makeRace(
      {
        stage: 'done',
        delivered: true,
        outcome: 'delivered',
        repairRound: 2,
        audit: { passed: true, issues: [], body: 'ok' },
        roles: {
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
      },
      {},
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    useRemoteStore.setState({
      raceViewModels: { [vm.id]: vm },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const text = container.textContent ?? '';
    // stage='done' 时 executionRoles 包含 judge / builder / auditor 三卡，统一收束为「已冲线 🏁」
    expect((text.match(/已冲线 🏁/g) ?? []).length).toBe(3);
  });
});

describe('RacePage · 角色卡放大图标同构（与 subagent 一致使用 Maximize2 双向箭头）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, racesLoaded: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('参赛选手卡与裁决/实施角色卡底部放大入口均渲染 Maximize2（无 ArrowUpRight）', async () => {
    const planningVm = makeRace(
      {
        stage: 'planning',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { racerA: 'sess-a', racerB: 'sess-b' },
      },
      {},
      { sessionStatuses: { racerA: 'running', racerB: 'idle' } },
    );
    useRemoteStore.setState({
      raceViewModels: { [planningVm.id]: planningVm },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const racerCards = [...container.querySelectorAll('div.cursor-pointer.rounded-2xl')];
    expect(racerCards.length).toBe(2);
    for (const card of racerCards) {
      expect(card.querySelector('svg.lucide-maximize2')).not.toBeNull();
      expect(card.querySelector('svg.lucide-arrow-up-right')).toBeNull();
    }

    const buildingVm = makeRace(
      {
        stage: 'building',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          builder: { engine: 'kimi', modelId: 'k3.1-pro' },
        },
        sessions: { racerA: 'sess-a', racerB: 'sess-b', builder: 'sess-builder' },
      },
      {},
      { sessionStatuses: { builder: 'running' } },
    );
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [buildingVm.id]: buildingVm } });
    });

    const execCards = [...container.querySelectorAll('div.cursor-pointer.rounded-2xl')];
    expect(execCards.length).toBe(1);
    expect(execCards[0]!.querySelector('svg.lucide-maximize2')).not.toBeNull();
    expect(execCards[0]!.querySelector('svg.lucide-arrow-up-right')).toBeNull();
  });
});

describe('RacePage · designate 模式隐藏初审与进行态顶部步骤条只读回看', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {}, raceMessages: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function mountRace(race: RaceViewModel<string>, artifacts: Record<string, string> = {}): void {
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
      raceMessages: {},
      raceArtifacts: artifacts,
      sessions: [],
      sessionsLoaded: true,
    });
  }

  function stepperButtons(): HTMLButtonElement[] {
    return Array.from(container.querySelectorAll('div.grid.grid-cols-6 > button')) as HTMLButtonElement[];
  }

  const flushTick = async (): Promise<void> => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('designate 模式（如 preferA）：judging 阶段只展示裁判卡，绝不渲染初审卡与初审详情', async () => {
    const base = makeRace({
      stage: 'judging',
      preJudgeMode: 'designate',
      designateStrategy: 'preferA',
      adopt: { strategy: 'preferA' },
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
    });
    // 连带验证旧服务端快照即便误带 preJudge 进入 pitRoles，页面兜底门控也能拦住
    const withStalePit: RaceViewModel<string> = {
      ...base,
      pitRoles: ['preJudge', 'judge'],
    };
    mountRace(withStalePit);

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    await flushTick();

    const cards = Array.from(container.querySelectorAll('div.cursor-pointer.rounded-2xl'));
    expect(cards.some((el) => (el.textContent ?? '').includes('裁判'))).toBe(true);
    expect(cards.some((el) => (el.textContent ?? '').includes('初审'))).toBe(false);
    expect(container.textContent).not.toContain('初审详情');
  });

  it('进行态（building）：点击已完成步骤可只读回看、当前/未达节点不可点，点「回到当前」或当前节点或阶段推进可退出回看', async () => {
    const race = makeRace(
      {
        stage: 'building',
        preJudgeMode: 'designate',
        adopt: { strategy: 'adoptA' },
        finalPlan: '# 最终方案正文\n\n详细步骤',
        finalPlanVersion: 1,
        artifacts: { planA: 'A 方案', planB: 'B 方案', rebuttalA: 'A 反驳', rebuttalB: 'B 反驳' },
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld' },
      },
      {},
      { sessionStatuses: { racerA: 'idle', racerB: 'idle', judge: 'idle', builder: 'running' } },
    );
    mountRace(race, { 'race-test-1:finalPlan': '# 最终方案正文\n\n详细步骤' });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    await flushTick();

    const steps = stepperButtons();
    expect(steps).toHaveLength(6);
    const [planBtn, rebutBtn, judgeBtn, buildBtn, auditBtn, doneBtn] = steps;

    // 1. 进行态下：已完成（双规划/交叉反驳/裁判）可点；当前（执行）与未达（审计/统计）不可点
    expect(planBtn!.disabled).toBe(false);
    expect(rebutBtn!.disabled).toBe(false);
    expect(judgeBtn!.disabled).toBe(false);
    expect(buildBtn!.disabled).toBe(true);
    expect(auditBtn!.disabled).toBe(true);
    expect(doneBtn!.disabled).toBe(true);

    // 契约 678 回归：执行中第 4 步圆片与行星轨道仍保持兄弟节点
    const buildBadge = buildBtn!.querySelector('div.rounded-full');
    expect(buildBadge?.querySelector('svg')).toBeNull();
    expect(buildBadge?.parentElement?.querySelector('circle[r="15"]')).not.toBeNull();

    // 点未达/当前节点无动作
    await act(async () => {
      buildBtn!.click();
      auditBtn!.click();
    });
    expect(container.textContent).not.toContain('正在回看');
    expect(container.querySelector('button[aria-label="停止此角色"]')).not.toBeNull();

    // 2. 点击「双规划」进入只读回看
    await act(async () => {
      planBtn!.click();
    });
    expect(container.textContent).toContain('正在回看「双规划」环节（只读）');
    expect(container.textContent).toContain('选手 A');
    expect(container.textContent).toContain('选手 B');
    expect(container.textContent).toContain('方案 A');
    expect(container.textContent).toContain('方案 B');
    // 只读态禁止任何变更按钮
    expect(container.querySelector('button[aria-label="停止此角色"]')).toBeNull();
    expect(container.querySelector('button[aria-label="重试"]')).toBeNull();
    expect(container.querySelector('button[aria-label="调整角色"]')).toBeNull();
    expect(container.textContent).not.toContain('剔除');

    // 点击「选手 A」卡片打开只读 RaceLaneSheet（无停止/重试/调参按钮）
    const racerACard = Array.from(container.querySelectorAll('div.cursor-pointer.rounded-2xl')).find((el) =>
      (el.textContent ?? '').includes('选手 A'),
    ) as HTMLElement | undefined;
    expect(racerACard).toBeTruthy();
    await act(async () => {
      racerACard!.click();
    });
    await flushTick();
    expect(document.body.querySelector('button[aria-label="停止此角色"]')).toBeNull();
    expect(document.body.querySelector('button[aria-label="调整角色"]')).toBeNull();
    const closeSheetBtn = document.body.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    await act(async () => {
      closeSheetBtn?.click();
    });

    // 3. 回看态切换到「裁判」环节：展示只读最终方案与裁判卡，不出现批注输入框/定稿钮
    await act(async () => {
      judgeBtn!.click();
    });
    await flushTick();
    expect(container.textContent).toContain('正在回看「裁判融合」环节（只读）');
    expect(container.textContent).toContain('最终方案正文');
    expect(container.textContent).toContain('裁判');
    expect(container.querySelector('textarea')).toBeNull();

    // 4. 回看态点击当前节点「执行」可回到现场
    expect(buildBtn!.disabled).toBe(false);
    await act(async () => {
      buildBtn!.click();
    });
    expect(container.textContent).not.toContain('正在回看');
    expect(container.querySelector('button[aria-label="停止此角色"]')).not.toBeNull();

    // 5. 再进回看，点击「回到当前（执行）」按钮同样退出回看
    await act(async () => {
      planBtn!.click();
    });
    expect(container.textContent).toContain('正在回看「双规划」环节（只读）');
    const backToLiveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('回到当前'),
    );
    expect(backToLiveBtn).toBeTruthy();
    await act(async () => {
      backToLiveBtn!.click();
    });
    expect(container.textContent).not.toContain('正在回看');

    // 6. 实际阶段恰好推进/切到正在回看的阶段时自动归位
    await act(async () => {
      planBtn!.click();
    });
    expect(container.textContent).toContain('正在回看「双规划」环节（只读）');
    const backToPlanning = makeRace({
      stage: 'planning',
      preJudgeMode: 'designate',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
    });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [backToPlanning.id]: backToPlanning } });
    });
    expect(container.textContent).not.toContain('正在回看');
  });

  it('修复回环支线：有已结束轮次（repairReviewRound）时可点入只读逐轮回看；进行中首轮不可点', async () => {
    const liveRound1 = makeRace(
      {
        stage: 'repairing',
        repairRound: 1,
        maxRepairRounds: 3,
        audit: { passed: false, issues: ['缺少测试'], body: 'audit body' },
        repairHistory: [
          {
            round: 1,
            trigger: { passed: false, issues: ['缺少测试'], body: 'audit body' },
            startedAt: 1000,
          },
        ],
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sbld', auditor: 'saud' },
      },
      {},
      { sessionStatuses: { builder: 'running', auditor: 'idle' } },
    );
    mountRace(liveRound1);
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    await flushTick();

    const liveLoopBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('修复第 1 轮'),
    ) as HTMLButtonElement | undefined;
    expect(liveLoopBtn).toBeTruthy();
    expect(liveLoopBtn!.disabled).toBe(true);

    // 切到第 1 轮重审（auditing，repairReviewRound=1）：修复回环支线变为可点
    const reauditing = makeRace(
      {
        stage: 'auditing',
        repairRound: 1,
        maxRepairRounds: 3,
        audit: { passed: false, issues: ['缺少单测覆盖'], body: 'audit body' },
        repairHistory: [
          {
            round: 1,
            trigger: { passed: false, issues: ['缺少单测覆盖'], body: 'audit body' },
            decision: 'accept_all',
            builderMessageId: 'u-r1',
            startedAt: 1000,
            endedAt: 2000,
          },
        ],
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sbld', auditor: 'saud' },
      },
      {},
      { sessionStatuses: { builder: 'idle', auditor: 'running' } },
    );
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [reauditing.id]: reauditing } });
    });

    const loopBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('修复第 1 轮'),
    ) as HTMLButtonElement | undefined;
    expect(loopBtn).toBeTruthy();
    expect(loopBtn!.disabled).toBe(false);

    await act(async () => {
      loopBtn!.click();
    });

    expect(container.textContent).toContain('正在回看「修复回环 · 第 1 轮」环节（只读）');
    expect(container.textContent).toContain('执行者：全部接受');
    expect(container.textContent).toContain('缺少单测覆盖');
    expect(container.textContent).not.toContain('人工放行');
    expect(container.querySelector('button[aria-label="停止此角色"]')).toBeNull();
  });

  it('完赛（done）：顶部步骤条可回看前置环节，点击「统计」或「回到当前」返回完赛汇总', async () => {
    const doneRace = makeRace(
      {
        stage: 'done',
        delivered: true,
        outcome: 'delivered',
        audit: { passed: true, issues: [], body: 'ok' },
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld', auditor: 'saud' },
      },
      {},
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    mountRace(doneRace);
    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });
    await flushTick();

    const [, , , buildBtn, auditBtn, doneBtn] = stepperButtons();
    expect(buildBtn!.disabled).toBe(false);
    expect(auditBtn!.disabled).toBe(false);
    expect(doneBtn!.disabled).toBe(true);

    await act(async () => {
      auditBtn!.click();
    });
    expect(container.textContent).toContain('正在回看「独立审计」环节（只读）');
    expect(container.textContent).toContain('审计通过');
    expect(doneBtn!.disabled).toBe(false);

    await act(async () => {
      doneBtn!.click();
    });
    expect(container.textContent).not.toContain('正在回看');
    expect(container.textContent).toContain('赛马圆满收官');
  });
});

describe('RacePage · 顶栏与角色卡动作按钮顺序统一', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], raceViewModels: {}, raceArtifacts: {}, raceMessages: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  const isBefore = (a: Element | null, b: Element | null): boolean =>
    Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);

  it('顶栏与执行卡/选手卡统一「调整在前、暂停/重试在后、放大最右」', async () => {
    const buildingVm = makeRace(
      {
        stage: 'building',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          builder: { engine: 'kimi', modelId: 'k3.1-pro' },
        },
        sessions: { racerA: 'sess-a', racerB: 'sess-b', builder: 'sess-builder' },
      },
      {},
      { sessionStatuses: { builder: 'running' } },
    );
    useRemoteStore.setState({
      raceViewModels: { [buildingVm.id]: buildingVm },
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const topTune = container.querySelector('button[aria-label="调整整场角色"]');
    const topStop = container.querySelector('button[aria-label="中止"]');
    expect(isBefore(topTune, topStop)).toBe(true);

    const execCard = container.querySelector('div.cursor-pointer.rounded-2xl');
    expect(execCard).not.toBeNull();
    const cardTune = execCard!.querySelector('button[aria-label="调整角色"]');
    const cardStop = execCard!.querySelector('button[aria-label="停止此角色"]');
    const cardZoom = execCard!.querySelector('svg.lucide-maximize2');
    expect(isBefore(cardTune, cardStop)).toBe(true);
    expect(isBefore(cardStop, cardZoom)).toBe(true);

    const stoppedRacerVm = makeRace(
      {
        stage: 'planning',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { racerA: 'sess-a', racerB: 'sess-b' },
      },
      {},
      { sessionStatuses: { racerA: 'idle', racerB: 'running' } },
    );
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [stoppedRacerVm.id]: stoppedRacerVm } });
    });

    const cards = [...container.querySelectorAll('div.cursor-pointer.rounded-2xl')];
    expect(cards.length).toBe(2);
    const stoppedTune = cards[0]!.querySelector('button[aria-label="调整角色"]');
    const stoppedRetry = cards[0]!.querySelector('button[aria-label="重试"]');
    const stoppedZoom = cards[0]!.querySelector('svg.lucide-maximize2');
    expect(isBefore(stoppedTune, stoppedRetry)).toBe(true);
    expect(isBefore(stoppedRetry, stoppedZoom)).toBe(true);
  });
});

describe('RacePage · M1c 武装确认 / 终态三态 / 预设剔除警告', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      raceViewModels: {},
      raceArtifacts: {},
      raceMessages: {},
      showToast: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('顶栏中止钮走 3s 武装确认并在 3s 后自动复位，二次点击触发 stopRace', async () => {
    vi.useFakeTimers();
    const stopRace = vi.fn().mockResolvedValue(true);
    const vm = makeRace({
      id: 'race-stop-1',
      stage: 'planning',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
    });
    useRemoteStore.setState({
      racesLoaded: true,
      raceViewModels: { [vm.id]: vm },
      stopRace,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-stop-1" />);
    });

    const getStopBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="中止"], button[aria-label="确认中止？"]')!;

    await act(async () => {
      getStopBtn().click();
    });
    expect(stopRace).not.toHaveBeenCalled();
    expect(getStopBtn().getAttribute('aria-label')).toBe('确认中止？');

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(getStopBtn().getAttribute('aria-label')).toBe('中止');

    await act(async () => {
      getStopBtn().click();
    });
    await act(async () => {
      getStopBtn().click();
    });
    expect(stopRace).toHaveBeenCalledWith('race-stop-1');
  });

  it('stage=done 时区分已冲线 / 已中止 / 未执行三态，点击未执行卡不打开泳道抽屉', async () => {
    const doneVm = makeRace(
      {
        id: 'race-done-1',
        stage: 'done',
        outcome: 'aborted',
        delivered: false,
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
        },
        sessions: { racerA: 'sa', racerB: 'sb' },
      },
      {},
      {
        sessionStatuses: { racerA: 'idle', racerB: 'idle' },
        roleViewPatches: {
          racerA: { memberStatus: 'finished', terminalRoleState: 'finished', hasSession: true },
          racerB: { memberStatus: 'stopped', terminalRoleState: 'stopped', hasSession: true },
          judge: { memberStatus: 'waiting', terminalRoleState: 'skipped', hasSession: false },
        },
      },
    );
    useRemoteStore.setState({
      racesLoaded: true,
      raceViewModels: { [doneVm.id]: doneVm },
    });

    await act(async () => {
      root.render(<RacePage raceId="race-done-1" />);
    });

    const cardA = container.querySelector<HTMLElement>('[data-terminal-state="finished"]')!;
    const cardB = container.querySelector<HTMLElement>('[data-terminal-state="stopped"]')!;
    const cardJudge = container.querySelector<HTMLElement>('[data-terminal-state="skipped"]')!;

    expect(cardA.textContent).toContain('已冲线');
    expect(cardB.textContent).toContain('已中止');
    expect(cardJudge.textContent).toContain('未执行');

    await act(async () => {
      cardJudge.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      cardB.click();
    });
    const sheetText = document.body.textContent ?? '';
    expect(sheetText).toContain('已中止');
  });

  it('preJudgeMode=designate 时点击预设选手剔除钮提示将转为人工选策略', async () => {
    const planningVm = makeRace({
      id: 'race-des-1',
      stage: 'planning',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        racerC: { engine: 'opencode', modelId: 'o3' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', racerC: 'sc' },
    });
    useRemoteStore.setState({
      racesLoaded: true,
      raceViewModels: { [planningVm.id]: planningVm },
    });

    await act(async () => {
      root.render(<RacePage raceId="race-des-1" />);
    });

    const cardA = container.querySelectorAll('div.rounded-2xl.border.p-3')[0]!;
    const elimA = Array.from(cardA.querySelectorAll('button')).find((b) => b.textContent?.includes('剔除'))!;
    await act(async () => {
      elimA.click();
    });
    expect(elimA.textContent).toContain('确认剔除？将转为人工选策略');
  });

  it('showHalted 横幅解耦 showTuneStage：即使无可调角色，中断态仍显示「继续」主按钮；展示 contextSeed chip', async () => {
    const resumeRace = vi.fn().mockResolvedValue(true);
    const haltedVm = makeRace({
      id: 'race-halted-notune',
      stage: 'planning',
      interrupted: true,
      contextSeed: '来自宿主对话摘录：\n1. 保持 API 兼容',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
    });
    // 清空 banner.tuneableRoles（模拟无可调角色）以验证横幅不依赖 showTuneStage
    haltedVm.banner = { ...haltedVm.banner, tuneableRoles: [] };
    useRemoteStore.setState({
      racesLoaded: true,
      raceViewModels: { [haltedVm.id]: haltedVm },
      resumeRace,
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
      raceArtifacts: { [`${haltedVm.id}:contextSeed`]: '1. 保持 API 兼容' },
    });

    await act(async () => {
      root.render(<RacePage raceId="race-halted-notune" />);
    });

    expect(container.textContent).toContain('此赛马被应用重启打断');
    const tuneBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('调整角色'),
    );
    expect(tuneBtn).toBeUndefined();
    const resumeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    expect(resumeBtn).toBeTruthy();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(resumeRace).toHaveBeenCalledWith('race-halted-notune');

    const seedChip = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('带入 1 条上下文'),
    );
    expect(seedChip).toBeTruthy();
  });

  it('进度条等待确认态（1A 呼吸问号 + 2 不吸顶 + 3 覆盖流程定位）：decision / finalize / undelivered 停星轨、可点定位并高亮目标卡', async () => {
    const origScrollIntoView = Element.prototype.scrollIntoView;
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    try {
      // 1) judging awaitingDecision：第 3 步不挂星轨、显示呼吸问号、可点击；从回看态点击会回到现场并聚焦决策卡
      const decisionRace = makeRace(
        {
          id: 'race-await-decision',
          stage: 'judging',
          interrupted: false,
          adopt: undefined,
          artifacts: { planA: 'Plan A', planB: 'Plan B' },
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5' },
            racerB: { engine: 'kimi', modelId: 'k3' },
            judge: { engine: 'codex', modelId: 'gpt-5' },
          },
          sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
        },
        {},
        { sessionStatuses: { judge: 'idle' } },
      );
      useRemoteStore.setState({
        racesLoaded: true,
        raceViewModels: { [decisionRace.id]: decisionRace },
        raceArtifacts: {},
        raceMessages: {},
        sessions: [],
        sessionsLoaded: true,
      });
      await act(async () => {
        root.render(<RacePage raceId="race-await-decision" />);
      });

      const stepPlan = container.querySelector<HTMLButtonElement>('[data-race-circuit-node="planning"]')!;
      const stepJudge = container.querySelector<HTMLButtonElement>('[data-race-circuit-node="judging"]')!;
      expect(stepJudge.getAttribute('data-race-circuit-status')).toBe('awaiting');
      expect(stepJudge.disabled).toBe(false);
      expect(stepJudge.querySelector('circle[r="15"]')).toBeNull();
      expect(stepJudge.querySelector('svg.breathe')).not.toBeNull();

      // 现场直接点第 3 步 → 滚动定位并高亮决策卡
      await act(async () => {
        stepJudge.click();
      });
      expect(scrollIntoViewSpy).toHaveBeenCalled();
      expect(container.querySelector('[data-race-awaiting-target="decision"]')?.className).toContain('race-awaiting-flash');

      // 切到「双规划」只读回看后点第 3 步 → 退出回看并重新聚焦决策卡
      scrollIntoViewSpy.mockClear();
      await act(async () => {
        stepPlan.click();
      });
      expect(container.textContent).toContain('正在回看');
      expect(container.querySelector('[data-race-awaiting-target="decision"]')).toBeNull();
      await act(async () => {
        stepJudge.click();
      });
      expect(container.textContent).not.toContain('正在回看');
      expect(container.querySelector('[data-race-awaiting-target="decision"]')?.className).toContain('race-awaiting-flash');
      expect(scrollIntoViewSpy).toHaveBeenCalled();

      // 2) judging awaitingFinalize：第 3 步显示呼吸问号并聚焦定稿卡
      scrollIntoViewSpy.mockClear();
      const finalizeRace = makeRace(
        {
          id: 'race-await-finalize',
          stage: 'judging',
          interrupted: false,
          adopt: { strategy: 'adoptA' },
          finalPlan: '# Final Plan v1',
          finalPlanVersion: 1,
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5' },
            racerB: { engine: 'kimi', modelId: 'k3' },
            judge: { engine: 'codex', modelId: 'gpt-5' },
          },
          sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
        },
        {},
        { sessionStatuses: { judge: 'idle' } },
      );
      useRemoteStore.setState({
        raceViewModels: { [finalizeRace.id]: finalizeRace },
        raceArtifacts: { 'race-await-finalize:finalPlan': '# Final Plan v1' },
      });
      await act(async () => {
        root.render(<RacePage raceId="race-await-finalize" />);
      });
      const stepFinalize = container.querySelector<HTMLButtonElement>('[data-race-circuit-node="judging"]')!;
      expect(stepFinalize.getAttribute('data-race-circuit-status')).toBe('awaiting');
      expect(stepFinalize.querySelector('circle[r="15"]')).toBeNull();
      expect(stepFinalize.querySelector('svg.breathe')).not.toBeNull();
      await act(async () => {
        stepFinalize.click();
      });
      expect(container.querySelector('[data-race-awaiting-target="finalize"]')?.className).toContain('race-awaiting-flash');
      expect(scrollIntoViewSpy).toHaveBeenCalled();

      // 3) done + needsAttention（undelivered）：第 6 步「统计」显示呼吸问号（非 ✓），点击定位审计续修/放行卡
      scrollIntoViewSpy.mockClear();
      const undeliveredRace = makeRace(
        {
          id: 'race-await-undelivered',
          stage: 'done',
          outcome: 'undelivered',
          delivered: false,
          repairRound: 3,
          maxRepairRounds: 3,
          audit: { passed: false, issues: ['需补单测'], body: 'detail' },
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5' },
            racerB: { engine: 'kimi', modelId: 'k3' },
            judge: { engine: 'codex', modelId: 'gpt-5' },
            builder: { engine: 'codex', modelId: 'gpt-5' },
            auditor: { engine: 'kimi', modelId: 'k3' },
          },
          sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld', auditor: 'saud' },
        },
        {},
        { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
      );
      useRemoteStore.setState({ raceViewModels: { [undeliveredRace.id]: undeliveredRace } });
      await act(async () => {
        root.render(<RacePage raceId="race-await-undelivered" />);
      });
      const stepStats = container.querySelector<HTMLButtonElement>('[data-race-circuit-node="done"]')!;
      expect(stepStats.getAttribute('data-race-circuit-status')).toBe('awaiting');
      expect(stepStats.disabled).toBe(false);
      expect(stepStats.textContent).not.toContain('✓');
      expect(stepStats.querySelector('svg.breathe')).not.toBeNull();
      await act(async () => {
        stepStats.click();
      });
      expect(container.querySelector('[data-race-awaiting-target="undelivered"]')?.className).toContain('race-awaiting-flash');
      expect(scrollIntoViewSpy).toHaveBeenCalled();

      // 4) error 态（非 interrupted）：停止星轨，不误报正在运行
      const erroredRace = makeRace({
        id: 'race-error-circuit',
        stage: 'building',
        interrupted: false,
        error: '执行失败',
      });
      useRemoteStore.setState({ raceViewModels: { [erroredRace.id]: erroredRace } });
      await act(async () => {
        root.render(<RacePage raceId="race-error-circuit" />);
      });
      const stepBuildErr = container.querySelector<HTMLButtonElement>('[data-race-circuit-node="building"]')!;
      expect(stepBuildErr.getAttribute('data-race-circuit-status')).toBe('error');
      expect(stepBuildErr.querySelector('circle[r="15"]')).toBeNull();
      // 错误态节点底色须与面板底色混色保持不透明，防止贯穿轨道线穿透节点数字（2027-01-01 截图回归）。
      const errCircle = stepBuildErr.querySelector<HTMLElement>('.rounded-full');
      expect(errCircle?.getAttribute('style')).toContain('var(--bg-panel)');
      expect(errCircle?.getAttribute('style')).not.toContain('transparent');
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('执行者拒绝全部审计意见：顶部暖色裁决卡含理由与人工放行（去重下方审计卡），关闭横幅后下方自动回显', async () => {
    const overrideRaceAudit = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ overrideRaceAudit });
    const rejectedVm = makeRace(
      {
        id: 'race-reject-all-m',
        stage: 'repairing',
        interrupted: true,
        error: '执行者拒绝全部审计意见，回合已停止，请人工介入',
        repairRound: 2,
        maxRepairRounds: 5,
        audit: { passed: false, issues: ['改动摘要缺失'], body: 'full' },
        delivered: false,
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'kimi', modelId: 'k3' },
        },
        sessions: { builder: 'sbld', auditor: 'saud' },
      },
      {},
      {
        sessionStatuses: { builder: 'idle', auditor: 'idle' },
        activities: { builder: '不同意全部 18 项：改动摘要并非本会话产出' },
      },
    );
    useRemoteStore.setState({ raceViewModels: { [rejectedVm.id]: rejectedVm } });
    await act(async () => {
      root.render(<RacePage raceId="race-reject-all-m" />);
    });

    const banner = container.querySelector('[data-testid="mobile-builder-rejected-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('执行者拒绝全部审计意见，等你裁决');
    expect(banner!.textContent).toContain('不同意全部 18 项');
    expect(banner!.textContent).toContain('查看执行过程');
    expect(banner!.textContent).toContain('调整角色');
    expect(banner!.textContent).toContain('人工放行');
    expect(banner!.textContent).toContain('重试当前阶段');

    // 全页只应出现一个「人工放行」按钮（不与下方 RaceAuditCard 重复）
    const overrideButtons = () =>
      Array.from(container.querySelectorAll('button')).filter(
        (b) => b.textContent?.includes('人工放行') || b.textContent?.includes('确认放行'),
      );
    expect(overrideButtons()).toHaveLength(1);
    expect(banner!.contains(overrideButtons()[0]!)).toBe(true);

    // 3s 二段确认
    await act(async () => {
      overrideButtons()[0]!.click();
    });
    expect(overrideButtons()[0]!.textContent).toContain('确认放行？');
    expect(overrideRaceAudit).not.toHaveBeenCalled();

    // 关闭顶部横幅 → 下方 RaceAuditCard 自动回显人工放行兜底
    const closeBtn = banner!.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn.click();
    });
    expect(container.querySelector('[data-testid="mobile-builder-rejected-banner"]')).toBeNull();
    expect(overrideButtons()).toHaveLength(1);
  });
});
