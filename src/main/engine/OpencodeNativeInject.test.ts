/**
 * 协议级原生交接的**真 codec** 接线回归（SessionManager 侧，**v2**）。
 *
 * 与 `SessionManager.nativeInject.test.ts` 的分工：那个文件用 `vi.mock('./codec')` 注入
 * **假**协议级 codec，锁住流程骨架（不依赖任何真实现）；本文件**不动注册表**，跑的是
 * 真注册表 + 真 `opencodeNativeCodec`，只在**传输层**换成假协议服务端 ——
 * 覆盖「真 codec 与骨架拼起来能不能跑」这一层（编码 → 删占位 → 导入 → 回读校验 →
 * 回执/公告/回落）。
 *
 * v1→v2 的差异（本册随之重写）：v1 走 `/sync/replay` 事件流 + seq 紧邻；v2 走
 * `POST /api/experimental/session/import` 交一份 `{info,messages}`。故 v1 的
 * 「seq 从 1 紧邻递增」「非空会话取下一号」两条断言在 v2 **没有对应物**（v2 是
 * 整体建会话，不存在 seq 概念），换成 v2 的两条真语义：**先删占位再导入** 与
 * **回读 id 校验**。
 *
 * 安全：不 spawn opencode、不碰 `~/.local/share/opencode`（传输层全是内存假实现），
 * 真机端到端另见 `.dev/ocv2-probe/probe-import.mjs`。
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
import type { OpencodeImportPayload, OpencodeV2InjectTransport } from './codec/opencodeCodec';
import { estimateSeedTokens } from './historySeed';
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
const textMsg = (n: number, text = `回答 ${n} 的内容`): UnifiedMessage => ({
  kind: 'text',
  id: `a${n}`,
  turnId: n,
  text,
  streaming: false,
  createdAt: n,
});

/** n 轮历史；第 1 轮带一次工具调用（验证工具回合也进了 payload）。
 *  每轮以 `turn_end` 收尾 —— 真实历史都是这个形状，且它映射为 v2 的 `idle` 边界。 */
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
    out.push({ kind: 'turn_end', id: `e${i}`, turnId: i, stopReason: 'end_turn', createdAt: i });
  }
  return out;
}

/**
 * 假协议服务端（与真 server 同契约）：
 *   · `import` 到**已存在**的 id → 409（真机实证）；
 *   · 导入成功 → 把消息 id 记进读模型（回读据此核对）；
 *   · `delete` → 清掉该 id；
 *   · `failImport` → 直接 500（真失败）。
 */
