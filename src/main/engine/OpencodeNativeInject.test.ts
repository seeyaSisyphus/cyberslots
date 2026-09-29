/**
 * 协议级原生交接的**真 codec** 接线回归（SessionManager 侧）。
 *
 * 与 `SessionManager.nativeInject.test.ts` 的分工：那个文件用 `vi.mock('./codec')` 注入
 * **假**协议级 codec，锁住流程骨架（不依赖任何真实现）；本文件**不动注册表**，跑的是
 * 真注册表 + 真 `opencodeNativeCodec`，只在**传输层**换成假协议服务端 ——
 * 覆盖「真 codec 与骨架拼起来能不能跑」这一层（事件编码 → replay → 回读校验 →
 * 回执/公告/回落）。
 *
 * 安全：不 spawn opencode、不碰 `~/.local/share/opencode`（传输层全是内存假实现），
 * 真机端到端另见 `.dev/probe-opencode-codec.mjs`。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', window: 0 }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => state.window }));

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { worktreeService } from '../worktree/WorktreeService';
import type { OpencodeInjectTransport, OpencodeModelRef, OpencodeReplayEvent } from './codec/opencodeCodec';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
let forkSpy: { mockRestore: () => void } | undefined;
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-oc-inject-'));
  dirs.push(state.dir);
  state.window = 10_000_000;
  forkSpy = vi.spyOn(worktreeService, 'forkFrom').mockImplementation(async () => {
    throw new Error('worktreeService.forkFrom 不该被调用（本套件用例都不带 worktree）');
  });
});
afterEach(() => {
  forkSpy?.mockRestore();
  forkSpy = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(engineDefaults: Record<string, { modelId?: string; effort?: string }> = {}): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults,
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
  };
  return new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: 'D:/repo',
    chatMode: 'work',
    modelId: 'base-model',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

const liveSessions = (sm: SessionManager): Map<string, Live> => (sm as unknown as { sessions: Map<string, Live> }).sessions;

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  liveSessions(sm).set(meta.id, live);
  return live;
}

function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore;
  for (const m of messages) store.append(id, m);
}

const systemTexts = (sm: SessionManager, id: string): string[] =>
  (sm as unknown as { messageStore: { get: (s: string) => UnifiedMessage[] } }).messageStore
    .get(id)
    .filter((m) => m.kind === 'system')
    .map((m) => (m as Extract<UnifiedMessage, { kind: 'system' }>).text);

/** 系统消息的**明细字段**（`detail`）。2026-09-28 契约迁移：分割线统计明细从
 *  `text` 迁到 `detail`（双端 ⓘ 弹层），断言明细必须读这里。 */
const systemDetails = (sm: SessionManager, id: string): string[] =>
  (sm as unknown as { messageStore: { get: (s: string) => UnifiedMessage[] } }).messageStore
    .get(id)
    .filter((m) => m.kind === 'system')
    .map((m) => (m as Extract<UnifiedMessage, { kind: 'system' }>).detail ?? '');

const userMsg = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
const textMsg = (n: number, text = `回答 ${n} 的内容`): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text, streaming: false, createdAt: n });

/** n 轮历史；第 1 轮带一次工具调用（验证工具回合也进了事件流）。 */
function history(n: number): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(userMsg(i));
    if (i === 1) {
      out.push({
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        toolCallId: 'toolu_x',
        title: 'D:/repo/a.ts',
        toolKind: 'read',
        status: 'completed',
        locations: ['D:/repo/a.ts'],
        content: { text: '文件内容' },
        createdAt: 1,
      });
    }
    out.push(textMsg(i));
  }
  return out;
}

const MODEL: OpencodeModelRef = { providerID: 'opencode', modelID: 'nemotron-3.5-lightning-free' };

/**
 * 假协议服务端（与真 server 同契约，逐条见 opencodeCodec.test.ts 的 fakeServer）：
 * seq 必须紧邻、replay 写读模型、回读按 id 物化。`failReplay` = 直接 500（真失败）。
 */
