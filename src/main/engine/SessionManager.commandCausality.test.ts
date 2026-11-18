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
import { readEventProducerEpoch } from './session/commandCausality';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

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
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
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

    const sm = new SessionManager(settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage);
    managers.push(sm);

    const meta = await sm.create({ engine: 'dsh', cwd: '', modelId: 'deepseek-chat' });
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

    const internals = sm as unknown as {
      sessions: Map<string, { adapterEpoch?: number }>;
      turnOrdering: { setDispatchOwner: (sid: string, owner: { messageId: string; epoch: number; commandId?: string }) => void };
      onEngineEvent: (sid: string, ev: EngineEvent, adapterEpoch?: number) => void;
    };

    // Epoch 0 绑定 cmd-old 到 turnId = 7
    const live = internals.sessions.get(meta.id)!;
    live.adapterEpoch = 0;
    sm.commandCausality.registerDispatch('cmd-old', meta.id, 'race');
    internals.turnOrdering.setDispatchOwner(meta.id, { messageId: 'm-old', epoch: 0, commandId: 'cmd-old' });
    internals.onEngineEvent(meta.id, { type: 'turn.started', turnId: 7 }, 0);
    // 紧接着切号/换代：session 当前 adapterEpoch 推进到 1，同时 epoch 1 上也有自己的 commandId
    live.adapterEpoch = 1;
    sm.commandCausality.registerDispatch('cmd-new', meta.id, 'race');
    internals.turnOrdering.setDispatchOwner(meta.id, { messageId: 'm-new', epoch: 1, commandId: 'cmd-new' });
    // 同一个局部 turnId (7) 被换代前与换代后分别使用：不传 epoch 会误读当前代次 cmd-new，
    // 传事件自身 producerEpoch = 0 必须精确命中 cmd-old。
    sm.commandCausality.bindTurnStarted(meta.id, 1, 1007, 'cmd-new');
    // 也在同 global turnId 场景下验证：
    sm.commandCausality.bindTurnStarted(meta.id, 1, 7, 'cmd-new');

    expect(seenAtStart).toEqual([{ turnId: 7, epoch: 0, boundCmd: 'cmd-old' }]);
    expect(sm.commandIdForTurn(meta.id, 7)).toBe('cmd-new');
    expect(sm.commandIdForTurn(meta.id, 7, 0)).toBe('cmd-old');
    expect(sm.commandIdForTurn(meta.id, 7, 1)).toBe('cmd-new');

    // 即使 epoch 0 的 turn 7 已结算进入历史表，按 producerEpoch = 0 查依然精确归属 cmd-old
    sm.commandCausality.settleByTurn(meta.id, 0, 7, { ok: true, reason: 'completed' });
    expect(sm.commandIdForTurn(meta.id, 7, 0)).toBe('cmd-old');
    expect(sm.commandIdForTurn(meta.id, 7, 1)).toBe('cmd-new');
    unsub();
  });
});
