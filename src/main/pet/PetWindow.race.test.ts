/**
 * PetWindow 赛马活跃态接线：只读 viewModels({includeBodies:false}) + domainBus.race.updated。
 *
 * 覆盖：宿主仅赛马 running/awaiting/interrupted 的任务与心境、角色会话不单独入列、
 * 事件即时 sync、destroy 退订、重复 bind 先退旧 listener、lastMood 去重与临时心境保护。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => 'C:/dummy', getPath: () => 'C:/dummy/userData' },
  nativeTheme: { shouldUseDarkColors: false },
  screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
  BrowserWindow: class {},
  ipcMain: { on: vi.fn() },
}));
vi.mock('../notify/NotificationCenter', () => ({
  notificationCenter: () => ({ onNotification: () => () => undefined }),
}));
vi.mock('../system/deviceMonitor', () => ({
  getDeviceMonitor: () => ({ onOverload: () => () => undefined, onNormal: () => () => undefined }),
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./PetBubbleWindow', () => ({
  PetBubbleWindow: class {
    setTheme = vi.fn();
    showBubble = vi.fn();
    hideHoverBubble = vi.fn();
    isHoverActive = (): boolean => false;
    isNotificationActive = (): boolean => false;
    updateBodyText = vi.fn();
    updatePosition = vi.fn();
    hideBubble = vi.fn();
    warmup = vi.fn();
    applyMode = vi.fn();
    destroy = vi.fn();
    getWindow = (): undefined => undefined;
  },
}));

import type { PetMood, PetTaskItem, SessionMeta } from '@shared/types';
import type { RaceEvent } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { createDomainEventBus } from '../app/domainEventBus';
import { activityRace } from '../../../test/sessionActivityHookFixture';
import { PetWindow, type PetRaceSource } from './PetWindow';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

const settings = {
  get: () => ({ pet: 'overlay', themeMode: 'light' }),
  set: vi.fn(),
} as unknown as SettingsStore;

function sessionsOf(metas: SessionMeta[]): SessionManager {
  return {
    list: () => metas,
    onMetasChanged: () => () => undefined,
    onLiveActivity: () => () => undefined,
    isDispatching: () => false,
    backgroundCountsFor: () => undefined,
    backgroundTasksSnapshot: () => null,
    getLiveSnippet: () => undefined,
  } as unknown as SessionManager;
}

interface PetInternals {
  getActiveTasks(): PetTaskItem[];
  syncStatus(): void;
  setTempMood(mood: PetMood, durationMs: number): void;
  pushMood(mood: PetMood): void;
  destroy(): void;
  lastMood: PetMood;
}

function makePet(metas: SessionMeta[], models: RaceViewModel[]): {
  pet: PetWindow;
  internals: PetInternals;
  viewModels: ReturnType<typeof vi.fn>;
  setModels: (next: RaceViewModel[]) => void;
} {
  let current = models;
  const viewModels = vi.fn(() => current);
  const pet = new PetWindow(() => undefined, settings, sessionsOf(metas));
  return {
    pet,
    internals: pet as unknown as PetInternals,
    viewModels,
    setModels: (next) => {
      current = next;
    },
  };
}

function raceSourceOf(viewModels: ReturnType<typeof vi.fn>): PetRaceSource {
  return { viewModels: viewModels as unknown as PetRaceSource['viewModels'] };
}

function emitRaceUpdated(bus: ReturnType<typeof createDomainEventBus>): void {
  bus.emit({ type: 'race.updated', raceId: 'r1', event: {} as unknown as RaceEvent });
}

describe('PetWindow · 赛马宿主活跃态', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('宿主仅赛马 running → working 任务与 running 心境；只读投影 includeBodies:false，角色会话不入列', () => {
    const { pet, internals, viewModels } = makePet(
      [meta('host'), meta('role', { status: 'running', raceId: 'r1' })],
      [activityRace({ id: 'r1', host: 'host', stage: 'building', updatedAt: 100 })],
    );
    const bus = createDomainEventBus();
    pet.bindRaces(raceSourceOf(viewModels), bus);

    const tasks = internals.getActiveTasks();
    expect(tasks.map((t) => [t.id, t.kind])).toEqual([['host', 'working']]);
    expect(internals.lastMood).toBe('running');
    expect(viewModels).toHaveBeenCalledWith({ includeBodies: false });
  });

  it('宿主仅赛马 awaitingDecision → awaiting 任务/心境（优先于 running）', () => {
    const { pet, internals, viewModels, setModels } = makePet(
      [meta('host')],
      [activityRace({ id: 'r1', host: 'host', stage: 'judging', awaitingDecision: true, updatedAt: 100 })],
    );
    const bus = createDomainEventBus();
    pet.bindRaces(raceSourceOf(viewModels), bus);
    expect(internals.getActiveTasks().map((t) => [t.id, t.kind])).toEqual([['host', 'awaiting']]);
    expect(internals.lastMood).toBe('awaiting');

    // 同宿主再叠一场 running：仍按 awaiting 优先。
    setModels([
      activityRace({ id: 'r1', host: 'host', stage: 'judging', awaitingDecision: true, updatedAt: 100 }),
      activityRace({ id: 'r2', host: 'host', stage: 'building', updatedAt: 200 }),
    ]);
    expect(internals.getActiveTasks().map((t) => [t.id, t.kind])).toEqual([['host', 'awaiting']]);
  });

  it('宿主仅赛马 interrupted → error 任务/心境（待恢复提示，不计 working）', () => {
    const { pet, internals, viewModels } = makePet(
      [meta('host')],
      [activityRace({ id: 'r1', host: 'host', stage: 'building', interrupted: true, updatedAt: 100 })],
    );
    const bus = createDomainEventBus();
    pet.bindRaces(raceSourceOf(viewModels), bus);

    const tasks = internals.getActiveTasks();
    expect(tasks.map((t) => [t.id, t.kind])).toEqual([['host', 'error']]);
    expect(tasks[0]?.body).toContain('手动打断');
    expect(internals.lastMood).toBe('error');
  });

  it('race.updated 到达即 syncStatus（viewModels 每次现取）', () => {
    const { pet, internals, viewModels, setModels } = makePet(
      [meta('host')],
      [activityRace({ id: 'r1', host: 'host', stage: 'building', updatedAt: 100 })],
    );
    const bus = createDomainEventBus();
    pet.bindRaces(raceSourceOf(viewModels), bus);
    expect(internals.lastMood).toBe('running');

    setModels([
      activityRace({ id: 'r1', host: 'host', stage: 'judging', awaitingDecision: true, updatedAt: 200 }),
    ]);
    emitRaceUpdated(bus);
    expect(internals.lastMood).toBe('awaiting');
    expect(viewModels).toHaveBeenCalledTimes(2);
  });

  it('destroy 退订 race.updated；重复 bind 先退旧 listener', () => {
    const { pet, internals, viewModels } = makePet(
      [meta('host')],
      [activityRace({ id: 'r1', host: 'host', stage: 'building', updatedAt: 100 })],
    );
    const source = raceSourceOf(viewModels);
    const bus1 = createDomainEventBus();
    const bus2 = createDomainEventBus();
    const syncSpy = vi.spyOn(pet, 'syncStatus');

    pet.bindRaces(source, bus1);
    pet.bindRaces(source, bus2);
    syncSpy.mockClear();

    emitRaceUpdated(bus1);
    expect(syncSpy, '旧 listener 必须已退订').not.toHaveBeenCalled();
    emitRaceUpdated(bus2);
    expect(syncSpy).toHaveBeenCalledTimes(1);

    internals.destroy();
    syncSpy.mockClear();
    emitRaceUpdated(bus2);
    expect(syncSpy, 'destroy 后必须退订').not.toHaveBeenCalled();
  });

  it('lastMood 去重：同一心境重复 sync 不重复下发', () => {
    const { pet, internals, viewModels } = makePet(
      [meta('host')],
      [activityRace({ id: 'r1', host: 'host', stage: 'building', updatedAt: 100 })],
    );
    const bus = createDomainEventBus();
    pet.bindRaces(raceSourceOf(viewModels), bus);
    const pushSpy = vi.spyOn(pet as unknown as { pushMood(m: PetMood): void }, 'pushMood');
    internals.syncStatus();
    internals.syncStatus();
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('临时心境保护：tempMoodTimer 期间不被 syncStatus 打断，计时结束后恢复基准心境', () => {
    const { pet, internals, viewModels } = makePet(
      [meta('host')],
      [activityRace({ id: 'r1', host: 'host', stage: 'building', updatedAt: 100 })],
    );
    const bus = createDomainEventBus();
    pet.bindRaces(raceSourceOf(viewModels), bus);
    expect(internals.lastMood).toBe('running');

    internals.setTempMood('completed', 1000);
    internals.syncStatus();
    expect(internals.lastMood).toBe('completed');

    vi.advanceTimersByTime(1001);
    expect(internals.lastMood).toBe('running');
  });

  it('切引擎父子同时活跃（含 dispatching 父会话）时萌宠保留全部活跃任务', () => {
    const parent = meta('parent', { status: 'idle', title: 'API输入校验', completedAt: 100, updatedAt: 100 });
    const child = meta('child', {
      parentId: 'parent',
      chained: true,
      status: 'running',
      title: 'API输入校验',
      updatedAt: 200,
    });
    const customSessions = {
      list: () => [parent, child],
      onMetasChanged: () => () => undefined,
      onLiveActivity: () => () => undefined,
      isDispatching: (id: string) => id === 'parent',
      backgroundCountsFor: () => undefined,
      backgroundTasksSnapshot: () => null,
      getLiveSnippet: () => undefined,
    } as unknown as SessionManager;
    const pet = new PetWindow(() => undefined, settings, customSessions);
    const internals = pet as unknown as PetInternals;
    expect(internals.getActiveTasks().map((t) => t.id).sort()).toEqual(['child', 'parent']);
    internals.syncStatus();
    expect(internals.lastMood).toBe('running');
  });

  it('切引擎父会话挂有活跃/待决策赛马且子会话运行中时萌宠不得折叠父赛马', () => {
    const parent = meta('parent', { status: 'idle', title: 'API输入校验', completedAt: 100, updatedAt: 100 });
    const child = meta('child', {
      parentId: 'parent',
      chained: true,
      status: 'running',
      title: 'API输入校验',
      updatedAt: 200,
    });
    const archived = meta('archived', { archived: true, status: 'idle' });
    const isDispatching = vi.fn(() => false);
    const customSessions = {
      list: () => [parent, child, archived],
      onMetasChanged: () => () => undefined,
      onLiveActivity: () => () => undefined,
      isDispatching,
      backgroundCountsFor: () => undefined,
      backgroundTasksSnapshot: () => null,
      getLiveSnippet: () => undefined,
    } as unknown as SessionManager;
    const pet = new PetWindow(() => undefined, settings, customSessions);
    const bus = createDomainEventBus();
    const vm = activityRace({
      id: 'r1',
      host: 'parent',
      stage: 'judging',
      awaitingDecision: true,
      updatedAt: 300,
    });
    pet.bindRaces(raceSourceOf(vi.fn(() => [vm])), bus);
    const internals = pet as unknown as PetInternals;
    const tasks = internals.getActiveTasks();
    expect(tasks.map((t) => t.id).sort()).toEqual(['child', 'parent']);
    expect(tasks.find((t) => t.id === 'parent')?.kind).toBe('awaiting');
    expect(internals.lastMood).toBe('awaiting');
    // 已归档会话不得触发活性查询
    expect(isDispatching).not.toHaveBeenCalledWith('archived');
    internals.destroy();
  });

  it('切引擎父会话仅剩后台任务运行且子会话运行中时萌宠同时保留两者', () => {
    const parent = meta('parent', { status: 'idle', completedAt: 100, updatedAt: 100 });
    const child = meta('child', { parentId: 'parent', chained: true, status: 'running', updatedAt: 200 });
    const customSessions = {
      list: () => [parent, child],
      onMetasChanged: () => () => undefined,
      onLiveActivity: () => () => undefined,
      isDispatching: () => false,
      backgroundCountsFor: (id: string) => (id === 'parent' ? { alive: 1, pending: 0 } : undefined),
      backgroundTasksSnapshot: () => null,
      getLiveSnippet: () => undefined,
    } as unknown as SessionManager;
    const pet = new PetWindow(() => undefined, settings, customSessions);
    const internals = pet as unknown as PetInternals;
    expect(internals.getActiveTasks().map((t) => t.id).sort()).toEqual(['child', 'parent']);
  });
});