function fakeServer(opts: { failReplay?: boolean; knownSeq?: number } = {}) {
  // knownSeq = 服务端已知的**末号**（下一条期望 knownSeq+1）：用来模拟「引擎会话里
  // 已经有事件」（适配器建的会话并非白纸）。
  let stored = opts.knownSeq ?? 0;
  const batches: OpencodeReplayEvent[][] = [];
  const rows = new Map<string, { info: Record<string, any>; parts: Record<string, any>[] }>();
  const transport: OpencodeInjectTransport = {
    async sessionModel() {
      return MODEL;
    },
    async nextSeq() {
      return stored + 1;
    },
    async replay(_sid, _dir, events) {
      batches.push(events);
      if (opts.failReplay) return { ok: false, status: 500, error: 'Internal Server Error' };
      const first = events[0]!.seq;
      if (first !== stored + 1) {
        return { ok: false, status: 500, error: `Sequence mismatch for aggregate: expected ${stored + 1}, got ${first}` };
      }
      stored = events[events.length - 1]!.seq;
      for (const e of events) {
        if (e.type === 'message.updated.1') {
          const info = e.data.info as Record<string, any>;
          rows.set(info.id, { info, parts: [] });
        } else {
          const part = e.data.part as Record<string, any>;
          rows.get(part.messageID)?.parts.push(part);
        }
      }
      return { ok: true, status: 200 };
    },
    async readMessages() {
      return [...rows.values()].map((r) => ({ info: r.info, parts: r.parts }));
    },
  };
  return {
    transport,
    get batches() {
      return batches;
    },
    get messages() {
      return [...rows.values()];
    },
  };
}

/** mock buildAdapter：只实现 start/dispose + 注入通道（不真的起 opencode）。 */
function stubBuildAdapter(sm: SessionManager, nextId: string, transport?: unknown): void {
  const spy = vi.fn(async () => ({
    start: vi.fn(async () => ({ engineSessionId: nextId })),
    dispose: vi.fn(async () => undefined),
    ...(transport === undefined ? {} : { nativeInjectTransport: () => transport }),
  }));
  (sm as unknown as { buildAdapter: unknown }).buildAdapter = spy;
}

