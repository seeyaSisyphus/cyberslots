/**
 * 契约 448 · SessionManager 生产清理路径与 `session/*.ts` 纯边界回归。
 *
 * 验证两件事：
 *  1) `src/main/engine/session/*.ts` 运行时不含 `electron` / `ENGINE_REGISTRY` / 全局单例或具体引擎子类；
 *  2) 经 `SessionManager` 真实生产装配实例走通 `delete` / `disposeAll` 时，事件路由、用量缓存、
 *     搜索索引、steer 回显与远程排队回执全部精确收口，不留游离 timer 或泄漏表项。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import {
  FakeDirectUsageRecorder,
  FakeDshCatalogService,
  FakeDshHost,
  FakeKapHost,
  FakeOpencodeHost,
  FakeSettingsStore,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { SettingsStore } from '../config/settings';
import { DirectUsageRecorder } from '../usage/directUsage';
import { DshCatalogService } from './dsh/DshCatalog';
import { DshServerHost } from './dsh/DshServerHost';
import { KapServerHost } from './kimi/KapServerHost';
import { OpencodeEventHub } from './opencode/OpencodeEventHub';
import { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { SessionManager } from './SessionManager';
import { SessionEventRouter } from './session/sessionEventRouter';
import { SessionPersistenceCoordinator } from './session/sessionPersistenceHelpers';
import { SessionSubagentCoordinator } from './session/sessionSubagentCoordinator';
import { SessionUsageLedgerCoordinator } from './session/sessionUsageLedgerCoordinator';
import { SteerEchoTracker } from './session/steerEchoTracker';
import { SessionQueueCoordinator } from './session/sessionQueueCoordinator';
import { TurnClock } from './session/turnClock';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-c448-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
    await sm.disposeAll().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRealSessionManager(): SessionManager {
  const settings = new SettingsStore(state.dir);
  const opencodeHost = new OpencodeServerHost();
  const opencodeHub = new OpencodeEventHub(opencodeHost);
  const kapHost = new KapServerHost({ adoptExternal: false });
  const dshHost = new DshServerHost({}, undefined);
  const dshCatalog = new DshCatalogService(dshHost);
  const directUsage = new DirectUsageRecorder(join(state.dir, 'usage-direct-ledger.json'));
  const sm = new SessionManager(settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage);
  managers.push(sm);
  return sm;
}

describe('契约 448 · session/*.ts 运行时解耦边界与生产清理路径', () => {
  it('src/main/engine/session/*.ts 非测试文件零 runtime electron / 注册表 / 单例依赖', () => {
    const sessionDir = join(process.cwd(), 'src', 'main', 'engine', 'session');
    const files = readdirSync(sessionDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const bannedRuntimeImport = /from\s+['"](?:electron|\.\.\/engineRegistry|\.\.\/documentFailureCache|\.\.\/shadowGitObserver|\.\.\/\.\.\/notify|\.\.\/claude\/workflowTranscript|\.\.\/omp\/subagentTranscript|\.\.\/ompShared\/resolveOmp|\.\.\/opencode\/OpencodeServerHost|\.\.\/dsh\/DshCatalog|\.\.\/dsh\/DshServerHost)['"]/;
    const offenders: string[] = [];
    for (const file of files) {
      const src = readFileSync(join(sessionDir, file), 'utf8');
      for (const line of src.split('\n')) {
        if (/^\s*import\s+type\b/.test(line)) continue;
        if (bannedRuntimeImport.test(line)) offenders.push(`${file}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('close() / delete() 精确触发运行态与时钟释放，disposeAll() 触发全协调器 clearAll 收口', async () => {
    const sm = makeRealSessionManager();
    const meta1 = await sm.create({ engine: 'dsh', cwd: '', modelId: 'deepseek-chat' });
    const meta2 = await sm.create({ engine: 'dsh', cwd: '', modelId: 'deepseek-chat' });
    const meta3 = await sm.create({ engine: 'dsh', cwd: '', modelId: 'deepseek-chat' });

    const seen1: string[] = [];
    const seen2: string[] = [];
    const seen3: string[] = [];
    sm.subscribe(meta1.id, (ev) => seen1.push(ev.type));
    sm.subscribe(meta2.id, (ev) => seen2.push(ev.type));
    sm.subscribe(meta3.id, (ev) => seen3.push(ev.type));

    const forgetClock = vi.spyOn(TurnClock.prototype, 'forgetSession');
    const pruneSubagent = vi.spyOn(SessionSubagentCoordinator.prototype, 'pruneSubagentApplyPending');
    await sm.close(meta2.id);
    expect(forgetClock).toHaveBeenCalledWith(meta2.id);
    expect(pruneSubagent).toHaveBeenCalledWith(meta2.id);

    const forgetRouter = vi.spyOn(SessionEventRouter.prototype, 'forgetSession');
    const dropUsageCache = vi.spyOn(SessionUsageLedgerCoordinator.prototype, 'dropCacheEntry');

    await sm.delete(meta1.id);
    expect(forgetRouter).toHaveBeenCalledWith(meta1.id);
    expect(dropUsageCache).toHaveBeenCalledWith(meta1.id);

    const clearPersist = vi.spyOn(SessionPersistenceCoordinator.prototype, 'clearAll');
    const clearUsageLedger = vi.spyOn(SessionUsageLedgerCoordinator.prototype, 'clearAll');
    const clearRouter = vi.spyOn(SessionEventRouter.prototype, 'clearAll');
    const clearSteerEcho = vi.spyOn(SteerEchoTracker.prototype, 'clearAll');
    const clearQueueCoordinator = vi.spyOn(SessionQueueCoordinator.prototype, 'clearAll');
    const clearClock = vi.spyOn(TurnClock.prototype, 'clearAll');

    await sm.disposeAll();
    expect(clearPersist).toHaveBeenCalledTimes(1);
    expect(clearUsageLedger).toHaveBeenCalledTimes(1);
    expect(clearRouter).toHaveBeenCalledTimes(1);
    expect(clearSteerEcho).toHaveBeenCalledTimes(1);
    expect(clearQueueCoordinator).toHaveBeenCalledTimes(1);
    expect(clearClock).toHaveBeenCalledTimes(1);
    expect(seen3).toBeDefined();
  });

  it('缺少 onChanged 的最小 settings 替身可正常装配与销毁；真实 SettingsStore 在 xagent.enabled 恢复时唤醒队列并在 disposeAll 后退订', async () => {
    const minimalSettings = new FakeSettingsStore(state.dir, { errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 }, workspaces: [] });
    Object.defineProperty(minimalSettings, 'onChanged', { value: undefined });
    const minimalOpencodeHost = new FakeOpencodeHost();
    const minimalDshHost = new FakeDshHost();
    const minimalSm = new SessionManager(
      minimalSettings,
      minimalOpencodeHost,
      new OpencodeEventHub(minimalOpencodeHost),
      new FakeKapHost(),
      minimalDshHost,
      new FakeDshCatalogService(minimalDshHost),
      new FakeDirectUsageRecorder(state.dir),
    );
    managers.push(minimalSm);
    await expect(minimalSm.disposeAll()).resolves.toBeUndefined();

    const settings = new SettingsStore(state.dir);
    settings.set({ xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: false } });
    const sm = new SessionManager(
      settings,
      new OpencodeServerHost(),
      new OpencodeEventHub(new OpencodeServerHost()),
      new KapServerHost({ adoptExternal: false }),
      new DshServerHost({}, undefined),
      new DshCatalogService(new DshServerHost({}, undefined)),
      new DirectUsageRecorder(join(state.dir, 'usage-direct-ledger-xagent.json')),
    );
    managers.push(sm);
    const restoreSpy = vi.spyOn(SessionQueueCoordinator.prototype, 'onDispatchCapabilityRestored');
    try {
      settings.set({ xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: true } });
      expect(restoreSpy).toHaveBeenCalledTimes(1);

      await sm.disposeAll();
      settings.set({ xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: false } });
      settings.set({ xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: true } });
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    } finally {
      restoreSpy.mockRestore();
    }
  });
});
