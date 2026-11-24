/**
 * 双端 `useSessionActivity` Hook 共用夹具（桌面 / 移动各一份测试同时消费）。
 *
 * 同一套 sessions / races / 后台任务 / XAgent 信号 / dispatching / sending 场景驱动两端
 * Hook，输出统一投影为 {@link ActivityProjection} 后逐项比对。**唯一的平台差异**是
 * 桌面本地 `sending`（手机端没有这条轴）：`sending` 场景在移动端按空闲断言，桌面端由
 * `expectDesktop` 显式覆写为 dispatch 运行态，其余场景两端期望完全一致。
 */

import type { RaceStage } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import type {
  SessionActivitySnapshot,
  SessionActivitySource,
  SessionDisplayPhase,
} from '@shared/sessionActivity';
import type { EngineId, SessionMeta } from '@shared/types';

import { makeTestRaceViewModel, type TestRaceGroupOverrides } from './raceViewModelFixture';

/** 只有赛马宿主记录、没有会话元数据的 id（活跃表也必须覆盖）。 */
export const RACE_ONLY_HOST_ID = 'race-only-host';

export type ActivityFixturePlatform = 'desktop' | 'mobile';

export interface ActivityProjection {
  inFlight: boolean;
  conversationRunning: boolean;
  bgRunning: boolean;
  ownBlocking: boolean;
  isRunning: boolean;
  isAwaiting: boolean;
  isError: boolean;
  isInterrupted: boolean;
  displayPhase: SessionDisplayPhase;
  source: SessionActivitySource;
  raceActive: boolean;
  archiveBlocked: boolean;
}

/** 只投影语义位，排除 rank（排序分由共享核派生，不在这里复刻第二套口径）。 */
export function projectActivity(snapshot: SessionActivitySnapshot): ActivityProjection {
  return {
    inFlight: snapshot.inFlight,
    conversationRunning: snapshot.conversationRunning,
    bgRunning: snapshot.bgRunning,
    ownBlocking: snapshot.ownBlocking,
    isRunning: snapshot.isRunning,
    isAwaiting: snapshot.isAwaiting,
    isError: snapshot.isError,
    isInterrupted: snapshot.isInterrupted,
    displayPhase: snapshot.displayPhase,
    source: snapshot.source,
    raceActive: snapshot.raceActive,
    archiveBlocked: snapshot.archiveBlocked,
  };
}

function projection(patch: Partial<ActivityProjection>): ActivityProjection {
  return {
    inFlight: false,
    conversationRunning: false,
    bgRunning: false,
    ownBlocking: false,
    isRunning: false,
    isAwaiting: false,
    isError: false,
    isInterrupted: false,
    displayPhase: 'idle',
    source: null,
    raceActive: false,
    archiveBlocked: false,
    ...patch,
  };
}

/** 双端同构的最小会话元数据（SessionMeta 结构上满足移动端 SessionSummary 投影）。 */
export function fixtureSession(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `title-${id}`,
    cwd: '',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...patch,
  };
}

export interface ActivityRaceInput {
  id: string;
  host: string;
  stage: RaceStage;
  awaitingDecision?: boolean;
  awaitingFinalize?: boolean;
  interrupted?: boolean;
  updatedAt?: number;
  activeAt?: number;
  preJudgeMode?: TestRaceGroupOverrides['preJudgeMode'];
}