/** 真实存在的临时工作区（startRuntime 前置会校验 cwd 存在）。 */
function WS(): string {
  const p = join(state.dir, `ws-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(p, { recursive: true });
  return p;
}

/** 造一个已 fork 到 opencode（协议级）的分支。 */
async function forkToOpencode(sm: SessionManager, n = 2): Promise<SessionMeta> {
  injectSession(sm, metaOf('s1', 'claude', { cwd: WS() }));
  seedMessages(sm, 's1', history(n));
  return sm.forkToEngine('s1', 'opencode');
}

async function startRuntime(sm: SessionManager, live: Live): Promise<void> {
  await (sm as unknown as { startRuntime: (s: Live) => Promise<void> }).startRuntime(live);
}

describe('协议级交接（真 opencode codec + 假传输层）', () => {
  it('★ fork：不预置 engineSessionId、不写种子，写**区间正确**的预置回执 + 持久化待注入标记', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const created = await forkToOpencode(sm);
    expect(created.engineSessionId).toBeUndefined();
    expect(created.contextSeed).toBeUndefined();
    expect(created.nativeHandoverPending).toBe('opencode');
    // 预置回执（cron 台账在 fork 返回后立刻取它）：native:true ⇒ 不写 estTokens，
    // 台账不会再出现「全量交接 2 轮 ≈0 tokens」（0 是 estimateSeedTokens(0) 的产物）。
    expect(sm.handoverReceipt(created.id)).toEqual({
      mode: 'full',
      turns: 2,
      droppedTurns: 0,
      truncated: false,
      seedChars: 0,
      native: true,
    });
    expect(systemTexts(sm, created.id).find((t) => t.startsWith('⇄ '))!).toContain('原生注入');
    expect(systemDetails(sm, created.id).find((d) => d.includes('原生待注入'))!).toContain(
      '待目标引擎会话建立后执行原生注入接续',
    );
  });

  it('★ 会话建好后注入：真 codec 把本分支历史经 replay 写进引擎会话，清标记 + 写回执 + 真账公告', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const created = await forkToOpencode(sm, 2);
    const live = liveSessions(sm).get(created.id)!;
    const srv = fakeServer();
    stubBuildAdapter(sm, 'ses_real_engine_id', srv.transport);

    await startRuntime(sm, live);

    expect(live.meta.engineSessionId).toBe('ses_real_engine_id');
    expect(live.meta.nativeHandoverPending).toBeUndefined();
    // 注入的是**本分支自己的历史**：2 轮 user + 2 轮 assistant + 1 次工具
    expect(srv.batches).toHaveLength(1);
    const events = srv.batches[0]!;
    const infos = events.filter((e) => e.type === 'message.updated.1').map((e) => e.data.info as Record<string, any>);
    expect(infos.filter((i) => i.role === 'user')).toHaveLength(2);
    expect(infos.filter((i) => i.role === 'assistant')).toHaveLength(3); // 1 工具 + 2 正文
    // seq 从 1 紧邻递增、aggregateID = 引擎会话 id
    events.forEach((e, i) => {
      expect(e.seq).toBe(1 + i);
      expect(e.aggregateID).toBe('ses_real_engine_id');
    });
    expect(events.some((e) => (e.data.part as Record<string, any>)?.type === 'tool')).toBe(true);
    // 事件真的物化进了「引擎读模型」（假服务端的读模型里能看到注入的正文）
    expect(JSON.stringify(srv.messages)).toContain('提问 2');

    // 回执（cron 台账据此如实披露；native:true ⇒ seedChars 不可当 token 用）
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, native: true, seedChars: 0 });
    expect(sm.handoverReceipt(created.id)!.nativeStats).toMatchObject({ toolCalls: 1, images: 0 });
    // 真账公告（opencode 的 `capability.images` 2026-09-23 起为 **true**（file part 已探针
    // 实证）→ 公告与 claude/codex 同款，多报「K 张图片」子句；这里本批 0 张）
    expect(systemTexts(sm, created.id).some((t) => t.includes('✓ 原生注入完成：2 轮（1 次工具调用、0 张图片）'))).toBe(true);
    expect(live.meta.contextSeed).toBeUndefined(); // 成功 = 不回落
  });

  it('★ 注入失败（replay 500）→ 清标记 + 回落文本种子 + compatAudit + 公告（不静默）', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToOpencode(sm, 3);
      const live = liveSessions(sm).get(created.id)!;
      stubBuildAdapter(sm, 'ses_fail', fakeServer({ failReplay: true }).transport);

      await startRuntime(sm, live);

      expect(live.meta.nativeHandoverPending).toBeUndefined(); // 失败也不留标记（不重试）
      expect(live.meta.contextSeed).toContain('【助手】回答 3 的内容'); // 有损种子兜底
      expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', expect.stringContaining('native injection failed'));
      // 文案同 SessionManager.nativeInject.test.ts：只能报「未能核实」（客户端无法区分
      // 「真失败」与「已写入但读模型滞后」），并如实提示可能的重复上下文。
      expect(systemTexts(sm, created.id).some((t) => t.includes('⚠ 原生注入未能核实'))).toBe(true);
      // 没走成原生档：预置回执一并撤掉（留着 native:true 会说「走了原生档」，
      // 与事实「回落文本种子」相反）
      expect(sm.handoverReceipt(created.id)).toBeUndefined();
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ adapter 没有注入通道 → 按失败处理（回落种子 + rejected-method 记账）', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToOpencode(sm);
      const live = liveSessions(sm).get(created.id)!;
      stubBuildAdapter(sm, 'ses_no_transport'); // 不提供 transport

      await startRuntime(sm, live);

      expect(live.meta.nativeHandoverPending).toBeUndefined();
      expect(live.meta.contextSeed).toContain('提问 1');
      expect(auditSpy).toHaveBeenCalledWith('opencode', 'rejected-method', expect.stringContaining('no native inject transport'));
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ 注入进**非空**引擎会话：起点取引擎给的下一号，不撞已有事件', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const created = await forkToOpencode(sm, 1);
    const live = liveSessions(sm).get(created.id)!;
    // 该会话已有事件（seq 1..5 已占用）→ 注入必须从 6 起，否则会撞 "Sequence mismatch"
    const occupied = 5;
    const srv = fakeServer({ knownSeq: occupied });
    stubBuildAdapter(sm, 'ses_nonempty', srv.transport);

    await startRuntime(sm, live);

    expect(srv.batches.at(-1)![0]!.seq).toBe(occupied + 1);
    expect(live.meta.nativeHandoverPending).toBeUndefined();
  });
});