function fakeServer(opts: { failImport?: boolean; failDelete?: boolean; failReadback?: boolean } = {}) {
  const imported: OpencodeImportPayload[] = [];
  const calls: string[] = [];
  /** 已存在的会话 id（适配器 start() 建的占位）。 */
  const live = new Set<string>();
  /** 各会话已物化的消息 id。 */
  const stored = new Map<string, string[]>();
  const transport: OpencodeV2InjectTransport = {
    async importSession(payload) {
      calls.push('import');
      const sid = String(payload.info.id);
      if (opts.failImport) return { ok: false, status: 500, error: 'Internal Server Error' };
      if (live.has(sid)) return { ok: false, status: 409, error: `Session already exists: ${sid}` };
      live.add(sid);
      stored.set(sid, payload.messages.map((m) => String(m.id)));
      imported.push(payload);
      return { ok: true, status: 200 };
    },
    async deleteSession(sid) {
      calls.push('delete');
      if (opts.failDelete) return { ok: false, status: 500, error: 'nope' };
      live.delete(sid);
      stored.delete(sid);
      return { ok: true, status: 204 };
    },
    async readMessageIds(sid) {
      calls.push('read');
      // 回读失败（200 但读模型滞后/不全）→ imported-unverified 阶段。
      if (opts.failReadback) return [];
      return stored.get(sid) ?? [];
    },
  };
  return {
    transport,
    calls,
    /** 让假服务端先「已存在」某个 id（模拟适配器 start() 建的占位会话）。 */
    markLive: (sid: string) => live.add(sid),
    get imported() {
      return imported;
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

describe('协议级交接（真 opencode v2 codec + 假传输层）', () => {
  it('★ fork：不预置 engineSessionId、不写种子，写**区间正确**的预置回执 + 持久化待注入标记', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const created = await forkToOpencode(sm);
    expect(created.engineSessionId).toBeUndefined();
    expect(created.contextSeed).toBeUndefined();
    expect(created.nativeHandoverPending).toBe('opencode');
    // 预置回执（cron 台账在 fork 返回后立刻取它）：native:true ⇒ 不写 estTokens。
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

  it('★ 会话建好后注入：真 codec 经 v2 import 写进引擎会话（**先删占位**），清标记 + 写回执 + 真账回填分割线', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const created = await forkToOpencode(sm, 2);
    const live = liveSessions(sm).get(created.id)!;
    const srv = fakeServer();
    // 适配器 start() 已用**同一个 id** 建了占位会话 —— 注入必须先删掉它（否则 409）。
    srv.markLive('ses_real_engine_id');
    stubBuildAdapter(sm, 'ses_real_engine_id', srv.transport);

    await startRuntime(sm, live);

    expect(live.meta.engineSessionId).toBe('ses_real_engine_id');
    expect(live.meta.nativeHandoverPending).toBeUndefined();
    // ★ v2 顺序：先 delete 占位，再 import。
    expect(srv.calls[0]).toBe('delete');
    expect(srv.calls[1]).toBe('import');
    // 注入的是**本分支自己的历史**：2 轮 user + 2 轮 assistant + 1 次工具 + 2 个回合边界
    expect(srv.imported).toHaveLength(1);
    const payload = srv.imported[0]!;
    expect(String(payload.info.id)).toBe('ses_real_engine_id');
    const users = payload.messages.filter((m) => m.type === 'user');
    const assistants = payload.messages.filter((m) => m.type === 'assistant');
    expect(users).toHaveLength(2);
    // 助手消息：1 条工具回合 + 2 条正文回合 = 3
    expect(assistants).toHaveLength(3);
    // ★ 每轮的 turn_end 映射为 v2 的 `idle` 回合边界（引擎据此划分 turn）。
    expect(payload.messages.filter((m) => m.type === 'idle')).toHaveLength(2);
    // 工具内容块在场（v2 的 tool 块带 state.content）
    expect(JSON.stringify(assistants)).toContain('"type":"tool"');
    expect(JSON.stringify(assistants)).toContain('文件内容');

    // 回执（cron 台账据此如实披露；native:true ⇒ seedChars 不可当 token 用）
    expect(sm.handoverReceipt(created.id)).toMatchObject({ mode: 'full', turns: 2, native: true, seedChars: 0 });
    expect(sm.handoverReceipt(created.id)!.nativeStats).toMatchObject({ toolCalls: 1, images: 0 });
    // 真账回填到切换分割线的 detail（契约 310：明细只进 ⓘ 弹层）——opencode 的
    // `capability.images` 为 true → 明细多报「K 张图片」子句；正文流不再追加小作文。
    expect(systemTexts(sm, created.id).some((t) => t.includes('原生注入完成'))).toBe(false);
    expect(systemDetails(sm, created.id).find((d) => d.includes('原生注入'))!).toContain(
      '已完成原生注入：成功交接 2 轮（1 次工具调用、0 张图片）',
    );
    expect(live.meta.contextSeed).toBeUndefined(); // 成功 = 不回落
  });

  it('★ 注入失败（import 500）→ 清标记 + 回落文本种子 + compatAudit + 公告（不静默）', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToOpencode(sm, 3);
      const live = liveSessions(sm).get(created.id)!;
      stubBuildAdapter(sm, 'ses_fail', fakeServer({ failImport: true }).transport);

      await startRuntime(sm, live);

      expect(live.meta.nativeHandoverPending).toBeUndefined(); // 失败也不留标记（不重试）
      expect(live.meta.contextSeed).toContain('【助手】回答 3 的内容'); // 有损种子兜底
      // session-destroyed：占位已删、import 失败 → 引擎会话不存在，必须清 id 并关闭；
      // 否则下一次 prompt POST 到已删会话（404 被吞、回合挂到看门狗）。
      expect(live.meta.engineSessionId).toBeUndefined();
      expect(live.meta.status).toBe('closed');
      // 回落的是文本种子 → 行条按实际种子量，而不是原生转录估算。
      expect(live.meta.branchSeedTokens).toBe(estimateSeedTokens(live.meta.contextSeed!.length));
      expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', expect.stringContaining('native injection failed'));
      // 文案同 SessionManager.nativeInject.test.ts：只能报「未能核实」（客户端无法区分
      // 「真失败」与「已写入但读模型滞后」），并如实提示可能的重复上下文。
      expect(systemTexts(sm, created.id).some((t) => t.includes('⚠ 原生注入未能核实'))).toBe(true);
      // 没走成原生档：预置回执一并撤掉。
      expect(sm.handoverReceipt(created.id)).toBeUndefined();
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ 回读失败（200 但未物化）→ imported-unverified：不乐观下调 branchSeedTokens、不关闭会话', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToOpencode(sm, 3);
      const live = liveSessions(sm).get(created.id)!;
      const nativeSeed = live.meta.branchSeedTokens!;
      stubBuildAdapter(sm, 'ses_readback', fakeServer({ failReadback: true }).transport);

      await startRuntime(sm, live);

      expect(live.meta.nativeHandoverPending).toBeUndefined();
      expect(live.meta.contextSeed).toContain('【助手】回答 3 的内容');
      // import 已成功、回读不通过：目标引擎**可能已收到**原生历史 → 上界 = 原生估算 + 种子量，
      // 绝不能乐观下调成种子量（那会把「可能超窗」伪装成「不超窗」）。
      expect(live.meta.branchSeedTokens).toBe(nativeSeed + estimateSeedTokens(live.meta.contextSeed!.length));
      // 会话仍在（import 已生效）—— 不清 id、不关闭，只回落种子。
      expect(live.meta.engineSessionId).toBeTruthy();
      expect(live.meta.status).not.toBe('closed');
      expect(systemTexts(sm, created.id).some((t) => t.includes('⚠ 原生注入未能核实'))).toBe(true);
      expect(sm.handoverReceipt(created.id)).toBeUndefined();
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('★ 清占位失败 → 不硬导，按失败回落（不带着脏 id 撞 409）', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToOpencode(sm, 2);
      const live = liveSessions(sm).get(created.id)!;
      const srv = fakeServer({ failDelete: true });
      stubBuildAdapter(sm, 'ses_del_fail', srv.transport);

      await startRuntime(sm, live);

      expect(srv.calls).not.toContain('import'); // 没硬导
      expect(live.meta.contextSeed).toContain('提问 1'); // 回落种子
      expect(live.meta.nativeHandoverPending).toBeUndefined();
      // pre-import：注入确实没发生 → branchSeedTokens 替换为实际种子量（不是 E+S）；
      // 占位会话仍可用（不关闭、不清 id）——阶段映射写反会红。
      expect(live.meta.engineSessionId).toBe('ses_del_fail');
      expect(live.meta.status).not.toBe('closed');
      expect(live.meta.branchSeedTokens).toBe(estimateSeedTokens(live.meta.contextSeed!.length));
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

  it('★ 回读缺条（200 但未物化）→ 按失败处理并回落种子', async () => {
    const sm = makeSM({ opencode: { modelId: 'opencode/nemotron-3.5-lightning-free' } });
    const { compatAudit } = await import('./compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const created = await forkToOpencode(sm, 2);
      const live = liveSessions(sm).get(created.id)!;
      // 导入「成功」但读模型恒空 —— 正是「200 ≠ 生效」的形态。
      const transport: OpencodeV2InjectTransport = {
        async importSession() {
          return { ok: true, status: 200 };
        },
        async deleteSession() {
          return { ok: true, status: 204 };
        },
        async readMessageIds() {
          return [];
        },
      };
      stubBuildAdapter(sm, 'ses_ghost', transport);

      await startRuntime(sm, live);

      expect(live.meta.contextSeed).toContain('提问 1'); // 回落种子
      expect(live.meta.nativeHandoverPending).toBeUndefined();
      expect(auditSpy).toHaveBeenCalledWith('opencode', 'parse-error', expect.stringContaining('native injection failed'));
    } finally {
      auditSpy.mockRestore();
    }
  });
});