/** 组件/Store 可直接写入的完整 `RaceViewModel` 测试夹具。 */
export function activityRace(input: ActivityRaceInput): RaceViewModel<EngineId> {
  const {
    id,
    host,
    stage,
    awaitingDecision = false,
    awaitingFinalize = false,
    interrupted = false,
    updatedAt = 1000,
    activeAt,
    preJudgeMode,
  } = input;
  return makeTestRaceViewModel(
    {
      id,
      parentSessionId: host,
      stage,
      updatedAt,
      ...(preJudgeMode ? { preJudgeMode } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    },
    {
      awaitingDecision,
      awaitingFinalize,
      ...(activeAt !== undefined ? { activeAt } : {}),
    },
    { includeBodies: false, now: updatedAt },
  );
}

export interface ActivityHookScenario {
  sessions: SessionMeta[];
  races: Record<string, RaceViewModel<EngineId>>;
  /** store 原生后台活跃：桌面 `ui.bgPending` / 手机 `digest.bg`。 */
  backgroundIds: string[];
  /** XAgent 宿主活跃信号（双端 `parentSignals`）。 */
  xagentActiveIds: string[];
  dispatching: Record<string, boolean>;
  sending: Record<string, boolean>;
  /** 双端共同期望（桌面 `sending` 场景例外，见 `expectDesktop`）。 */
  expect: Record<string, ActivityProjection>;
  /** 桌面专属覆写；缺省沿用 `expect`。 */
  expectDesktop?: Record<string, ActivityProjection>;
}

const RACE_HOST_IDS = [
  'planning',
  'building',
  'judging-preview',
  'awaiting-decision',
  'awaiting-finalize',
  'race-interrupted',
  'race-mixed',
] as const;

const SESSION_IDS = [
  'idle',
  ...RACE_HOST_IDS,
  'starting-quiet',
  'starting-bg',
  'bg-idle',
  'xagent-idle',
  'dispatching',
  'sending',
  'locked',
  'session-interrupted',
  'awaiting-session',
  'running-session',
  'error-session',
  'closed-session',
] as const;

const expecting: Record<string, ActivityProjection> = {
  idle: projection({}),
  planning: projection({
    isRunning: true,
    displayPhase: 'running',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
  building: projection({
    isRunning: true,
    displayPhase: 'running',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
  'judging-preview': projection({
    isRunning: true,
    displayPhase: 'running',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
  'awaiting-decision': projection({
    isAwaiting: true,
    displayPhase: 'awaiting',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
  'awaiting-finalize': projection({
    isAwaiting: true,
    displayPhase: 'awaiting',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
  'race-interrupted': projection({
    isInterrupted: true,
    displayPhase: 'interrupted',
  }),
  'race-mixed': projection({
    // 同一宿主既有等待人工的场次、又有在跑的场次：两个正交位同时为真。
    isRunning: true,
    isAwaiting: true,
    displayPhase: 'awaiting',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
  'starting-quiet': projection({
    displayPhase: 'starting',
    archiveBlocked: true,
  }),
  'starting-bg': projection({
    bgRunning: true,
    isRunning: true,
    displayPhase: 'running',
    source: 'background',
    archiveBlocked: true,
  }),
  'bg-idle': projection({
    bgRunning: true,
    isRunning: true,
    displayPhase: 'running',
    source: 'background',
  }),
  'xagent-idle': projection({
    bgRunning: true,
    isRunning: true,
    displayPhase: 'running',
    source: 'background',
  }),
  dispatching: projection({
    inFlight: true,
    conversationRunning: true,
    isRunning: true,
    displayPhase: 'running',
    source: 'dispatch',
    archiveBlocked: true,
  }),
  // 手机端没有本地 sending 轴：同一场景保持空闲。
  sending: projection({}),
  locked: projection({ archiveBlocked: true }),
  'session-interrupted': projection({
    isInterrupted: true,
    displayPhase: 'interrupted',
  }),
  'awaiting-session': projection({
    ownBlocking: true,
    isAwaiting: true,
    displayPhase: 'awaiting',
    source: 'turn',
    archiveBlocked: true,
  }),
  'running-session': projection({
    conversationRunning: true,
    isRunning: true,
    displayPhase: 'running',
    source: 'turn',
    archiveBlocked: true,
  }),
  'error-session': projection({
    ownBlocking: true,
    isError: true,
    displayPhase: 'error',
  }),
  'closed-session': projection({}),
  [RACE_ONLY_HOST_ID]: projection({
    isRunning: true,
    displayPhase: 'running',
    source: 'race',
    raceActive: true,
    archiveBlocked: true,
  }),
};

const SESSION_STATUS_BY_ID: Partial<Record<(typeof SESSION_IDS)[number], SessionMeta['status']>> = {
  'starting-quiet': 'starting',
  'starting-bg': 'starting',
  'awaiting-session': 'awaiting',
  'running-session': 'running',
  'error-session': 'error',
  'closed-session': 'closed',
};

const SESSION_PATCH_BY_ID: Partial<Record<(typeof SESSION_IDS)[number], Partial<SessionMeta>>> = {
  locked: { locked: true },
  'session-interrupted': { interrupted: { at: 900 } },
};

export const ACTIVITY_HOOK_SCENARIO: ActivityHookScenario = {
  sessions: SESSION_IDS.map((id) =>
    fixtureSession(id, {
      ...(SESSION_STATUS_BY_ID[id] ? { status: SESSION_STATUS_BY_ID[id] } : {}),
      ...SESSION_PATCH_BY_ID[id],
    }),
  ),
  races: {
    'race-planning': activityRace({ id: 'race-planning', host: 'planning', stage: 'planning' }),
    'race-building': activityRace({ id: 'race-building', host: 'building', stage: 'building' }),
    'race-judging-preview': activityRace({
      id: 'race-judging-preview',
      host: 'judging-preview',
      stage: 'judging',
      preJudgeMode: 'auto',
      updatedAt: 1200,
    }),
    'race-awaiting-decision': activityRace({
      id: 'race-awaiting-decision',
      host: 'awaiting-decision',
      stage: 'judging',
      awaitingDecision: true,
      updatedAt: 1300,
    }),
    'race-awaiting-finalize': activityRace({
      id: 'race-awaiting-finalize',
      host: 'awaiting-finalize',
      stage: 'judging',
      awaitingDecision: true,
      awaitingFinalize: true,
      updatedAt: 1400,
    }),
    'race-interrupted': activityRace({
      id: 'race-interrupted',
      host: 'race-interrupted',
      stage: 'building',
      interrupted: true,
      updatedAt: 1500,
    }),
    'race-mixed-awaiting': activityRace({
      id: 'race-mixed-awaiting',
      host: 'race-mixed',
      stage: 'judging',
      awaitingDecision: true,
      updatedAt: 1600,
    }),
    'race-mixed-running': activityRace({
      id: 'race-mixed-running',
      host: 'race-mixed',
      stage: 'building',
      updatedAt: 1700,
    }),
    'race-only': activityRace({
      id: 'race-only',
      host: RACE_ONLY_HOST_ID,
      stage: 'building',
      updatedAt: 1800,
    }),
  },
  backgroundIds: ['starting-bg', 'bg-idle'],
  xagentActiveIds: ['xagent-idle'],
  dispatching: { dispatching: true },
  sending: { sending: true },
  expect: expecting,
  expectDesktop: {
    sending: projection({
      inFlight: true,
      conversationRunning: true,
      isRunning: true,
      displayPhase: 'running',
      source: 'dispatch',
      archiveBlocked: true,
    }),
  },
};

/** 逐项比较用的平台期望（桌面仅对显式覆写的 id 取覆写值）。 */
export function expectedActivityFor(
  platform: ActivityFixturePlatform,
  id: string,
): ActivityProjection | undefined {
  if (platform === 'desktop') {
    const override = ACTIVITY_HOOK_SCENARIO.expectDesktop?.[id];
    if (override) return override;
  }
  return ACTIVITY_HOOK_SCENARIO.expect[id];
}

export const ACTIVITY_SCENARIO_IDS: readonly string[] = [...SESSION_IDS, RACE_ONLY_HOST_ID];
