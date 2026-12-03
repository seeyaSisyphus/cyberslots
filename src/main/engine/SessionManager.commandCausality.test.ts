import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { SettingsStore } from '../config/settings';
import { DirectUsageRecorder } from '../usage/directUsage';
import { DshCatalogService } from './dsh/DshCatalog';
import { DshServerHost } from './dsh/DshServerHost';
import { KapServerHost } from './kimi/KapServerHost';
import { OpencodeEventHub } from './opencode/OpencodeEventHub';
import { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { SessionManager } from './SessionManager';
import type { FacetedEngineAdapter } from './EngineAdapter';
import { readEventProducerEpoch } from './session/commandCausality';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../notify', () => ({ notifyWithSession: vi.fn() }));

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-causality-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
    await sm.disposeAll().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('SessionManager.commandIdForTurn epoch 归属与本地订阅时序', () => {
  it('换代窗口下传事件自身 producerEpoch 时，旧代迟到完成帧仍精确归属旧 commandId', async () => {
    const settings = new SettingsStore(state.dir);
    const opencodeHost = new OpencodeServerHost();
    const opencodeHub = new OpencodeEventHub(opencodeHost);
    const kapHost = new KapServerHost({ adoptExternal: false });
    const dshHost = new DshServerHost({}, undefined);
    const dshCatalog = new DshCatalogService(dshHost);
    const directUsage = new DirectUsageRecorder(join(state.dir, 'usage-direct-ledger.json'));

    const builtEpochs: number[] = [];
    const sm = new SessionManager(settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage, {
      adapterFactory: (_engine, _sid, ctx): FacetedEngineAdapter => {
        builtEpochs.push(ctx.adapterEpoch);
        return {
          start: async () => ({ engineSessionId: `eng-${ctx.adapterEpoch}` }),
          prompt: async () => {
            ctx.sink({ type: 'turn.started', turnId: 7 });
            ctx.sink({ type: 'turn.ended', turnId: 7, stopReason: 'end_turn' });
            ctx.sink({ type: 'session.status', status: 'idle' });
          },
          cancel: async () => undefined,
          setModel: async () => undefined,
          setMode: async () => undefined,
          setPlanMode: async () => undefined,
          answerPermission: () => undefined,
          dispose: async () => undefined,
        };
      },
    });
    managers.push(sm);

    const meta = await sm.create({ engine: 'pi', cwd: '', modelId: 'gpt-5' });
    const seenAtStart: Array<{ turnId: number; epoch: number | undefined; boundCmd: string | undefined }> = [];

    const unsub = sm.subscribe(meta.id, (ev: EngineEvent) => {
      if (ev.type === 'turn.started') {
        const epoch = readEventProducerEpoch(ev);
        seenAtStart.push({
          turnId: ev.turnId,
          epoch,
          boundCmd: sm.commandIdForTurn(meta.id, ev.turnId, epoch),
        });
      }
    });

    // Epoch 0 绑定 cmd-old 到 turnId = 7
    await sm.prompt(meta.id, 'first', undefined, undefined, undefined, 'auto', undefined, undefined, undefined, 'cmd-old');
    expect(builtEpochs).toEqual([0]);
    expect(seenAtStart).toEqual([{ turnId: 7, epoch: 0, boundCmd: 'cmd-old' }]);

    // 停机升级换代：adapterEpoch 推进至 1，随后新代重用相同的局部 turnId = 7 绑定 cmd-new
    await sm.stopEngineForCliUpdate('pi');
    await sm.prompt(meta.id, 'second', undefined, undefined, undefined, 'auto', undefined, undefined, undefined, 'cmd-new');
    expect(builtEpochs).toEqual([0, 1]);

    // 明确测试同局部 turnId (7) 跨代碰撞场景：在 epoch 1 在途绑定 cmd-new 后，
    // 不传 epoch 读取当前代次 (cmd-new)，传事件自身 producerEpoch = 0 仍精确命中旧 cmd-old。
    sm.commandCausality.bindTurnStarted(meta.id, 1, 7, 'cmd-new');

    expect(sm.commandIdForTurn(meta.id, 7)).toBe('cmd-new');
    expect(sm.commandIdForTurn(meta.id, 7, 0)).toBe('cmd-old');
    expect(sm.commandIdForTurn(meta.id, 7, 1)).toBe('cmd-new');

    sm.commandCausality.settleByTurn(meta.id, 0, 7, { ok: true, reason: 'completed' });
    expect(sm.commandIdForTurn(meta.id, 7, 0)).toBe('cmd-old');
    expect(sm.commandIdForTurn(meta.id, 7, 1)).toBe('cmd-new');
    unsub();
  }, 60_000);
});
