/**
 * ArchiveDeleteFlowService — 宿主单飞执行器单测（契约 188 跨端收口）。
 *
 * 覆盖：单飞互斥、逐条实时对账防误删、协作式中止、单项失败不阻断、clearAll 由宿主解析
 * live 台账、投影（onChange）随进度/收尾推进。
 */

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { AppCodedError } from './appResult';
import { ArchiveDeleteFlowService } from './archiveDeleteFlow';

function meta(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '/tmp',
    status: 'idle',
    archived: true,
    ...patch,
  } as unknown as SessionMeta;
}

interface Harness {
  service: ArchiveDeleteFlowService;
  metas: Map<string, SessionMeta>;
  deleted: string[];
  statuses: Array<{ flow: unknown; lastOutcome: unknown }>;
  settle: (id: string) => void;
  pending: Map<string, () => void>;
}

function harness(opts: { gate?: boolean } = {}): Harness {
  const metas = new Map<string, SessionMeta>();
  const deleted: string[] = [];
  const statuses: Array<{ flow: unknown; lastOutcome: unknown }> = [];
  const pending = new Map<string, () => void>();
  let clock = 1_000;

  const service = new ArchiveDeleteFlowService({
    sessions: { list: () => [...metas.values()] },
    lifecycle: {
      delete: async (id: string) => {
        if (opts.gate) {
          await new Promise<void>((resolve) => pending.set(id, resolve));
        }
        deleted.push(id);
        metas.delete(id);
      },
    },
    now: () => (clock += 10),
    newFlowId: () => `flow-${deleted.length}-${statuses.length}`,
    progressEmitMinIntervalMs: 0,
  });
  service.onChange((status) => statuses.push({ flow: status.flow, lastOutcome: status.lastOutcome }));

  return {
    service,
    metas,
    deleted,
    statuses,
    pending,
    settle: (id: string) => pending.get(id)?.(),
  };
}

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

describe('ArchiveDeleteFlowService', () => {
  it('逐条删除并在收尾给出 deleted/total 结算，投影随进度推进', async () => {
    const h = harness();
    h.metas.set('a', meta('a'));
    h.metas.set('b', meta('b'));

    const started = h.service.start({ kind: 'manual', sessionIds: ['a', 'b'], origin: 'remote' });
    expect(started.phase).toBe('running');
    expect(started.total).toBe(2);

    await flush();
    expect(h.deleted).toEqual(['a', 'b']);
    expect(h.service.status().flow).toBeNull();
    const outcome = h.service.status().lastOutcome;
    expect(outcome).toMatchObject({ phase: 'done', total: 2, deleted: 2, failed: 0, skipped: 0, aborted: false });
    // 收尾帧必须把在途流程清空（手机端据此撤掉进度横幅）
    expect(h.statuses.at(-1)?.flow).toBeNull();
  });

  it('单飞：已有在途流程时第二个 start 直接 busy', async () => {
    const h = harness({ gate: true });
    h.metas.set('a', meta('a'));
    h.metas.set('b', meta('b'));

    h.service.start({ kind: 'manual', sessionIds: ['a', 'b'], origin: 'remote' });
    expect(() => h.service.start({ kind: 'cleanup', sessionIds: ['b'], origin: 'desktop' })).toThrowError(AppCodedError);
    try {
      h.service.start({ kind: 'cleanup', sessionIds: ['b'], origin: 'desktop' });
    } catch (err) {
      expect((err as AppCodedError).code).toBe('busy');
    }

    h.settle('a');
    await flush();
    h.settle('b');
    await flush();
    expect(h.deleted).toEqual(['a', 'b']);
  });

  it('实时对账：中途被还原 / 已不在归档态的目标跳过，绝不误删', async () => {
    const h = harness({ gate: true });
    h.metas.set('a', meta('a'));
    h.metas.set('b', meta('b'));

    h.service.start({ kind: 'manual', sessionIds: ['a', 'b'], origin: 'remote' });
    await flush();
    // 另一端把 b 还原（archived=false）——宿主必须跳过它
    h.metas.set('b', meta('b', { archived: false }));

    h.settle('a');
    await flush();
    h.settle('b');
    await flush();

    expect(h.deleted).toEqual(['a']);
    expect(h.metas.has('b')).toBe(true);
    expect(h.service.status().lastOutcome).toMatchObject({ deleted: 1, skipped: 1, failed: 0 });
  });

  it('中止：在途那一条自然收尾后于循环边界停止，剩余目标零删除', async () => {
    const h = harness({ gate: true });
    h.metas.set('a', meta('a'));
    h.metas.set('b', meta('b'));
    h.metas.set('c', meta('c'));

    h.service.start({ kind: 'clearAll', sessionIds: ['a', 'b', 'c'], origin: 'remote' });
    await flush();
    expect(h.service.stop()).toBe(true);
    expect(h.service.status().flow?.stopRequested).toBe(true);

    h.settle('a');
    await flush();

    expect(h.deleted).toEqual(['a']);
    expect(h.service.status().flow).toBeNull();
    expect(h.service.status().lastOutcome).toMatchObject({ aborted: true, deleted: 1, total: 3 });
    expect(h.metas.has('b')).toBe(true);
    expect(h.metas.has('c')).toBe(true);
  });

  it('单项失败不阻断其余，失败如实计入结���', async () => {
    const h = harness();
    h.metas.set('a', meta('a'));
    h.metas.set('b', meta('b'));
    const original = h.service.status();
    expect(original.flow).toBeNull();

    const service = new ArchiveDeleteFlowService({
      sessions: { list: () => [...h.metas.values()] },
      lifecycle: {
        delete: async (id: string) => {
          if (id === 'a') throw new Error('boom');
          h.deleted.push(id);
          h.metas.delete(id);
        },
      },
      progressEmitMinIntervalMs: 0,
    });
    service.start({ kind: 'manual', sessionIds: ['a', 'b'], origin: 'remote' });
    await flush();

    expect(h.deleted).toEqual(['b']);
    expect(service.status().lastOutcome).toMatchObject({ deleted: 1, failed: 1, aborted: false });
  });

  it('clearAll 缺省 sessionIds 时由宿主按 live 台账解析（排除未归档 / 分支 / 赛马）', async () => {
    const h = harness();
    h.metas.set('a', meta('a'));
    h.metas.set('b', meta('b'));
    h.metas.set('live', meta('live', { archived: false }));
    h.metas.set('side', meta('side', { sidechat: true }));
    h.metas.set('race', meta('race', { raceId: 'r1' } as Partial<SessionMeta>));

    h.service.start({ kind: 'clearAll', origin: 'remote' });
    await flush();

    expect(h.deleted.sort()).toEqual(['a', 'b']);
  });

  it('非法参数：非 clearAll 缺省目标 / 空目标 / 超上限一律 invalid-params', () => {
    const h = harness();
    h.metas.set('a', meta('a'));
    expect(() => h.service.start({ kind: 'manual', origin: 'remote' })).toThrowError(AppCodedError);
    expect(() => h.service.start({ kind: 'manual', sessionIds: [], origin: 'remote' })).toThrowError(AppCodedError);
    const tooMany = Array.from({ length: 5_001 }, (_, i) => `s${i}`);
    expect(() => h.service.start({ kind: 'manual', sessionIds: tooMany, origin: 'remote' })).toThrowError(AppCodedError);
    expect(h.service.isRunning()).toBe(false);
  });

  it('无在途流程时 stop 返回 false（幂等）', () => {
    const h = harness();
    expect(h.service.stop()).toBe(false);
  });
});
