/**
 * KimiKapAdapter 模式两轴（permission / plan）单测。
 * 回归锚点 —— ① mapModeToKap/mapKapPerm 映射（plan 不再折叠进权限枚举）；
 * ② 两轴正交：setMode('yolo') 后进/出 plan，modes.update 的 current 恒为
 * 'yolo'，且写引擎的 profile 体不跨轴；③ 引擎自进 plan 回声（权限已锚
 * yolo）→ plan 顺从为 true、权限不被弹回；④ 权限回声矛盾 → 锚定 +
 * reassert 一次 POST 同写两键。
 * 不经真实 server：internals cast 桩掉 api（直记 POST 体），直调私有
 * syncModeFromEngine 驱动回声（同 OmpAdapter.test.ts 风格）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';

import {
  ASK_BACK_OPTION_ID,
  type EngineEvent,
  type PermissionMode,
  type ToolCallContent,
} from '@shared/types';
import { compatAudit } from '../compatAudit';
import {
  KapApiError,
  KimiKapAdapter,
  mapKapPerm,
  mapModeToKap,
  type KapServerHostLike,
} from './KimiKapAdapter';
import { KapServerHost, type KapServerMeta } from './KapServerHost';
import { KapTranscriptStore } from './kapTranscriptStore';
import { KapSubagentHistory } from './kapSubagentHistory';
import { KapTranscriptCatchup } from './kapCommon';
import type { QuestionFlowController } from '../lifecycle/questionFlowController';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：api 桩 / 会话 id / 回声入口 / 审批出卡。 */
type AdapterInternals = {
  sessionId: string;
  api(method: string, path: string, body?: Json): Promise<unknown>;
  syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean;
  surfaceApproval(item: Json): void;
  terminatedByEngine?: boolean;
  bgTurn?: { localTurn: number; startedAt: number };
  active?: unknown;
  reconcileActivePrompt?(): Promise<void>;
  refreshStatus?(): Promise<void>;
  turnWatchdog: { pause(): void; resume(): void };
  pendingApprovals: Set<string>;
  reconcileInteractions(onSettled?: (ok: boolean) => void): boolean;
  interactionIngress: {
    resetAll(): void;
    hasCards(): boolean;
    approvals: Map<string, unknown>;
    kinds: Map<string, unknown>;
    frameCounts: Map<string, unknown>;
  };
  questions: {
    pendingCount(): number;
    flowCount: number;
    getStepIdsForFlow(flowId: string): string[];
  };
  wsClient: { host: { onGenerationChanged(): void } };
  adoptQuestion(item: Json): void;
  respondQuestion(flow: { qid: string }, body: unknown): void;
};

type ApiCall = { method: string; path: string; body?: Json };

function makeAdapter(opts?: { unattended?: boolean; planMode?: boolean; permissionMode?: PermissionMode }): {
  adapter: KimiKapAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
  calls: ApiCall[];
} {
  const events: EngineEvent[] = [];
  const calls: ApiCall[] = [];
  const adapter = new KimiKapAdapter(
    {
      host: {} as KapServerHost,
      cwd: '.',
      unattended: opts?.unattended,
      planMode: opts?.planMode,
      permissionMode: opts?.permissionMode,
    },
    (e) => events.push(e),
  );
  const internals = adapter as unknown as AdapterInternals;
  internals.sessionId = 'sess-1';
  internals.api = async (method, path, body) => {
    calls.push({ method, path, body });
    return {};
  };
  return { adapter, as: internals, events, calls };
}

const modes = (events: EngineEvent[]) => events.filter((e) => e.type === 'modes.update');

describe('KAP 模式映射（plan 不折叠进权限枚举）', () => {
  it('mapModeToKap：default→manual、auto→auto、yolo→yolo', () => {
    expect(mapModeToKap('default')).toBe('manual');
    expect(mapModeToKap('auto')).toBe('auto');
    expect(mapModeToKap('yolo')).toBe('yolo');
  });

  it('mapKapPerm：auto/yolo 保留，manual/未知 → default', () => {
    expect(mapKapPerm('auto')).toBe('auto');
    expect(mapKapPerm('yolo')).toBe('yolo');
    expect(mapKapPerm('manual')).toBe('default');
    expect(mapKapPerm('whatever')).toBe('default');
  });
});

describe('KimiKapAdapter 模式两轴正交', () => {
  it('setMode 后进/出 plan：current 恒为权限档，profile 写体不跨轴', async () => {
    const { adapter, events, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    const seq = modes(events);
    expect(seq.map((e) => e.current)).toEqual(['yolo', 'yolo', 'yolo']);
    expect(seq.map((e) => e.planMode)).toEqual([false, true, false]);
    expect(seq.every((e) => e.available.join('/') === 'default/auto/yolo')).toBe(true);
    expect(calls.map((c) => c.body)).toEqual([
      { agent_config: { permission_mode: 'yolo' } },
      { agent_config: { plan_mode: true } },
      { agent_config: { plan_mode: false } },
    ]);
    await adapter.dispose();
  });

  it('引擎自进 plan 回声（权限已锚 yolo）：plan 顺从、权限不弹回、只 emit 一次', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setMode('yolo');
    events.length = 0;
    const changed = as.syncModeFromEngine({ perm: 'yolo', plan: true });
    expect(changed).toBe(true);
    const seq = modes(events);
    expect(seq).toHaveLength(1);
    expect(seq[0]?.current).toBe('yolo');
    expect(seq[0]?.planMode).toBe(true);
    expect(seq[0]?.available).toEqual(['default', 'auto', 'yolo']);
    await adapter.dispose();
  });

  it('权限回声矛盾（yolo+plan 已锚，回声 manual）：锚定不 emit，reassert 一次 POST 同写两键', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    events.length = 0;
    calls.length = 0;
    const changed = as.syncModeFromEngine({ perm: 'default', plan: true });
    expect(changed).toBe(false);
    expect(modes(events)).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.path).toBe('/sessions/sess-1/profile');
    expect(calls[0]?.body).toEqual({ agent_config: { permission_mode: 'yolo', plan_mode: true } });
    await adapter.dispose();
  });

  it('plan 开启未生效时重断言；引擎确认后的 false 是正常退出、不得重新打开', async () => {
    const { adapter, as, events, calls } = makeAdapter({ planMode: true });
    expect(as.syncModeFromEngine({ plan: false })).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ agent_config: { permission_mode: 'manual', plan_mode: true } });

    as.syncModeFromEngine({ plan: true });
    calls.length = 0;
    expect(as.syncModeFromEngine({ plan: false })).toBe(true);
    expect(calls).toHaveLength(0);
    expect(modes(events).at(-1)?.planMode).toBe(false);
    await adapter.dispose();
  });

  it('setPlanMode 后只认 true 回声为生效确认，避免把开启前的 stale false 当退出', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    await adapter.setPlanMode(true);
    calls.length = 0;
    expect(as.syncModeFromEngine({ plan: false })).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ agent_config: { permission_mode: 'manual', plan_mode: true } });

    as.syncModeFromEngine({ plan: true });
    calls.length = 0;
    expect(as.syncModeFromEngine({ plan: false })).toBe(true);
    expect(calls).toHaveLength(0);
    expect(modes(events).at(-1)?.planMode).toBe(false);
    await adapter.dispose();
  });

  it('同帧权限不一致 + plan 已退出：先顺从 plan=false，权限重断言不得把 plan 写回 true', async () => {
    const { adapter, as, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    as.syncModeFromEngine({ plan: true });
    calls.length = 0;
    as.syncModeFromEngine({ perm: 'default', plan: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ agent_config: { permission_mode: 'yolo', plan_mode: false } });
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- buildContent

/**
 * buildContent 配额制回归锚点 —— kap-server JSON body 上限 1MiB（fastify
 * 默认 bodyLimit，超限 50001 整回合拒收）：小图照常内联；撑破配额的图改走
 * /files 上传 + {kind:'file', file_id} 引用（服务端同一条
 * compressImageForModel 管线，像素零损失）；上传失败退化路径附注；超长正文
 * 落盘临时文件换读取指引。
 */
import { mkdtempSync, readdirSync, readFileSync as readFile, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type ContentInternals = {
  buildContent(text: string, attachments?: string[]): Promise<Json[]>;
  uploadFile(path: string): Promise<{ id: string; name: string; media_type: string; size: number }>;
};

function makeContentAdapter(upload?: (path: string) => Promise<{ id: string; name: string; media_type: string; size: number }>) {
  const adapter = new KimiKapAdapter({ host: {} as KapServerHost, cwd: '.' }, () => undefined);
  const internals = adapter as unknown as ContentInternals;
  const uploads: string[] = [];
  internals.uploadFile = async (path) => {
    uploads.push(path);
    if (upload) return upload(path);
    return { id: `up-${uploads.length}`, name: path.split(/[\/]/).pop() ?? 'f', media_type: 'image/png', size: 1 };
  };
  return { adapter, as: internals, uploads };
}

describe('KimiKapAdapter buildContent 配额制（50001 修复）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kap-content-'));
  const putPng = (name: string, bytes: number): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.alloc(bytes, 7));
    return p;
  };

  it('小图内联 base64，不走上传', async () => {
    const { as, uploads } = makeContentAdapter();
    const p = putPng('small.png', 10 * 1024);
    const blocks = await as.buildContent('hi', [p]);
    expect(blocks[0]).toEqual({ type: 'text', text: 'hi' });
    expect(blocks[1]).toEqual({
      type: 'image',
      source: { kind: 'base64', media_type: 'image/png', data: readFile(p).toString('base64') },
    });
    expect(uploads).toEqual([]);
  });

  it('单张大图超配额 → /files 上传 + kind:file 引用', async () => {
    const { as, uploads } = makeContentAdapter();
    const p = putPng('big.png', 800 * 1024);
    const blocks = await as.buildContent('hi', [p]);
    expect(blocks[0]).toEqual({ type: 'text', text: 'hi' });
    expect(blocks[1]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'up-1' } });
    expect(uploads).toEqual([p]);
  });

  it('多张图按累积预算：第一张内联、第二张转上传', async () => {
    const { as, uploads } = makeContentAdapter();
    const a = putPng('a.png', 500 * 1024);
    const b = putPng('b.png', 500 * 1024);
    const blocks = await as.buildContent('hi', [a, b]);
    expect(blocks[1]?.type).toBe('image');
    expect((blocks[1]?.source as Json).kind).toBe('base64');
    expect(blocks[2]).toEqual({ type: 'image', source: { kind: 'file', file_id: 'up-1' } });
    expect(uploads).toEqual([b]);
  });

  it('大图上传失败 → 退化路径附注，不丢附件信息', async () => {
    const { as } = makeContentAdapter(async () => {
      throw new Error('boom');
    });
    const p = putPng('fail.png', 800 * 1024);
    const blocks = await as.buildContent('hi', [p]);
    expect(blocks).toHaveLength(1);
    expect(String((blocks[0] as Json).text)).toContain(`[附件] ${p}`);
  });

  it('非图片附件照常走 /files file 块', async () => {
    const { as, uploads } = makeContentAdapter();
    const p = join(dir, 'doc.pdf');
    writeFileSync(p, Buffer.alloc(1024, 1));
    const blocks = await as.buildContent('hi', [p]);
    expect(uploads).toEqual([p]);
    expect((blocks[1] as Json).type).toBe('file');
    expect((blocks[1] as Json).file_id).toBe('up-1');
  });

  it('超长正文落盘临时文件 + 指引含路径，文件内容完整', async () => {
    const { as } = makeContentAdapter();
    const payloadDir = join(tmpdir(), 'cyberslots-kap-payloads');
    let before: string[] = [];
    try {
      before = readdirSync(payloadDir);
    } catch {
      /* 目录可能尚未创建 */
    }
    const text = '日'.repeat(320 * 1024); // ~960KB UTF-8
    const blocks = await as.buildContent(text, undefined);
    expect(blocks).toHaveLength(1);
    const note = String((blocks[0] as Json).text);
    expect(note).toContain('prompt-');
    const created = readdirSync(payloadDir).filter((n) => !before.includes(n));
    expect(created).toHaveLength(1);
    expect(readFile(join(payloadDir, created[0]!), 'utf8')).toBe(text);
    rmSync(join(payloadDir, created[0]!), { force: true });
  });
});


// ---------------------------------------------------------------- 子代理卡归并

/**
 * 子代理卡归并（parentToolCallId）回归锚点 —— 前台、非 swarm 成员的子代理与
 * 发起它的 Agent 工具卡是同一件事（spawned 携 parentToolCallId，时序
 * tool.call.started → spawned → completed → tool.result）：① spawned 只把父卡
 * 标题升级为「name · 描述」，不开 subagent:<id> 重复卡；② 进度行/终态摘要/
 * tool.result 全文落同一张卡；③ 后台、swarm 成员、嵌套、旧引擎（无
 * parentToolCallId）保持独立卡。直调私有 onEvent 驱动（同上文 internals 风格）。
 */
type EventInternals = AdapterInternals & {
  onEvent(type: string, p: Json): void;
  onWsMessage(msg: Json): void;
  /** 主 agent id 锚（用量口径锚点里显式设定以验证 fromMain 门控）。 */
  mainAgentId?: string;
};

function makeEventAdapter(): { adapter: KimiKapAdapter; as: EventInternals; events: EngineEvent[] } {
  const { adapter, events } = makeAdapter();
  return { adapter, as: adapter as unknown as EventInternals, events };
}

const upserts = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');

describe('KimiKapAdapter 工具卡缓存实例隔离 / disposed 迟到响应', () => {
  it('A.dispose 只清自己的 pendingToolCards，不影响 B 的终态 diff/locations 合并', async () => {
    const a = makeEventAdapter();
    const b = makeEventAdapter();
    const start = {
      toolCallId: 'tc-cache-isolation',
      name: 'Edit',
      display: {
        kind: 'file_io',
        operation: 'edit',
        path: '/tmp/cache-isolation.ts',
        before: 'old',
        after: 'new',
      },
    };
    a.as.onEvent('tool.call.started', start);
    b.as.onEvent('tool.call.started', start);

    await a.adapter.dispose();
    b.as.onEvent('tool.result', { toolCallId: 'tc-cache-isolation', output: 'done' });

    const terminal = upserts(b.events).find(
      (event) => event.toolCallId === 'tc-cache-isolation' && event.status === 'completed',
    );
    expect(terminal?.content?.diff).toEqual({
      path: '/tmp/cache-isolation.ts',
      oldText: 'old',
      newText: 'new',
    });
    expect(terminal?.locations).toContain('/tmp/cache-isolation.ts');
    await b.adapter.dispose();
  });

  it('dispose 后迟到的 status 响应不再 emit models/modes/swarm/tower/usage/goal', async () => {
    const { adapter, as, events } = makeEventAdapter();
    const { promise: status, resolve: releaseStatus } = Promise.withResolvers<Json>();
    const { promise: requested, resolve: markRequested } = Promise.withResolvers<void>();
    as.api = async (method, path) => {
      if (path === '/sessions/sess-1') {
        markRequested();
        return status;
      }
      return {};
    };

    // KAP 1.0 的全局 `config` 帧是 refreshStatus 的触发面（2.6 的 session.meta.updated 已下线）。
    // 必须先等 GET 真的发出，否则 dispose 后 release 的是无人等待的 Promise，用例空转。
    as.onWsMessage({ type: 'config', changedFields: [] });
    await requested;
    await adapter.dispose();
    releaseStatus({
      model: 'late-model',
      permission: 'yolo',
      plan_mode: true,
      swarm_mode: true,
      tower_mode: true,
      context_tokens: 10,
      max_context_tokens: 100,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const business = events.filter((event) =>
      ['models.update', 'modes.update', 'swarm.update', 'tower.update', 'usage.update', 'goal.updated'].includes(
        event.type,
      ),
    );
    expect(business).toEqual([]);
  });
});

describe('KimiKapAdapter 压缩卡 id 唯一性（常量 id 撞号回归）', () => {
  const compactIds = (events: EngineEvent[]): string[] =>
    events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
      .filter((e) => e.toolKind === 'compact')
      .map((e) => e.toolCallId);

  it('★ 同一会话连续两次手动压缩必须换号 —— 旧实现用常量 kap-compact-turn，第二次必并进第一张卡', () => {
    const { as, events } = makeEventAdapter();
    const idOf = (): string => (as as unknown as { compactCardIdFor(): string }).compactCardIdFor();

    // 第一次压缩回合：起跑 + 完成（同 id 配对）
    as.onEvent('compaction.started', {});
    as.onEvent('compaction.completed', { result: { tokensBefore: 1_000, tokensAfter: 500 } });
    const firstIds = compactIds(events);
    expect(firstIds.length).toBeGreaterThan(0);
    expect(new Set(firstIds).size).toBe(1); // 起跑/完成同 id
    expect(firstIds[0]).toMatch(/^kap-compact-[0-9a-f-]{36}$/);

    // 第二次压缩回合：必须是**新** id（旧实现常量 → 与首次相同，直接红）
    const before = events.length;
    as.onEvent('compaction.started', {});
    as.onEvent('compaction.completed', { result: { tokensBefore: 2_000, tokensAfter: 800 } });
    const secondIds = compactIds(events.slice(before));
    expect(secondIds.length).toBeGreaterThan(0);
    expect(new Set(secondIds).size).toBe(1);
    expect(secondIds[0]).not.toBe(firstIds[0]);
    void idOf;
  });

  it('取消/阻塞分支复用本回合起跑 id（成对收尾，不另起一张卡）', () => {
    const { as, events } = makeEventAdapter();
    const upsertsAll = (): Array<{ id: string; toolKind?: string; title?: string; status?: string }> =>
      events
        .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
        .map((e) => ({ id: e.toolCallId, toolKind: e.toolKind, title: e.title, status: e.status }));
    as.onEvent('compaction.started', {});
    const started = upsertsAll();
    expect(started).toHaveLength(1);
    as.onEvent('compaction.cancelled', {});
    const all = upsertsAll();
    expect(all).toHaveLength(2);
    // 取消帧就地刷新同一张卡：仍属 compact 类别，终态是 canceled 而非 completed
    //（与 DSH/Codex 的取消语义一致，折叠层不会把压缩卡分错组）。
    expect(all[1]!.id).toBe(started[0]!.id);
    expect(all[1]!.toolKind).toBe('compact');
    expect(all[1]!.status).toBe('canceled');
    expect(all[1]!.title).toBe('上下文压缩未执行（引擎端取消）');
  });
});
const agentCallDisplay = { kind: 'agent_call', agent_name: 'explore', prompt: '去调查' };

describe('KimiKapAdapter 子代理卡归并（parentToolCallId）', () => {
  it('卡片 text 与捕获任务书同源同规范化（去重判定依赖两者全等）', async () => {
    // 渲染层用 `text === taskPrompt` 判定「这份文本就是任务书」（不再当结果摘要重复渲染）。
    // 若 text 写未 trim 的原文，首尾空白（或 >8KB 截断）时二者不等 → 任务书会被重复显示。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-ws',
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'explore', prompt: '  带空白的任务书  ' },
    });
    const card = upserts(events).find((e) => e.toolCallId === 'tc-ws');
    expect(card?.content?.taskPrompt).toBe('带空白的任务书');
    expect(card?.content?.text).toBe('带空白的任务书'); // 同源同规范化 → 去重判定成立
    await adapter.dispose();
  });


  it('前台 Agent：spawned 升级父卡标题，终态摘要与 tool.result 全文落同一张卡', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-1', name: 'Agent', display: agentCallDisplay });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-1',
      subagentName: 'explore',
      description: '调查 deepseek-harness 功能',
      parentToolCallId: 'tc-1',
      runInBackground: false,
    });
    as.onEvent('assistant.delta', { agentId: 'sa-1', delta: '正在读源码…' });
    as.onEvent('subagent.completed', { subagentId: 'sa-1', resultSummary: '摘要' });
    as.onEvent('tool.result', { toolCallId: 'tc-1', output: '完整报告' });

    const ups = upserts(events);
    // 全程一张卡：没有任何 subagent:<id> 卡片。
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-1')).toBe(false);
    const card = ups.filter((e) => e.toolCallId === 'tc-1');
    // spawned 的标题升级 upsert。
    expect(card.some((e) => e.title === 'explore · 调查 deepseek-harness 功能')).toBe(true);
    // 子代理进度行锚进父卡。
    expect(card.some((e) => e.content?.progress?.line === '正在读源码…')).toBe(true);
    // 终态：先摘要、后 tool.result 全文，同一卡 id。
    expect(card.filter((e) => e.status === 'completed').map((e) => e.content?.text)).toEqual(['摘要', '完整报告']);
    // 任务书 = agent_call display.prompt（args 无 prompt），一对一落在归并后的
    // 父工具卡（= 该子代理自己的卡）上。
    expect(card[0]!.content).toMatchObject({ taskPrompt: '去调查', taskPromptTruncated: false });
    // 类别徽标数据源 = display.agent_name。
    expect(card[0]!.content?.subagent?.agentType).toBe('explore');
    await adapter.dispose();
  });

  it('子代理 model 开卡后才到（subagent.model.updated）：补发 content.subagent.model 且不擦类别', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-1', name: 'Agent', display: agentCallDisplay });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-1',
      subagentName: 'explore',
      description: '调查',
      parentToolCallId: 'tc-1',
      runInBackground: false,
    });
    expect(upserts(events).some((e) => e.content?.subagent?.model !== undefined)).toBe(false);
    as.onEvent('subagent.model.updated', { subagentId: 'sa-1', model: 'k3-pro' });
    as.onEvent('subagent.model.updated', { subagentId: 'sa-1', model: 'k3-pro' });
    const withModel = upserts(events).filter((e) => e.toolCallId === 'tc-1' && e.content?.subagent?.model === 'k3-pro');
    expect(withModel).toHaveLength(1);
    await adapter.dispose();
  });

  it('★ 后台 Agent：派发 → 后台运行 → 过程流 → 结果**全程一张卡**（2026-09-21 报障：曾裂成两张）', async () => {
    // 事故：`adopt` 曾显式排除后台派发 → 同一次派发裂成两张卡（父卡打「派发回执」并立刻
    // 转灰 + `subagent:<agentId>` 执行卡承载过程流/结果），用户读成「两个 subagent」，
    // 且在灰卡上永远看不到过程。修法＝对齐 claude：后台也收编，且**回执帧不写终态**
    //（卡的生命周期跟着「活儿」走），终态由子代理自己的 completed/failed 收。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-bg', name: 'Agent', display: agentCallDisplay });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-bg',
      subagentName: 'coder',
      description: '实现 messageOps',
      parentToolCallId: 'tc-bg',
      runInBackground: true,
      model: 'k3-256k',
    });
    // 引擎立刻返回的派发回执（task_id / status: running）
    as.onEvent('tool.result', { toolCallId: 'tc-bg', output: 'task_id: agent-9\nstatus: running\nnext_step: wait' });
    // 子代理自身的流帧（携 agentId = 视图键）
    as.onEvent('assistant.delta', { agentId: 'sa-bg', delta: '正在写文件…' });
    as.onEvent('subagent.completed', { agentId: 'sa-bg', subagentId: 'sa-bg', resultSummary: '交付完成：新增两个文件' });

    const ups = upserts(events);
    // ① 只有一张卡（没有任何 `subagent:<id>` 卡）
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-bg')).toBe(false);
    // 归并成功即摘掉 agentToolCalls 条目（对抗评审次2：后台派发的回执是该 id 唯一的
    // `tool.result`，"真实结果支路"永远不会替它清 → 不摘就只增不减）。
    expect((as as unknown as { agentToolCalls: Set<string> }).agentToolCalls.has('tc-bg')).toBe(false);
    const card = ups.filter((e) => e.toolCallId === 'tc-bg');
    // ② 回执帧**不写终态**（活儿还没干完 —— 写 completed 就是「灰卡看不到过程」的观感来源）
    const receiptFrame = card.find((e) => e.content?.receipt === true);
    expect(receiptFrame?.status).toBe('in_progress');
    expect(receiptFrame?.content?.text).toContain('已派发后台子代理');
    // ③ 后台徽标（跨回合存活）+ 模型分账徽标
    expect(receiptFrame?.content?.background).toBe(true);
    expect(card.some((e) => e.content?.subagent?.model === 'k3-256k')).toBe(true);
    // ④ 过程流落在同一张卡
    expect(card.some((e) => e.content?.progress?.line === '正在写文件…')).toBe(true);
    // ⑤ 终态：结果摘要 + **显式翻回** receipt/background（徽标不滞留）
    const done = card[card.length - 1]!;
    expect(done.status).toBe('completed');
    expect(done.content?.text).toContain('交付完成');
    expect(done.content?.receipt).toBe(false);
    expect(done.content?.background).toBe(false);
    await adapter.dispose();
  });

  it('★ 例外仍各自一卡：swarm 成员 / 嵌套 / 旧引擎不被收编，其父卡回执即终态（原语义不动）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-sw', name: 'Agent', display: agentCallDisplay });
    // swarm 成员（swarmIndex 非空 → 不归并）
    as.onEvent('subagent.spawned', { subagentId: 'sa-sw', subagentName: 'explore', swarmIndex: 0, parentToolCallId: 'tc-sw', runInBackground: true });
    // 旧引擎（spawned 无 parentToolCallId → 不归并）
    as.onEvent('subagent.spawned', { subagentId: 'sa-old', subagentName: 'explore', description: '旧引擎' });
    as.onEvent('tool.result', { toolCallId: 'tc-sw', output: 'task_id: agent-1\nstatus: running' });

    const ups = upserts(events);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-sw')).toBe(true);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-old')).toBe(true);
    const receipt = ups.find((e) => e.toolCallId === 'tc-sw' && e.content?.receipt === true);
    // 未归并的父卡没有别的收尾路径 → 保持「回执即终态」
    expect(receipt?.status).toBe('completed');
    await adapter.dispose();
  });

  it('并行两个 Agent（截图场景）：各自归并，恰两张卡各自带描述标题', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-1', name: 'Agent', display: agentCallDisplay });
    as.onEvent('tool.call.started', { toolCallId: 'tc-2', name: 'Agent', display: agentCallDisplay });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-1',
      subagentName: 'explore',
      description: '调查 deepseek-harness 功能',
      parentToolCallId: 'tc-1',
      runInBackground: false,
    });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-2',
      subagentName: 'explore',
      description: '调查 cyberslots 引擎架构',
      parentToolCallId: 'tc-2',
      runInBackground: false,
    });
    as.onEvent('subagent.completed', { subagentId: 'sa-1', resultSummary: '报告一' });
    as.onEvent('tool.result', { toolCallId: 'tc-1', output: '报告一' });

    const ups = upserts(events);
    const taskCardIds = new Set(ups.filter((e) => e.toolKind === 'task').map((e) => e.toolCallId));
    expect([...taskCardIds].sort()).toEqual(['tc-1', 'tc-2']);
    expect(ups.some((e) => e.toolCallId === 'tc-1' && e.title === 'explore · 调查 deepseek-harness 功能')).toBe(true);
    expect(ups.some((e) => e.toolCallId === 'tc-2' && e.title === 'explore · 调查 cyberslots 引擎架构')).toBe(true);
    await adapter.dispose();
  });

  it('★ 后台子代理**归并**：派发回执与执行过程在**同一张卡**（2026-09-21 行为变更）', async () => {
    // ⚠ 行为变更（本用例随之改写）：此前钉的是「后台不归并」的旧形态 —— 父卡打回执并
    // 立刻变灰、执行过程另立 `subagent:<id>` 卡，用户读成「两个 subagent」且灰卡上
    // 永远看不到过程（2026-09-21 报障）。现对齐 claude：后台也收编，回执帧**不写终态**，
    // 卡的生命周期跟着「活儿」走，终态由 `subagent.completed/failed` 收。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-bg',
      name: 'Agent',
      display: { ...agentCallDisplay, background: true },
    });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-bg',
      subagentName: 'explore',
      description: '后台调查',
      parentToolCallId: 'tc-bg',
      runInBackground: true,
    });
    as.onEvent('assistant.delta', { agentId: 'sa-bg', delta: '后台在跑…' });
    as.onEvent('tool.result', { toolCallId: 'tc-bg', output: 'task_id: task-1\nstatus: running\nnext_step: The completion arrives automatically.' });

    const ups = upserts(events);
    // ① 一张卡：没有 `subagent:<id>` 卡
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-bg')).toBe(false);
    // ② 回执原文不上卡（仍是 receipt 短文案），但**不再写终态**（活儿还在跑）
    const receipt = ups.find((e) => e.toolCallId === 'tc-bg' && e.content?.receipt === true);
    expect(receipt).toBeTruthy();
    expect(receipt!.status).toBe('in_progress');
    expect(ups.every((e) => e.toolCallId !== 'tc-bg' || !e.content?.text?.includes('next_step'))).toBe(true);
    // ③ 后台进度与标题升级都锚进同一张卡
    expect(ups.some((e) => e.toolCallId === 'tc-bg' && e.content?.progress?.line === '后台在跑…')).toBe(true);
    expect(ups.some((e) => e.toolCallId === 'tc-bg' && e.title === 'explore · 后台调查')).toBe(true);
    await adapter.dispose();
  });

  it('★ 后台派发回执改写：同一张卡上 receipt 短文案带 task_id、状态保持进行中（不再提前 completed）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-bg',
      name: 'Agent',
      display: { ...agentCallDisplay, background: true },
    });
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-bg',
      subagentName: 'explore',
      description: '后台调查',
      parentToolCallId: 'tc-bg',
      runInBackground: true,
    });
    as.onEvent('tool.result', {
      toolCallId: 'tc-bg',
      output:
        'task_id: agent-abc123\nstatus: running\nagent_id: sa-bg\nactual_subagent_type: explore\nautomatic_notification: true\ndescription: 后台调查\nnext_step: The completion arrives automatically. Do NOT poll.',
    });

    const ups = upserts(events);
    // 回执短文案：含 task_id、不含原始回执的 next_step 等噪音（改写语义不变）。
    const receipt = ups.find((e) => e.toolCallId === 'tc-bg' && e.content?.receipt === true);
    expect(receipt?.content?.text).toContain('task_id: agent-abc123');
    expect(receipt?.content?.text).not.toContain('next_step');
    // ⚠ 2026-09-21 行为变更：以前这里断言「父卡 completed + 独立卡 background:true」——
    // 现在一张卡、且回执帧保持 in_progress（终态由子代理自己的 completed/failed 收，
    // 否则卡会提前转灰、过程流却还要往它上面落）。
    expect(receipt?.status).toBe('in_progress');
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-bg')).toBe(false);
    await adapter.dispose();
  });

  it('★ TowerSpawn 后台派发回执仍复挂工具名（receipt 提前返回不得吞掉看板重读信号）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-tower-spawn', name: 'TowerSpawn' });
    as.onEvent('subagent.spawned', {
      subagentId: 'agent-4',
      subagentName: 'tower-worker',
      description: 'M2 pi-protocol-scout: Pi protocol reconnaissance P0',
      parentToolCallId: 'tc-tower-spawn',
      runInBackground: true,
    });
    as.onEvent('tool.result', {
      toolCallId: 'tc-tower-spawn',
      output: 'name: pi-protocol-scout\nagent_id: agent-4\ntask_id: task-4\nstatus: running',
    });

    const receipt = upserts(events).find((e) => e.toolCallId === 'tc-tower-spawn' && e.content?.receipt === true);
    expect(receipt, 'TowerSpawn 结果必须走真实 receipt 分支').toBeTruthy();
    expect(receipt?.toolName, '结果帧必须复挂工具名，SessionManager 才会重读 active 快照').toBe('TowerSpawn');
    expect((as as unknown as { towerToolNames: Map<string, string> }).towerToolNames.has('tc-tower-spawn')).toBe(false);
    await adapter.dispose();
  });

  it('★ 帧序对调（回执先于 spawned）仍只一张卡：回执不清 agentToolCalls（对抗评审 M5）', async () => {
    // 事故形态：回执支路曾删 `agentToolCalls` 里的 parentTc → 迟到的 spawned 判不出 adopt
    // → 另开 `subagent:<id>` 卡 → 用户报障的「两张卡」原样复发。注释自证该时序真实存在
    //（「防 spawned/result 时序颠倒」的文本模式兜底）。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-r', name: 'Agent', display: agentCallDisplay });
    // ① 回执先到（此时还没有 spawned）
    as.onEvent('tool.result', { toolCallId: 'tc-r', output: 'task_id: agent-7\nstatus: running' });
    // ② spawned 后到 → 仍须收编进同一张卡
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-r', subagentName: 'coder', description: '实现 ops',
      parentToolCallId: 'tc-r', runInBackground: true, model: 'k3-256k',
    });
    as.onEvent('assistant.delta', { agentId: 'sa-r', delta: '在跑' });
    as.onEvent('subagent.completed', { agentId: 'sa-r', subagentId: 'sa-r', resultSummary: '完成' });
    const ups = upserts(events);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-r')).toBe(false); // 没有第二张卡
    const card = ups.filter((e) => e.toolCallId === 'tc-r');
    expect(card.some((e) => e.title === 'coder · 实现 ops')).toBe(true);
    expect(card.some((e) => e.content?.progress?.line === '在跑')).toBe(true);
    expect(card.at(-1)?.status).toBe('completed');
    await adapter.dispose();
  });

  it('★ 同一父卡派生第二个子代理：各自成卡，不往同一张卡上互相覆盖（对抗评审 S1）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-2', name: 'Agent', display: agentCallDisplay });
    as.onEvent('subagent.spawned', { subagentId: 'sa-a', subagentName: 'a', description: '第一', parentToolCallId: 'tc-2', runInBackground: true });
    as.onEvent('subagent.spawned', { subagentId: 'sa-b', subagentName: 'b', description: '第二', parentToolCallId: 'tc-2', runInBackground: true });
    expect(upserts(events).some((e) => e.toolCallId === 'subagent:sa-a')).toBe(false); // 第一个占住父卡
    expect(upserts(events).some((e) => e.toolCallId === 'subagent:sa-b')).toBe(true); // 第二个独立成卡
    await adapter.dispose();
  });

  it('★ 终态帧只带 `agentId`（无 subagentId）也要能收卡（对抗评审 S5）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-i', name: 'Agent', display: agentCallDisplay });
    as.onEvent('subagent.spawned', { subagentId: 'sa-i', subagentName: 'coder', description: '带 id 回退', parentToolCallId: 'tc-i', runInBackground: true });
    // 终态帧只带 agentId（视图键的另一拼写）
    as.onEvent('subagent.completed', { agentId: 'sa-i', resultSummary: '回退收卡成功' });
    const card = upserts(events).filter((e) => e.toolCallId === 'tc-i');
    expect(card.at(-1)?.status).toBe('completed');
    expect(card.at(-1)?.content?.text).toContain('回退收卡成功');
    await adapter.dispose();
  });

  it('嵌套子代理：父调用不在主时间线（不归并）→ 独立卡，且终态帧能收它', async () => {
    const { adapter, as, events } = makeEventAdapter();
    // 父工具调用**没有** tool.call.started（它在另一子代理内部）→ 不归并
    as.onEvent('subagent.spawned', { subagentId: 'sa-n', subagentName: 'inner', description: '嵌套', parentToolCallId: 'tc-hidden', runInBackground: true });
    as.onEvent('assistant.delta', { agentId: 'sa-n', delta: '嵌套在跑' });
    as.onEvent('subagent.completed', { subagentId: 'sa-n', resultSummary: '嵌套完成' });
    const card = upserts(events).filter((e) => e.toolCallId === 'subagent:sa-n');
    expect(card.length).toBeGreaterThan(0);
    expect(card.some((e) => e.content?.progress?.line === '嵌套在跑')).toBe(true);
    expect(card.at(-1)?.status).toBe('completed');
    expect(card.at(-1)?.content?.text).toContain('嵌套完成');
    await adapter.dispose();
  });

  it('★ 冷订阅 not_found 重试耗尽 → 子代理卡收 canceled + 会话终止；迟到终态不再复活（2.5 口径）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('subagent.spawned', { subagentId: 'sa-x', subagentName: 'coder', description: '慢活', runInBackground: true });
    as.onEvent('assistant.delta', { agentId: 'sa-x', delta: '在跑' });
    // 2.5：not_found 两次即终止；`ws` 必须为真值 —— 恢复路径第一道守卫是 `!this.ws`。
    const internals = as as unknown as { subscribeRetries: number; ws: unknown; terminatedByEngine: boolean; recoverColdSubscription(): Promise<void> };
    internals.ws = { readyState: 1, OPEN: 1, send: () => undefined };
    internals.subscribeRetries = 2;
    await internals.recoverColdSubscription();
    const cards = () => upserts(events).filter((e) => e.toolCallId === 'subagent:sa-x');
    const canceled = cards().at(-1)!;
    expect(canceled.status).toBe('canceled');
    expect(canceled.content?.text).toContain('事件流已断开');
    expect(canceled.content?.background).toBe(false);
    expect(internals.terminatedByEngine).toBe(true);
    expect(events.some((e) => e.type === 'error' && e.message.includes('会话'))).toBe(true);
    // 终止后迟到终态不再复活（旧实现会翻 completed；2.5 以会话不存在为权威）。
    as.onEvent('subagent.completed', { subagentId: 'sa-x', resultSummary: '晚到的结果' });
    expect(cards().at(-1)?.status).toBe('canceled');
    // 幂等：重复进入恢复路径不重发 canceled 帧
    await internals.recoverColdSubscription();
    expect(cards().filter((e) => e.status === 'canceled')).toHaveLength(1);
    await adapter.dispose();
  });

  it('swarm 成员不归并：N 子代理共享 parentToolCallId，各自独立卡', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-swarm',
      name: 'AgentSwarm',
      display: { kind: 'agent_call', agent_name: 'swarm (2 subagents)', prompt: '并行调查' },
    });
    for (const i of [0, 1]) {
      as.onEvent('subagent.spawned', {
        subagentId: `sa-${i}`,
        subagentName: 'explore',
        description: `并行调查 #${i + 1} (explore)`,
        parentToolCallId: 'tc-swarm',
        swarmIndex: i,
        runInBackground: false,
      });
    }
    const ups = upserts(events);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-0' && e.title?.startsWith('#01 '))).toBe(true);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-1' && e.title?.startsWith('#02 '))).toBe(true);
    // 父卡不被成员事件改写（聚合结果由 swarm 的 tool.result 承载）。
    expect(ups.filter((e) => e.toolCallId === 'tc-swarm')).toHaveLength(1);
    // 父任务书绝不复制到成员卡：N 个成员共享同一 parentToolCallId，父 display
    // 的「并行调查」是整批编排指令，不是任何单个成员的任务书。
    expect(ups.filter((e) => e.toolCallId.startsWith('subagent:'))).not.toHaveLength(0);
    expect(ups.filter((e) => e.toolCallId.startsWith('subagent:')).every((e) => e.content?.taskPrompt === undefined)).toBe(true);
    await adapter.dispose();
  });

  it('嵌套 / 旧引擎（parentToolCallId 缺失或不命中）保持独立卡', async () => {
    const { adapter, as, events } = makeEventAdapter();
    // 旧引擎：无 parentToolCallId。
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-old',
      subagentName: 'explore',
      description: '旧引擎',
      runInBackground: false,
    });
    // 嵌套：parentToolCallId 指向另一子代理内部的调用（主时间线无此卡）。
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-nested',
      subagentName: 'explore',
      description: '嵌套',
      parentToolCallId: 'tc-inside-parent',
      runInBackground: false,
    });
    const ups = upserts(events);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-old')).toBe(true);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-nested')).toBe(true);
    expect(ups.some((e) => e.toolCallId === 'tc-inside-parent')).toBe(false);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 扁平 task 帧（2.5 子代理实体）

/**
 * KAP 2.5 的子代理模型 / 终态 / 过程流**只在扁平 task 帧**上（实测 wire：
 * `type:'task', kind:'subagent', child_agent_id, parent_tool_call_id, model`），
 * transcript 线没有 task.upsert。漏接的可见后果：子代理卡只有 agentType/taskPrompt，
 * 没有模型徽标、没有 transcriptIds（⤢/手机找不到成员），agent-0 的思考/正文流被
 * ingress 缓冲后永远不释放。
 *
 * 这一组用真实扁平帧形状驱动公开 onWsMessage，断言复用既有 ingress 投影后的卡面。
 */
const taskSession = 'sess-1';
const taskFrame = (over: Json = {}): Json => ({
  type: 'task',
  session_id: taskSession,
  agent_id: 'main',
  event_created_at: '2026-11-10T09:41:04.548Z',
  task_id: 'agent-ztbxxdht',
  kind: 'subagent',
  status: 'running',
  phase: 'working',
  detached: false,
  description: '研究协议',
  child_agent_id: 'agent-0',
  parent_tool_call_id: 'call-agent-parent',
  started_at: '2026-11-10T09:41:04.548Z',
  model: 'deepseek/deepseek-flash',
  thinking: 'high',
  ...over,
});
const convNow = '2026-11-10T09:41:04.545Z';
const taskTurnsSeed = (agentId: string): Json => ({
  type: 'turns',
  session_id: taskSession,
  agent_id: agentId,
  event_created_at: convNow,
  turns: [],
  has_more: false,
});
const taskTurnStarted = (agentId: string, turnId = 't0'): Json => ({
  type: 'turn.started',
  session_id: taskSession,
  agent_id: agentId,
  event_created_at: convNow,
  turn: {
    turn_id: turnId,
    ordinal: 0,
    kind: 'agent',
    status: 'running',
    started_at: convNow,
    steps: [],
  },
});
const taskItemStarted = (agentId: string, item: Json, turnId = 't0'): Json => ({
  type: 'item.started',
  session_id: taskSession,
  agent_id: agentId,
  event_created_at: convNow,
  turn_id: turnId,
  item,
});
/** spawn 前的 live 帧进 ingress 有界缓冲；历史补种（测试里 api 返回空页）就绪后回放。 */
const flushHistorySeed = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

type TranscriptEntries = NonNullable<NonNullable<ToolCallContent['progress']>['transcript']>;
/** 过程流帧是「按 seq 整体替换」：聚合只取每个 seq 的最后一份，再按 seq 排序。 */
function transcriptOf(events: readonly EngineEvent[], toolCallId: string): TranscriptEntries {
  const bySeq = new Map<number, TranscriptEntries[number]>();
  for (const event of events) {
    if (event.type !== 'tool.upsert' || event.toolCallId !== toolCallId) continue;
    for (const entry of event.content?.progress?.transcript ?? []) bySeq.set(entry.seq, entry);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

describe('KimiKapAdapter 扁平 task 帧（2.5 子代理模型 / 过程流 / 终态）', () => {
  it('running 帧补 model + transcriptIds，agent-0 过程流入卡；重复终态只收一次', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'call-agent-parent',
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'coder', prompt: '研究协议' },
    });
    // 子代理自己的思考/正文（真实 wire 里在 task 帧前后抵达；spawn 前必须缓冲）。
    as.onWsMessage(taskTurnsSeed('agent-0'));
    as.onWsMessage(taskTurnStarted('agent-0'));
    as.onWsMessage(
      taskItemStarted('agent-0', {
        type: 'reasoning',
        item_id: 'r-sub-1',
        status: 'running',
        created_at: convNow,
        text: '先想一下',
      }),
    );
    as.onWsMessage(
      taskItemStarted('agent-0', {
        type: 'assistant_message',
        item_id: 'a-sub-1',
        status: 'running',
        created_at: convNow,
        text: '过程正文',
      }),
    );
    expect(transcriptOf(events, 'call-agent-parent')).toHaveLength(0); // 未开卡不泄漏 live 流

    as.onWsMessage(taskFrame());
    await flushHistorySeed();

    const spawned = upserts(events).find(
      (e) => e.toolCallId === 'call-agent-parent' && e.content?.subagent?.model !== undefined,
    );
    expect(spawned?.status).toBe('in_progress');
    expect(spawned?.content?.subagent?.model).toBe('deepseek/deepseek-flash');
    // child_agent_id 既是过程流寻址键也是单停寻址键（⤢ / 手机按 ids 显示停止，按 transcriptIds 拉历史）。
    expect(spawned?.content?.subagent?.ids).toEqual(['agent-0']);
    expect(spawned?.content?.subagent?.transcriptIds).toEqual(['agent-0']);
    // 补模型帧不得自带 taskPrompt/text（浅合并下会顶掉开卡写入的任务书/正文）。
    expect(spawned?.content?.taskPrompt).toBeUndefined();
    expect(spawned?.content?.text).toBeUndefined();

    // 终态帧两次（重放/重连）只允许收一次卡。
    const ended = taskFrame({
      status: 'ended',
      outcome: 'completed',
      ended_at: '2026-11-10T09:41:06.000Z',
      result_summary: '研究完成',
    });
    as.onWsMessage(ended);
    as.onWsMessage(ended);
    const completed = upserts(events).filter(
      (e) => e.toolCallId === 'call-agent-parent' && e.status === 'completed',
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]?.content?.text).toBe('研究完成');
    expect(completed[0]?.content?.subagent?.ids).toBeUndefined();
    expect(completed[0]?.content?.subagent?.transcriptIds).toEqual(['agent-0']);
    expect(upserts(events).at(-1)?.status).toBe('completed');

    // 过程流非空：思考与正文都在（close 强制冲刷尾条，不依赖 300ms 节流）。
    const transcript = transcriptOf(events, 'call-agent-parent');
    expect(transcript.length).toBeGreaterThan(0);
    expect(transcript.some((entry) => entry.kind === 'think' && entry.text === '先想一下')).toBe(true);
    expect(transcript.some((entry) => entry.kind === 'text' && entry.text === '过程正文')).toBe(true);

    // 迟到的 running 帧不得复活已收卡（ingress 终态投影会直接拒绝）。
    const beforeLate = events.length;
    as.onWsMessage(taskFrame({ status: 'running' }));
    expect(upserts(events.slice(beforeLate))).toHaveLength(0);
    await adapter.dispose();
  });

  it('未知 parent_tool_call_id：先待绑定不凭空造卡；父卡出现时补挂且只开一张', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onWsMessage(
      taskFrame({
        task_id: 'agent-orphan',
        child_agent_id: 'agent-9',
        parent_tool_call_id: 'call-late',
        model: 'late-model',
      }),
    );
    await flushHistorySeed();
    // 不泄漏状态：没有卡、没有过程流、没有先造一张孤儿卡。
    expect(upserts(events)).toHaveLength(0);
    expect(transcriptOf(events, 'call-late')).toHaveLength(0);

    as.onEvent('tool.call.started', {
      toolCallId: 'call-late',
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'coder', prompt: '迟到绑定' },
    });
    await flushHistorySeed();

    const cards = upserts(events).filter((e) => e.toolCallId === 'call-late');
    expect(cards.some((e) => e.content?.subagent?.model === 'late-model')).toBe(true);
    expect(cards.some((e) => e.content?.subagent?.transcriptIds?.includes('agent-9'))).toBe(true);
    // 同一张父卡（不重复开 subagent:<id> 卡）。
    expect(cards.every((e) => e.toolCallId === 'call-late')).toBe(true);
    expect(upserts(events).some((e) => e.toolCallId.startsWith('subagent:'))).toBe(false);
    await adapter.dispose();
  });

  it('终态帧先于父卡：补挂后一次收口，最终状态是 completed（不停在 in_progress）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onWsMessage(
      taskFrame({
        task_id: 'agent-done',
        child_agent_id: 'agent-7',
        parent_tool_call_id: 'call-done',
        status: 'ended',
        outcome: 'completed',
        result_summary: '先完成再出现',
      }),
    );
    expect(upserts(events)).toHaveLength(0);

    as.onEvent('tool.call.started', {
      toolCallId: 'call-done',
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'coder', prompt: '先完成再出现' },
    });
    await flushHistorySeed();

    const cards = upserts(events).filter((e) => e.toolCallId === 'call-done');
    expect(cards.at(-1)?.status).toBe('completed');
    expect(cards.at(-1)?.content?.text).toBe('先完成再出现');
    expect(cards.filter((e) => e.status === 'completed')).toHaveLength(1);
    await adapter.dispose();
  });

  it('ended 的 outcome 被脱敏/缺失：按已声明终态收口 completed，不虚报失败也不落审计', async () => {
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, events } = makeEventAdapter();
      as.onEvent('tool.call.started', {
        toolCallId: 'call-agent-parent',
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: '研究协议' },
      });
      as.onWsMessage(taskFrame());
      // 录制脱敏后 outcome 是 `<text:length=9>`（回放夹具的真实形状）。
      as.onWsMessage(taskFrame({ status: 'ended', outcome: '<text:length=9>' }));
      const terminal = upserts(events)
        .filter((e) => e.toolCallId === 'call-agent-parent')
        .at(-1);
      expect(terminal?.status).toBe('completed');
      expect(spy.mock.calls.some((c) => c[1] === 'protocol-mismatch')).toBe(false);
      await adapter.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['failed', 'failed'],
    ['timed_out', 'failed'],
    ['killed', 'canceled'],
    ['lost', 'failed'],
  ] as const)(
    'ended outcome=%s → 卡状态 %s（真实分类不被「不可读按 completed」兜底吞掉）',
    async (outcome, expectedStatus) => {
      const { adapter, as, events } = makeEventAdapter();
      const toolCallId = `call-${outcome}`;
      as.onEvent('tool.call.started', {
        toolCallId,
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: '终态分类' },
      });
      as.onWsMessage(
        taskFrame({
          task_id: `agent-${outcome}`,
          child_agent_id: `agent-${outcome}`,
          parent_tool_call_id: toolCallId,
          status: 'ended',
          outcome,
        }),
      );
      const terminal = upserts(events).filter((e) => e.toolCallId === toolCallId).at(-1);
      expect(terminal?.status).toBe(expectedStatus);
      await adapter.dispose();
    },
  );

  it('ended 的新枚举 outcome：仍收终态（不虚报失败），但落协议审计作为漂移信号', async () => {
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, events } = makeEventAdapter();
      as.onEvent('tool.call.started', {
        toolCallId: 'call-new-outcome',
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: '新枚举' },
      });
      as.onWsMessage(
        taskFrame({
          task_id: 'agent-new',
          child_agent_id: 'agent-new',
          parent_tool_call_id: 'call-new-outcome',
          status: 'ended',
          outcome: 'new_engine_state',
        }),
      );
      const terminal = upserts(events)
        .filter((e) => e.toolCallId === 'call-new-outcome')
        .at(-1);
      expect(terminal?.status).toBe('completed');
      expect(spy.mock.calls.some((c) => c[1] === 'protocol-mismatch')).toBe(true);
      await adapter.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  it('task 帧不再进 unknown-event 审计（transcript 线无 task.upsert，它已是已知实体帧）', async () => {
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as } = makeEventAdapter();
      as.onWsMessage(taskFrame());
      as.onWsMessage(taskFrame({ kind: 'shell', task_id: 'bash-1', child_agent_id: undefined }));
      expect(spy.mock.calls.filter((c) => c[1] === 'unknown-event')).toHaveLength(0);
      await adapter.dispose();
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- 后台任务挂起账本

/**
 * 后台任务挂起账本（background.task.* 精确链路）回归锚点 —— ① started/terminated
 * 计数与 background.status 快照发射（terminated 带 info.description 作 title）；
 * ② terminated 下溢补偿（alive 已为 0 不减、不变负，pending 照加）；③ turn.ended
 * 各发射点带 backgroundPending 快照；④ 引擎自发回合（bgTurn / compact 同族）开始
 * 消费 pendingCont（护 0）；⑤ 30s 无人认领兜底清零 + timeout 事件（fake timers）；
 * ⑥ kimi-code 2.5.0 起不再有 legacy 游标 ack；账本只在 server 换代时由
 * `drainLedgerForGeneration` 归零，普通重连保留计数。
 */
type BgInternals = EventInternals & {
  drainLedgerForGeneration(): void;
  onWsMessage(msg: Json): void;
  towerMembers: Map<string, boolean>;
};

function makeBgAdapter(): { adapter: KimiKapAdapter; as: BgInternals; events: EngineEvent[] } {
  const { adapter, events } = makeAdapter();
  return { adapter, as: adapter as unknown as BgInternals, events };
}

const bgStatuses = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

/** rail 台账明细帧（与计数账本互不推导，见契约 502/506）。 */
const detailUpserts = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> => e.type === 'background.task.upsert',
  );
const detailSettles = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.settled' }> => e.type === 'background.task.settled',
  );
const detailResets = (events: EngineEvent[]) => events.filter((e) => e.type === 'background.task.reset');

const turnEnds = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');

/** KAP 载荷 { info: TaskInfo }（kimi-code taskInfoSchema 核实字段名）。 */
const taskInfo = { taskId: 't-1', description: '跑测试', status: 'running', kind: 'process', startedAt: 1, endedAt: null };

describe('KimiKapAdapter 后台任务挂起账本（background.task.*）', () => {
  it('started/terminated：计数快照随每次变化发射，terminated 带任务 title', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.started', { info: taskInfo });
    as.onEvent('background.task.started', { info: { ...taskInfo, taskId: 't-2' } });
    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
    const seq = bgStatuses(events);
    expect(seq.map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['started', 2, 0],
      // 引擎事实：所有 detached 任务（含后台 Bash）终态后都会自起接续回合 → pending+1。
      ['terminated', 1, 1],
    ]);
    expect(seq[2]?.title).toBe('跑测试');
    await adapter.dispose();
  });

  it('塔 worker：spawned 立即入账，task.started 按 agentId 去重，重复终态不双计', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const info = {
      ...taskInfo,
      taskId: 'agent-task-4',
      kind: 'agent',
      agentId: 'agent-4',
      subagentType: 'tower-worker',
      description: 'M4 review: feat/pi-core',
    };
    as.onEvent('subagent.spawned', {
      subagentId: 'agent-4',
      subagentName: 'tower-worker',
      parentToolCallId: 'tc-tower-spawn',
      runInBackground: true,
      description: 'M4 review: feat/pi-core',
    });
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);
    expect(adapter.towerRunningCount()).toBe(1);
    expect(upserts(events).find((e) => e.toolCallId === 'subagent:agent-4')?.content?.subagent?.agentType).toBe(
      'tower-worker',
    );

    as.onEvent('background.task.started', { info });
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);

    as.onEvent('subagent.completed', { subagentId: 'agent-4', resultSummary: '审查完成' });
    expect(as.towerMembers.get('agent-4')).toBe(false);
    expect(adapter.towerRunningCount()).toBe(0);
    as.onEvent('background.task.terminated', { info: { ...info, status: 'completed', endedAt: 2 } });
    as.onEvent('background.task.terminated', { info: { ...info, status: 'completed', endedAt: 2 } });
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 1],
    ]);
    await adapter.dispose();
  });

  it('塔 worker：task.started 先到也不与 spawned 双计；未知孤儿终态仍保留下溢补偿', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const info = {
      ...taskInfo,
      taskId: 'agent-task-5',
      kind: 'agent',
      agentId: 'agent-5',
      subagentType: 'tower-worker',
    };
    as.onEvent('background.task.started', { info });
    as.onEvent('subagent.spawned', {
      subagentId: 'agent-5',
      subagentName: 'tower-worker',
      parentToolCallId: 'tc-tower-spawn',
      runInBackground: true,
    });
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);

    as.onEvent('background.task.terminated', {
      info: { ...info, taskId: 'agent-orphan', agentId: 'agent-orphan', status: 'completed', endedAt: 2 },
    });
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    await adapter.dispose();
  });

  it('塔 worker：started/terminated 均先于 spawned 时按旧任务回放忽略，不重新起账', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const info = {
      ...taskInfo,
      taskId: 'agent-task-late-card',
      kind: 'agent',
      agentId: 'agent-late-card',
      subagentType: 'tower-worker',
    };
    as.onEvent('background.task.started', { info });
    as.onEvent('background.task.terminated', { info: { ...info, status: 'completed', endedAt: 2 } });
    const statusCount = bgStatuses(events).length;
    const cardCount = upserts(events).length;

    as.onEvent('subagent.spawned', {
      subagentId: 'agent-late-card',
      subagentName: 'tower-worker',
      parentToolCallId: 'tc-late-card',
      runInBackground: true,
    });
    expect(bgStatuses(events)).toHaveLength(statusCount);
    expect(upserts(events)).toHaveLength(cardCount);
    expect(adapter.towerRunningCount()).toBe(0);
    await adapter.dispose();
  });

  it('塔 worker：同一 agent 复跑使用新执行 key，不被上一代 tombstone 吞掉', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const spawn = (parentToolCallId: string): void => {
      as.onEvent('subagent.spawned', {
        subagentId: 'agent-resume',
        subagentName: 'tower-worker',
        parentToolCallId,
        runInBackground: true,
      });
    };
    const info = (taskId: string): Json => ({
      ...taskInfo,
      taskId,
      kind: 'agent',
      agentId: 'agent-resume',
      subagentType: 'tower-worker',
    });
    spawn('tc-run-1');
    as.onEvent('background.task.started', { info: info('task-run-1') });
    as.onEvent('background.task.terminated', { info: { ...info('task-run-1'), status: 'completed', endedAt: 2 } });

    spawn('tc-run-2');
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1, pending: 1 });
    as.onEvent('background.task.started', { info: info('task-run-2') });
    expect(bgStatuses(events).filter((e) => e.change === 'started')).toHaveLength(2);
    as.onEvent('background.task.terminated', { info: { ...info('task-run-2'), status: 'completed', endedAt: 3 } });
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 2 });
    await adapter.dispose();
  });

  it('塔 worker：spawn 后启动失败必须撤销提前入账并收卡，不留假后台', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-tower-failed', name: 'TowerSpawn' });
    as.onEvent('subagent.spawned', {
      subagentId: 'agent-6',
      subagentName: 'tower-worker',
      parentToolCallId: 'tc-tower-failed',
      runInBackground: true,
      description: 'M6 worker: failed launch',
    });
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1, pending: 0 });

    as.onEvent('tool.result', { toolCallId: 'tc-tower-failed', isError: true, output: 'tower spawn failed: no slot' });
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(as.towerMembers.get('agent-6')).toBe(false);
    expect(upserts(events).filter((e) => e.toolCallId === 'subagent:agent-6').at(-1)?.status).toBe('canceled');
    await adapter.dispose();
  });

  it('塔 worker：失败 result 先于 spawned 也不复活后台、成员或回执登记', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const spawned = (): void => {
      as.onEvent('subagent.spawned', {
        subagentId: 'agent-reverse-failed',
        subagentName: 'tower-worker',
        parentToolCallId: 'tc-reverse-failed',
        runInBackground: true,
      });
    };
    as.onEvent('tool.call.started', { toolCallId: 'tc-reverse-failed', name: 'TowerSpawn' });
    as.onEvent('tool.result', { toolCallId: 'tc-reverse-failed', isError: true, output: 'tower spawn failed' });
    spawned();
    spawned();

    expect(bgStatuses(events)).toHaveLength(0);
    expect(as.towerMembers.get('agent-reverse-failed')).not.toBe(true);
    expect(upserts(events).filter((e) => e.toolCallId === 'subagent:agent-reverse-failed').at(-1)?.status).toBe('canceled');
    expect(
      (as as unknown as { bgReceiptToolCalls: Set<string> }).bgReceiptToolCalls.has('tc-reverse-failed'),
    ).toBe(false);
    await adapter.dispose();
  });

  it('塔 worker：同 parent 的 live/retired 重复 spawned 整帧忽略，不改卡、不丢终态结算', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const spawned = (): void => {
      as.onEvent('subagent.spawned', {
        subagentId: 'agent-replay',
        subagentName: 'tower-worker',
        parentToolCallId: 'tc-replay',
        runInBackground: true,
      });
    };
    const info = {
      ...taskInfo,
      taskId: 'task-replay',
      kind: 'agent',
      agentId: 'agent-replay',
      subagentType: 'tower-worker',
    };
    spawned();
    as.onEvent('background.task.started', { info });
    as.onEvent('subagent.completed', { subagentId: 'agent-replay', resultSummary: '完成' });

    const beforeLiveReplay = upserts(events).length;
    spawned();
    expect(upserts(events)).toHaveLength(beforeLiveReplay);
    expect(as.towerMembers.get('agent-replay')).toBe(false);

    as.onEvent('background.task.terminated', { info: { ...info, status: 'completed', endedAt: 2 } });
    const beforeRetiredReplay = upserts(events).length;
    spawned();
    expect(upserts(events)).toHaveLength(beforeRetiredReplay);
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 1],
    ]);
    expect(upserts(events).filter((e) => e.toolCallId === 'subagent:agent-replay').at(-1)?.status).toBe('completed');
    await adapter.dispose();
  });

  it('terminated 下溢补偿：alive 已为 0 不减（不变负），pending 照加', async () => {
    const { adapter, as, events } = makeBgAdapter();
    // 无对应 started 的 terminated（引擎重启遗留幽灵任务）；所有 detached 任务的终态
    // 都会让引擎自起接续回合（taskService.fireTerminalEffects → loop.notify turnScoped:false），
    // 故 pending 必须 +1。
    as.onEvent('background.task.terminated', {
      info: { ...taskInfo, kind: 'agent', status: 'completed', endedAt: 2 },
    });
    const seq = bgStatuses(events);
    expect(seq.map((e) => [e.change, e.alive, e.pending])).toEqual([['terminated', 0, 1]]);
    await adapter.dispose();
  });

  it('rail 明细：后台 shell 的 started/terminated 双向镜像（标题/类型/终态），计数口径不变', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.started', { info: taskInfo });
    const ups = detailUpserts(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.task).toMatchObject({
      id: 'kimi:t-1',
      engine: 'kimi',
      kind: 'shell',
      status: 'running',
      title: '跑测试',
      cancellable: false,
      tracking: 'live',
      source: 'engine',
    });
    // 明细不得改变计数（同一条事件两个消费面，口径互不推导 —— 契约 502）。
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);

    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'killed', endedAt: 2 } });
    expect(detailSettles(events).map((e) => [e.taskId, e.status])).toEqual([['kimi:t-1', 'canceled']]);
    // 引擎事实：所有 detached 任务终态后都会自起接续回合 → pending+1（含后台 Bash）。
    expect(bgStatuses(events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 1],
    ]);
    await adapter.dispose();
  });

  it('rail 明细：subagent 任务按子代理归档并带工具调用锚点；重复 started 不重复上报', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const info = {
      ...taskInfo,
      taskId: 'agent-9',
      kind: 'agent',
      subagentType: 'explorer',
      parentToolCallId: 'tc-9',
    };
    as.onEvent('background.task.started', { info });
    as.onEvent('background.task.started', { info });
    const ups = detailUpserts(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.task).toMatchObject({
      id: 'kimi:agent-9',
      kind: 'subagent',
      link: { toolCallId: 'tc-9' },
      detail: { agentType: 'explorer' },
    });
    await adapter.dispose();
  });

  it('rail 明细：孤儿终态不造明细；塔任务不镜像（专属 rail 去重）', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.terminated', { info: { ...taskInfo, taskId: 'bash-ghost', status: 'completed' } });
    expect(detailSettles(events)).toHaveLength(0);

    const tower = { ...taskInfo, taskId: 'agent-t1', kind: 'agent', agentId: 'a-t1', subagentType: 'tower-worker' };
    as.onEvent('background.task.started', { info: tower });
    as.onEvent('background.task.terminated', { info: { ...tower, status: 'completed', endedAt: 2 } });
    expect(detailUpserts(events)).toHaveLength(0);
    expect(detailSettles(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('rail 明细：换代 reset 同批清空；无明细时不发空 reset', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.drainLedgerForGeneration();
    expect(detailResets(events)).toHaveLength(0);

    as.onEvent('background.task.started', { info: { ...taskInfo, taskId: 'bash-3' } });
    as.drainLedgerForGeneration();
    expect(detailResets(events)).toHaveLength(1);

    // reset 后迟到的终态不再结算（明细已随账本清空，不留幽灵可展开项）。
    as.onEvent('background.task.terminated', { info: { ...taskInfo, taskId: 'bash-3', status: 'completed' } });
    expect(detailSettles(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('存活任务未完结时自发回合 turn.ended 的 backgroundPending 为 true', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.started', { info: taskInfo });
    // 引擎自发回合（无 active/bgTurn）：主回合结束但后台任务仍存活。
    as.onEvent('turn.started', { turnId: 11 });
    as.onEvent('turn.ended', { turnId: 11, reason: 'completed' });
    const ends = turnEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('background');
    expect(ends[0]?.backgroundPending).toBe(true);
    await adapter.dispose();
  });

  it('无后台活动时自发回合 turn.ended 的 backgroundPending 为 false', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('turn.started', { turnId: 12 });
    as.onEvent('turn.ended', { turnId: 12, reason: 'completed' });
    expect(turnEnds(events)[0]?.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('引擎自发回合开始消费 pendingCont（护 0），接续后 turn.ended 不再挂起', async () => {
    const { adapter, as, events } = makeBgAdapter();
    const agentInfo = { ...taskInfo, kind: 'agent' };
    as.onEvent('background.task.started', { info: agentInfo });
    as.onEvent('background.task.terminated', { info: { ...agentInfo, status: 'completed', endedAt: 2 } });
    // alive=0 / pending=1 → 自发回合（结果接续）开始即认领。
    as.onEvent('turn.started', { turnId: 21 });
    as.onEvent('turn.ended', { turnId: 21, reason: 'completed' });
    expect(turnEnds(events)[0]?.backgroundPending).toBe(false);
    // 再自起一回合：pending 已为 0，护 0 不变负 —— 之后新 terminated 计 1 即为证。
    as.onEvent('turn.started', { turnId: 22 });
    as.onEvent('turn.ended', { turnId: 22, reason: 'completed' });
    as.onEvent('background.task.terminated', {
      info: { ...agentInfo, taskId: 't-9', status: 'completed', endedAt: 3 },
    });
    expect(bgStatuses(events).at(-1)?.pending).toBe(1);
    await adapter.dispose();
  });

  it('★ 回归：旧 active 收尾窗口内续跑仍开新回合并保持 running，旧 prompt 不再覆盖为 idle', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'msg-old' })));
    const first = adapter.prompt('hello');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(as.active?.promptId).toBe('msg-old');

    as.onEvent('turn.started', { agentId: 'main', turnId: 0, localTurn: 1, promptId: 'msg-old' });
    as.onEvent('background.task.started', { info: taskInfo });
    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
    // 真机时序：续跑 turn.started 先于旧 prompt 的 finally（旧 active 仍在）。
    as.onEvent('turn.started', { agentId: 'main', turnId: 1, localTurn: 2, promptId: 'task:bg-1' });
    as.onEvent('assistant.delta', { agentId: 'main', turnId: 1, delta: 'continued text' });
    as.active?.resolve('completed');
    await first;

    expect(events.filter((event) => event.type === 'turn.started').map((event) => event.turnId)).toEqual([1, 2]);
    expect(events.find((event) => event.type === 'text.delta')?.turnId).toBe(2);
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('running');
    expect(bgStatuses(events).at(-1)?.pending).toBe(0);

    as.onEvent('turn.ended', { agentId: 'main', turnId: 1, reason: 'completed' });
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('★ 回归：续跑回合在旧 prompt finally 恢复前已收尾切 idle → finally 不再重复发第二个 idle', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'msg-steer-race' })));
    const first = adapter.prompt('hello');
    await new Promise((resolve) => setTimeout(resolve, 0));

    as.onEvent('turn.started', { agentId: 'main', turnId: 0, localTurn: 1, promptId: 'msg-steer-race' });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 0, localTurn: 1, reason: 'interrupted' });
    as.onEvent('turn.started', { agentId: 'main', turnId: 1, localTurn: 2, promptId: 'steer-cont' });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 1, localTurn: 2, reason: 'completed' });
    await first;

    const idles = events.filter((event) => event.type === 'session.status' && event.status === 'idle');
    expect(idles).toHaveLength(1);
    await adapter.dispose();
  });

  it('★ 回归：重叠 prompt 与续跑的 step usage 按 localTurn 独立结算', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'msg-usage' })));
    const first = adapter.prompt('hello');
    await new Promise((resolve) => setTimeout(resolve, 0));
    as.onEvent('turn.started', { agentId: 'main', turnId: 0, localTurn: 1, promptId: 'msg-usage' });
    as.onEvent('turn.step.completed', {
      agentId: 'main', turnId: 0, calls: 1,
      usage: { inputOther: 10, inputCacheRead: 2, inputCacheCreation: 3, output: 4 },
    });
    as.onEvent('background.task.started', { info: taskInfo });
    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
    as.onEvent('turn.started', { agentId: 'main', turnId: 1, localTurn: 2, promptId: 'task:bg-usage' });
    as.onEvent('turn.step.completed', {
      agentId: 'main', turnId: 1, calls: 1,
      usage: { inputOther: 100, inputCacheRead: 20, inputCacheCreation: 30, output: 40 },
    });
    as.onEvent('error', { message: 'continuation error belongs to the newest open turn' });
    as.active?.resolve('completed');
    await first;

    const firstEnd = turnEnds(events).find((event) => event.turnId === 1);
    expect(firstEnd?.usage).toMatchObject({ inputTokens: 15, cachedInputTokens: 2, outputTokens: 4, apiCalls: 1 });
    expect(errorEvents(events).at(-1)?.turnId).toBe(2);
    expect(adapter.snapshotInFlightUsage()).toMatchObject({ inputTokens: 150, cachedInputTokens: 20, outputTokens: 40 });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 1, reason: 'completed' });
    expect(turnEnds(events).find((event) => event.turnId === 2)?.usage).toMatchObject({
      inputTokens: 150, cachedInputTokens: 20, outputTokens: 40, apiCalls: 1,
    });
    await adapter.dispose();
  });

  it('★ 回归：多个续跑与 compact 分槽，收尾只影响自己的回合并保持其余回合 running', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('turn.started', { agentId: 'main', turnId: 1, localTurn: 1 });
    as.onEvent('turn.started', { agentId: 'main', turnId: 2, localTurn: 2 });
    as.onEvent('assistant.delta', { agentId: 'main', turnId: 2, localTurn: 2, delta: 'second' });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 1, localTurn: 1 });
    expect(events.filter((event) => event.type === 'text.delta').at(-1)?.turnId).toBe(2);
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('running');
    as.onEvent('turn.ended', { agentId: 'main', turnId: 2, localTurn: 2 });
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('idle');

    as.onEvent('compaction.started', {});
    const compactTurn = 3;
    as.onEvent('turn.started', { agentId: 'main', turnId: 3, localTurn: compactTurn + 1 });
    as.onEvent('compaction.completed', { result: { tokensBefore: 100, tokensAfter: 50 } });
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('running');
    as.onEvent('assistant.delta', { agentId: 'main', turnId: 3, localTurn: compactTurn + 1, delta: 'after compact' });
    expect(events.filter((event) => event.type === 'text.delta').at(-1)?.turnId).toBe(compactTurn + 1);
    as.onEvent('turn.ended', { localTurn: compactTurn + 1, reason: 'completed' });
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('compact 合成回合同属自发族：开始即消费 pendingCont，收尾不再挂起', async () => {
    const { adapter, as, events } = makeBgAdapter();
    // 任何 detached 任务终态都会开 pending；compaction 认领的是这唯一的接续账。
    as.onEvent('background.task.terminated', {
      info: { ...taskInfo, kind: 'agent', status: 'completed', endedAt: 2 },
    });
    as.onEvent('compaction.started', {});
    as.onEvent('compaction.completed', { result: { tokensBefore: 1000, tokensAfter: 500 } });
    const ends = turnEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.backgroundKind).toBe('compact');
    expect(ends[0]?.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('pendingCont 30s 无人认领 → 清零 + log + timeout 事件（幂等）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeBgAdapter();
      // pending 通道对所有 detached 任务开放（终态后引擎都会自起接续回合）。
      as.onEvent('background.task.terminated', {
        info: { ...taskInfo, kind: 'agent', status: 'completed', endedAt: 2 },
      });
      expect(bgStatuses(events).at(-1)?.pending).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      const seq = bgStatuses(events);
      expect(seq.at(-1)).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
      // 已清零：继续推进不再重复发射。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bgStatuses(events)).toHaveLength(2);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('30s 内被认领（pending 归 0）→ 兜底定时器到点不动作', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeBgAdapter();
      // pending 通道对所有 detached 任务开放（终态后引擎都会自起接续回合）。
      as.onEvent('background.task.terminated', {
        info: { ...taskInfo, kind: 'agent', status: 'completed', endedAt: 2 },
      });
      as.onEvent('turn.started', { turnId: 31 }); // 自发回合认领，pending 1→0，定时器拆除
      as.onEvent('turn.ended', { turnId: 31, reason: 'completed' });
      await vi.advanceTimersByTimeAsync(60_000);
      // 认领到 0 必须广播 reset 清远端镜像；定时器到点不再补 timeout。
      expect(bgStatuses(events).map((e) => e.change)).toEqual(['terminated', 'reset']);
      expect(bgStatuses(events).at(-1)).toMatchObject({ alive: 0, pending: 0 });
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('换代 drain 归零账本并广播 reset 自愈', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.started', { info: taskInfo });
    as.drainLedgerForGeneration();
    const seq = bgStatuses(events);
    expect(seq.at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 等待卡标题换名

describe('KimiKapAdapter 后台任务等待卡（标题改名 + bgWait 标记）', () => {
  it('background.task.started 登记的 description → 等待卡标题换成任务名', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.started', {
      info: { taskId: 'bash-380iv3f2', description: '跑 WorktreeMergeSheet 测试', status: 'running', kind: 'process' },
    });
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-wait',
      name: 'TaskOutput',
      description: 'Waiting up to 300s for task bash-380iv3f2',
    });
    const wait = upserts(events).find((e) => e.toolCallId === 'tc-wait');
    expect(wait?.title).toBe('等待后台任务：跑 WorktreeMergeSheet 测试');
    // 等待卡标记：这张卡是「等」不是子代理，渲染层据此换沙漏图标。
    expect(wait?.content?.bgWait).toBe(true);
    await adapter.dispose();
  });

  it('回执 description 段配对（agent 任务）→ 等待卡标题换成任务名', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-bg', name: 'Agent', display: agentCallDisplay });
    as.onEvent('tool.result', {
      toolCallId: 'tc-bg',
      output: 'task_id: agent-7eix8jua\nstatus: running\ndescription: 研读 worktree 设计\nnext_step: do not wait.',
    });
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-wait',
      name: 'TaskOutput',
      description: 'Waiting up to 600s for task agent-7eix8jua',
    });
    const wait = upserts(events).find((e) => e.toolCallId === 'tc-wait');
    expect(wait?.title).toBe('等待后台任务：研读 worktree 设计');
    await adapter.dispose();
  });

  it('回执无 description 段 → 回退发起卡标题（命令行）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-sh',
      name: 'Bash',
      display: { kind: 'command', command: 'npm run test -- WorktreeMergeSheet' },
    });
    as.onEvent('tool.result', { toolCallId: 'tc-sh', output: 'task_id: bash-k9nwwvcw\nstatus: running' });
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-wait',
      name: 'TaskOutput',
      description: 'Waiting up to 600s for task bash-k9nwwvcw',
    });
    const wait = upserts(events).find((e) => e.toolCallId === 'tc-wait');
    expect(wait?.title).toBe('等待后台任务：npm run test -- WorktreeMergeSheet');
    await adapter.dispose();
  });

  it('未登记的 task id → 标题保持原样，但仍打等待卡标记', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-wait',
      name: 'TaskOutput',
      description: 'Waiting up to 300s for task bash-unknown9',
    });
    const wait = upserts(events).find((e) => e.toolCallId === 'tc-wait');
    expect(wait?.title).toBe('Waiting up to 300s for task bash-unknown9');
    // 改名失败只是拿不到可读名，不影响「这是一张等待卡」的判定。
    expect(wait?.content?.bgWait).toBe(true);
    await adapter.dispose();
  });

  it('普通工具卡与子代理卡不打等待标（沙漏只属于等待卡）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', { toolCallId: 'tc-sh', name: 'Bash', display: { kind: 'command', command: 'npm test' } });
    as.onEvent('tool.call.started', { toolCallId: 'tc-agent', name: 'Agent', display: agentCallDisplay });
    const sh = upserts(events).find((e) => e.toolCallId === 'tc-sh');
    const agent = upserts(events).find((e) => e.toolCallId === 'tc-agent');
    expect(sh).toBeTruthy(); // 先确认卡确实产生了，再断言没打标 —— 否则「没产出」也会假绿
    expect(agent).toBeTruthy();
    expect(sh?.content?.bgWait).toBeUndefined();
    expect(agent?.content?.bgWait).toBeUndefined();
    await adapter.dispose();
  });

  it('命令卡标题（display.command）过展示清洗：剥 shell 包装', async () => {
    // KAP 的命令标题 = display.command（引擎给的整条命令行，Windows 上可能带 shell 包装）。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-cmd',
      name: 'Bash',
      display: { kind: 'command', command: '"C:\\pwsh.exe" -Command \'ls mobile && echo hi\'' },
    });
    const card = upserts(events).find((e) => e.toolCallId === 'tc-cmd');
    expect(card?.title).toBe('ls mobile && echo hi');
    // 原始命令行另存 content.command（展开区可查原文）。
    expect(card?.content?.command).toBe('"C:\\pwsh.exe" -Command \'ls mobile && echo hi\'');
    await adapter.dispose();
  });

  it('带 display 的工具即便描述撞上等待文案也不打标、不改名（文案碰撞边界）', async () => {
    // 真等待卡的判定附加「无 display 标题」：Bash 的命令行里出现同一句话，这张卡
    // 仍是普通命令卡（否则会被伪装成沙漏等待卡 + 标题被改写成「等待后台任务：…」）。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-collide',
      name: 'Bash',
      display: { kind: 'command', command: 'rg -n "Waiting up to 300s for task bash-abc" docs' },
    });
    const card = upserts(events).find((e) => e.toolCallId === 'tc-collide');
    expect(card).toBeTruthy();
    expect(card?.content?.bgWait).toBeUndefined();
    expect(card?.title).toBe('rg -n "Waiting up to 300s for task bash-abc" docs');
    await adapter.dispose();
  });
});
// ---------------------------------------------------------------- 子代理转录（尾沿节流 / 封顶）

/**
 * 子代理转录下发回归锚点 —— ① 正文续写走 300ms 尾沿节流：N 个 delta 只出
 * 常数级 upsert（根治「每次变化重发全文」的 O(n²) IPC / 落盘放大）；② text
 * 条目正文**不截断**（旧口径封顶 8KB 且「头 + … + 尾」截断，2026-09-23 去截断后
 * 逐字全量，且条目存增量、全文在收敛点物化一次）；③ 结构事件（工具卡）
 * 先冲刷在途尾条再落新条目，顺序与窗口内最新增量都不丢；④ 终态先冲刷尾条
 * 再收卡，收卡后 cancel 不得补发陈旧尾条。直调私有 onEvent + fake timers 驱动。
 */
const transcripts = (events: EngineEvent[]) =>
  upserts(events).flatMap((e) => e.content?.progress?.transcript ?? []);

describe('KimiKapAdapter 子代理转录下发（尾沿节流 + 封顶）', () => {
  it('1500 个 delta 只产生常数级下发，条目正文逐字全量（不截断）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeEventAdapter();
      as.onEvent('subagent.spawned', { subagentId: 'sa-1', subagentName: 'explore', description: '长文' });
      events.length = 0;
      for (let i = 0; i < 1500; i++) {
        as.onEvent('assistant.delta', { agentId: 'sa-1', delta: String(i % 10).repeat(20) });
        if (i % 50 === 49) await vi.advanceTimersByTimeAsync(300);
      }
      const text = transcripts(events).filter((e) => e.kind === 'text');
      // 逐 delta 直发的话是 1500 次；尾沿节流后是每窗口一条的量级。
      expect(text.length).toBeGreaterThan(1);
      expect(text.length).toBeLessThan(100);
      expect(text.every((e) => e.seq === 1)).toBe(true);
      const last = text.at(-1)!;
      // 1500 × 20 = 30000 字**逐字全量**（旧口径在 8KB 处截断并加省略号 —— 反向锚点：
      // 旧刀口复活即掉长度/掉尾部哨兵）。8KB 旧上限写进断言，防「上限被调小」式回归。
      expect(last.text!.length).toBe(1500 * 20);
      expect(last.text!.length).toBeGreaterThan(8 * 1024);
      expect(last.text).not.toContain('…');
      expect(last.text!.startsWith('0'.repeat(20))).toBe(true); // 头部保留
      expect(last.text!.endsWith('9'.repeat(20))).toBe(true); // 尾部保留（末条 delta）
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('结构事件（工具卡）先冲刷在途尾条再落新条目 —— 顺序与窗口内增量都不丢', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeEventAdapter();
      as.onEvent('subagent.spawned', { subagentId: 'sa-1', subagentName: 'explore', description: '任务' });
      events.length = 0;
      as.onEvent('assistant.delta', { agentId: 'sa-1', delta: '前半' }); // 窗口空：随建条目立发
      as.onEvent('assistant.delta', { agentId: 'sa-1', delta: '尾段' }); // 窗口内：挂起待节流
      as.onEvent('tool.call.started', { agentId: 'sa-1', toolCallId: 't-1', name: 'Read' });
      expect(transcripts(events).map((e) => [e.kind, e.seq, e.text])).toEqual([
        ['text', 1, '前半'],
        ['text', 1, '前半尾段'],
        ['tool_call', 2, 'Read'],
      ]);
      // 冲刷已拆掉悬挂定时器：推进后不得再补发陈旧尾条。
      await vi.advanceTimersByTimeAsync(600);
      expect(transcripts(events)).toHaveLength(3);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('终态：先冲刷在途尾条再收卡，收卡后不再补发', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeEventAdapter();
      as.onEvent('subagent.spawned', { subagentId: 'sa-1', subagentName: 'explore', description: '任务' });
      events.length = 0;
      as.onEvent('assistant.delta', { agentId: 'sa-1', delta: '前半' }); // 立发
      as.onEvent('assistant.delta', { agentId: 'sa-1', delta: '尾段' }); // 挂起
      as.onEvent('subagent.completed', { subagentId: 'sa-1', resultSummary: '摘要' });
      const idxFlush = events.findIndex(
        (e) => e.type === 'tool.upsert' && e.content?.progress?.transcript?.[0]?.text === '前半尾段',
      );
      const idxDone = events.findIndex((e) => e.type === 'tool.upsert' && e.status === 'completed');
      expect(idxFlush).toBeGreaterThanOrEqual(0);
      expect(idxFlush).toBeLessThan(idxDone); // 尾条在终态收卡之前落地
      const n = transcripts(events).length;
      await vi.advanceTimersByTimeAsync(600);
      expect(transcripts(events)).toHaveLength(n);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ------------------------------------------------------------- 回合用量口径

/**
 * KAP 用量路径回归锚点 —— **迁移前零覆盖**（`grep usage|apiCalls|inputTokens`
 * 在本文件此前全无命中），故这里先在**旧实现**上把口径钉死，再让提取物
 * （`src/main/engine/turnUsage.ts`）接入时对照等价。
 *
 * 钉住的四条：
 *  ① `turn.step.completed` 三桶折叠：`inputTokens = inputOther + inputCacheRead +
 *     inputCacheCreation`（KAP 的 input 三桶互斥，缓存单列），`cached` 只取 cacheRead，
 *     逐 step `calls + 1`；
 *  ② 子代理逐步 usage **并入同一回合账**（真实 API 成本）并记 `usageSteps`；
 *  ③ 终态 cumulative 兜底**防双计**：`usageSteps > 0` 时跳过；`== 0` 时并入
 *     （且 calls 不增 —— 终态 usage 不含调用次数）；
 *  ④ 非主 agent 且未登记子代理视图的 step 不污染主账（`fromMain` 门控）。
 */
describe('KimiKapAdapter 回合用量口径', () => {
  const endedUsage = (events: EngineEvent[]) =>
    events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended')?.usage;

  it('逐步 usage：三桶折叠进 inputTokens、cached 取 cacheRead、calls 逐 step +1', () => {
    const { adapter, as } = makeEventAdapter();
    as.onEvent('turn.step.completed', { usage: { inputOther: 100, inputCacheRead: 30, inputCacheCreation: 10, output: 20 } });
    as.onEvent('turn.step.completed', { usage: { inputOther: 50, output: 10 } });
    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap.inputTokens).toBe(190); // (100+30+10) + 50
    expect(snap.outputTokens).toBe(30);
    expect(snap.cachedInputTokens).toBe(30);
    expect(snap.apiCalls).toBe(2);
    void adapter.dispose();
  });

  it('自发回合 turn.ended 的 usage 与在途快照同口径（同一回合账，两条出口）', () => {
    const { adapter, as, events } = makeEventAdapter();
    // 自发回合开账即归零（`turn.started` 分支重置回合账）——增量的喂入必须在开账之后。
    as.onEvent('turn.started', { turnId: 7 });
    as.onEvent('turn.step.completed', { usage: { inputOther: 100, inputCacheRead: 30, inputCacheCreation: 10, output: 20 } });
    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap.inputTokens).toBe(140);
    as.onEvent('turn.ended', { turnId: 7 });
    const u = endedUsage(events);
    expect(u).toMatchObject({ inputTokens: snap.inputTokens, outputTokens: snap.outputTokens, apiCalls: snap.apiCalls });
    expect(u?.cachedInputTokens).toBe(snap.cachedInputTokens);
    void adapter.dispose();
  });

  it('子代理逐步 usage 并入同一回合账并记 usageSteps；终态 cumulative 跳过（防双计）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.api = async () => ({ turns: [], has_more: false });
    as.onEvent('turn.step.completed', { usage: { inputOther: 100, output: 10 } });
    as.onEvent('subagent.spawned', { subagentId: 'sa-1', subagentName: 'explore' });
    as.onEvent('turn.step.completed', { agentId: 'sa-1', usage: { inputOther: 40, inputCacheRead: 5, output: 8 } });
    // 终态再报整段 cumulative —— 已逐步入账，必须跳过，否则总量翻倍。
    as.onEvent('subagent.completed', { subagentId: 'sa-1', usage: { inputOther: 40, inputCacheRead: 5, output: 8 }, resultSummary: 'ok' });
    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap.inputTokens).toBe(145); // 100 + (40+5)
    expect(snap.outputTokens).toBe(18); // 10 + 8
    // calls：主 step 1 + 子代理 step 1；终态不补 —— 总计 2。
    expect(snap.apiCalls).toBe(2);
    const settledCard = events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
      .find((e) => e.toolCallId === 'subagent:sa-1' && e.status === 'completed');
    expect(settledCard?.content?.subagent?.stats).toEqual({ totalTokens: 53 });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const afterSeed = events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
      .filter((e) => e.toolCallId === 'subagent:sa-1')
      .at(-1);
    expect(afterSeed?.content?.subagent?.stats).toEqual({ totalTokens: 53, totalToolUseCount: 0 });
    void adapter.dispose();
  });

  it('迟到的子代理 step usage 仍归创建它的回合，不污染后续续跑', () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('turn.started', { agentId: 'main', turnId: 1, localTurn: 1 });
    as.onEvent('subagent.spawned', { subagentId: 'sa-late', subagentName: 'explore' });
    as.onEvent('turn.started', { agentId: 'main', turnId: 2, localTurn: 2 });
    as.onEvent('turn.step.completed', {
      agentId: 'sa-late', turnId: 1, calls: 1,
      usage: { inputOther: 40, inputCacheRead: 5, output: 8 },
    });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 2, localTurn: 2 });
    expect(turnEnds(events).find((event) => event.turnId === 2)?.usage).toBeUndefined();
    as.onEvent('turn.ended', { agentId: 'main', turnId: 1, localTurn: 1 });
    expect(turnEnds(events).find((event) => event.turnId === 1)?.usage).toMatchObject({
      inputTokens: 45, cachedInputTokens: 5, outputTokens: 8, apiCalls: 1,
    });
    void adapter.dispose();
  });

  it('★ 回归：父回合已结清后迟到的子代理 step usage 转入 takeBackgroundUsage，不新建孤儿回合账', () => {
    const { adapter, as } = makeBgAdapter();
    as.onEvent('turn.started', { agentId: 'main', turnId: 1, localTurn: 1 });
    as.onEvent('subagent.spawned', { subagentId: 'sa-post-settle', subagentName: 'explore' });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 1, localTurn: 1 });

    as.onEvent('turn.step.completed', {
      agentId: 'sa-post-settle', turnId: 1, calls: 1,
      usage: { inputOther: 60, inputCacheRead: 10, output: 12 },
    });

    expect(adapter.takeBackgroundUsage()).toMatchObject({
      inputTokens: 70, cachedInputTokens: 10, outputTokens: 12, apiCalls: 1,
    });
    expect(adapter.takeBackgroundUsage()).toBeUndefined();
    void adapter.dispose();
  });

  it('★ 子代理用量的模型来自 spawned 帧 → 回合账按模型分账（子代理模型在总计里有名有姓）', () => {
    const { adapter, as } = makeEventAdapter();
    as.onEvent('turn.step.completed', { usage: { inputOther: 100, output: 10 } });
    as.onEvent('subagent.spawned', { subagentId: 'sa-1', subagentName: 'explore', model: 'k3-256k[1M]' });
    as.onEvent('turn.step.completed', { agentId: 'sa-1', usage: { inputOther: 40, inputCacheRead: 5, output: 8 } });
    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap.inputTokens).toBe(145);
    // 只有子代理那笔带模型（主 agent 的 step 无模型名 → 由统计侧残差归行模型）
    expect(snap.byModel).toEqual([{ model: 'k3-256k[1M]', inputTokens: 45, outputTokens: 8, cachedInputTokens: 5, calls: 1 }]);
    void adapter.dispose();
  });

  it('★ 终态帧携 agentId 时仍要落卡：子代理流路由不得吞掉生命周期帧（用户报障回归）', () => {
    // 事故（2026-09-21 用户报障「kimi 收得到派发的任务，但看不到过程和结果」）：
    // `onEvent` 里子代理**流**路由排在生命周期 switch 之前，而终态帧同样携
    // `agentId`（= 子代理自己的 id = `subagents` 视图键）→ 被 `onSubagentStream`
    // 吞掉（它只认 delta/tool/step，其余静默 fall-through）→ 卡永远 in_progress、
    // 「结果摘要」永远不落。实测：子代理其实跑完了，交付摘要就在转录最后一条。
    // 前台/归并子代理看不出这个洞（终态文本另由父工具的 tool.result 落卡）。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('subagent.spawned', {
      subagentId: 'agent-9', subagentName: 'coder', description: '实现 messageOps', runInBackground: true, parentToolCallId: 'tool-p',
    });
    // 子代理自身的流帧（携 agentId = 视图键）——终态帧就是同一形态
    as.onEvent('assistant.delta', { agentId: 'agent-9', delta: '干活中' });
    as.onEvent('subagent.completed', { agentId: 'agent-9', subagentId: 'agent-9', resultSummary: '交付完成：新增两个文件' });
    const cards = upserts(events).filter((e) => e.toolCallId === 'subagent:agent-9');
    const last = cards[cards.length - 1];
    expect(last?.status).toBe('completed');
    expect(last?.content?.text).toContain('交付完成');
    void adapter.dispose();
  });

  it('★ 挂起帧同因：`subagent.suspended` 也要落到卡上（此前同样被流分支吞掉）', () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('subagent.spawned', { subagentId: 'agent-8', subagentName: 'explore', runInBackground: true, parentToolCallId: 'tool-q' });
    as.onEvent('assistant.delta', { agentId: 'agent-8', delta: 'x' });
    as.onEvent('subagent.suspended', { agentId: 'agent-8', subagentId: 'agent-8', reason: '等待审批' });
    const line = upserts(events)
      .filter((e) => e.toolCallId === 'subagent:agent-8')
      .map((e) => String(e.content?.progress?.line ?? ''))
      .join('|');
    expect(line).toContain('已挂起');
    void adapter.dispose();
  });

  it('被停止子代理的半截正文保留在转录中，卡按 canceled 而非 completed 收尾', () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('subagent.spawned', { subagentId: 'agent-partial', subagentName: 'coder', runInBackground: true });
    as.onEvent('assistant.delta', { agentId: 'agent-partial', delta: '尚未完成且未验证的半截方案' });
    as.onEvent('subagent.cancelled', { subagentId: 'agent-partial' });
    const cards = upserts(events).filter((e) => e.toolCallId === 'subagent:agent-partial');
    expect(cards.at(-1)?.status).toBe('canceled');
    expect(cards.at(-1)?.content?.receipt).toBe(false);
    expect(transcripts(events).map((entry) => String(entry.text ?? '')).join('|')).toContain('尚未完成且未验证的半截方案');
    void adapter.dispose();
  });

  it('子代理无逐步 usage 时终态 cumulative 兜底并入（calls 仍不增）', () => {
    const { adapter, as } = makeEventAdapter();
    as.onEvent('subagent.spawned', { subagentId: 'sa-1', subagentName: 'explore' });
    as.onEvent('subagent.completed', { subagentId: 'sa-1', usage: { inputOther: 40, inputCacheRead: 5, output: 8 }, resultSummary: 'ok' });
    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap.inputTokens).toBe(45);
    expect(snap.outputTokens).toBe(8);
    expect(snap.cachedInputTokens).toBe(5);
    expect(snap.apiCalls).toBe(0);
    void adapter.dispose();
  });

  it('未登记子代理视图的非主 agent step 不污染主账', () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main-1'; // 主 agent 已锚定，agentId 不同的即非主流
    as.onEvent('turn.step.completed', { agentId: 'ghost', usage: { inputOther: 999, output: 999 } });
    expect(adapter.snapshotInFlightUsage()).toBeNull();
    void adapter.dispose();
  });

  it('context 帧 + step 步级测量：subscribe 首帧 used=0 只记窗口不冲种子，步级完成即时推 usage.update 并写入 turn.ended.contextUsed，尾随同值 context 帧去重', () => {
    const { adapter, as, events } = makeEventAdapter();
    const usageUpdates = () =>
      events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update');

    // ① subscribe_v2 首包：context_tokens=0 只记窗口上限，不向外发 used=0（防冲掉交接种子 branchSeedTokens）
    as.onWsMessage({
      type: 'context',
      session_id: 'sess-1',
      agent_id: 'main',
      context_tokens: 0,
      max_context_tokens: 1_048_576,
    });
    expect(usageUpdates()).toEqual([]);

    // ② 回合启动后引擎推首帧入站占用（used > 0）→ 立即发 usage.update
    as.onEvent('turn.started', { turnId: 9 });
    as.onWsMessage({
      type: 'context',
      session_id: 'sess-1',
      agent_id: 'main',
      context_tokens: 15,
      max_context_tokens: 1_048_576,
    });
    expect(usageUpdates().map((u) => [u.used, u.size])).toEqual([[15, 1_048_576]]);

    // ③ 子代理的扁平 usage 帧（agent_id !== 'main'）绝不污染主会话占用环
    as.onWsMessage({
      type: 'context',
      session_id: 'sess-1',
      agent_id: 'agent-0',
      context_tokens: 15_708,
      max_context_tokens: 1_048_576,
    });
    expect(usageUpdates().map((u) => [u.used, u.size])).toEqual([[15, 1_048_576]]);

    // ④ 主代理 step 完成（wire 上先于 prompt.completed / turn.ended 到达）：立即推进上下文水位
    as.onEvent('turn.step.completed', {
      usage: { inputOther: 19_519, inputCacheRead: 1_408, inputCacheCreation: 0, output: 4 },
    });
    expect(usageUpdates().map((u) => [u.used, u.size])).toEqual([
      [15, 1_048_576],
      [20_931, 1_048_576],
    ]);

    // ⑤ 回合结束时 turn.ended.usage 携带最新 contextUsed / contextMax
    as.onEvent('turn.ended', { turnId: 9 });
    expect(endedUsage(events)).toMatchObject({
      inputTokens: 20_927,
      outputTokens: 4,
      cachedInputTokens: 1_408,
      contextUsed: 20_931,
      contextMax: 1_048_576,
    });

    // ⑥ 尾随到达的同值 context 帧去重，不重复发射
    as.onWsMessage({
      type: 'context',
      session_id: 'sess-1',
      agent_id: 'main',
      context_tokens: 20_931,
      max_context_tokens: 1_048_576,
    });
    expect(usageUpdates()).toHaveLength(2);
    void adapter.dispose();
  });

  it('compaction.completed：凭 tokensAfter 与已知窗口直接回灌 usage.update', () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onWsMessage({
      type: 'context',
      session_id: 'sess-1',
      agent_id: 'main',
      context_tokens: 320_000,
      max_context_tokens: 1_048_576,
    });
    as.onEvent('compaction.started', {});
    as.onEvent('compaction.completed', { result: { tokensBefore: 320_000, tokensAfter: 42_000 } });
    const updates = events.filter(
      (e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update',
    );
    expect(updates.map((u) => [u.used, u.size])).toEqual([
      [320_000, 1_048_576],
      [42_000, 1_048_576],
    ]);
    void adapter.dispose();
  });
});

/**
 * plan_review 在无人值守（赛马）下的计划全文去向 —— 批准即撤卡，而计划全文
 * **只存在于这张卡上**（displayBody 的 d.plan）：交互会话靠卡片持久在流内可读，
 * 无人值守不出卡，不投 plan.document 就等于把整份方案丢掉。而 plan.document
 * 是 SessionManager.transcript 取赛马产物的通道 —— 丢了会重演 2026-09-25
 * 「方案交卷了、赛马报未产出内容」（codex/opencode 同型事故）。
 */
describe('KimiKapAdapter plan_review 计划全文（无人值守）', () => {
  const PLAN = '# 移动端定位修复方案\n\n## 结论\n引入定位事务。';
  const planItem = {
    approval_id: 'ap-1',
    tool_name: 'ExitPlanMode',
    action: 'plan_review',
    tool_input_display: { kind: 'plan_review', plan: PLAN },
  };

  it('无人值守：投 plan.document（全文、无 questionRequestId）且自动批准照发', async () => {
    const { adapter, as, events, calls } = makeAdapter({ unattended: true });
    as.surfaceApproval(planItem);
    const docs = events.filter((e): e is Extract<EngineEvent, { type: 'plan.document' }> => e.type === 'plan.document');
    expect(docs).toHaveLength(1);
    expect(docs[0]!.text).toBe(PLAN);
    // 无 plan_exit 挂起提问 → 带 id 会让手机端合成一张永不可答的评审卡。
    expect(docs[0]!.questionRequestId).toBeUndefined();
    // 自动批准照旧（防角色会话死锁），且不出审批卡。
    expect(calls.some((c) => c.path === '/sessions/sess-1/interactions/ap-1' && c.body?.decision === 'approved')).toBe(true);
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    await adapter.dispose();
  });

  /**
   * 顺序锚点：计划全文必须先于批准落地。批准一旦发出，引擎侧可能立刻推进/丢弃
   * 该 display 上下文；先批准后投递会让计划全文时有时无（race 的时序敏感面）。
   */
  it('顺序：plan.document 先于 approvals 批准落地', async () => {
    const seq: string[] = [];
    const { adapter, as, events } = makeAdapter({ unattended: true });
    // 在 api 桩上按调用时刻打点（makeAdapter 的 calls 只记内容不记序）。
    const internals = as as unknown as { api: (m: string, p: string, b?: Json) => Promise<unknown> };
    const origApi = internals.api;
    internals.api = async (m, p, b) => {
      if (p.includes('/interactions/')) seq.push('approve');
      return origApi(m, p, b);
    };
    const origPush = events.push.bind(events);
    events.push = (...args: EngineEvent[]) => {
      for (const e of args) if (e.type === 'plan.document') seq.push('plan');
      return origPush(...args);
    };
    as.surfaceApproval(planItem);
    expect(seq).toEqual(['plan', 'approve']);
    await adapter.dispose();
  });

  it('非 plan_review 的无人值守审批不投 plan.document（不误当计划）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ unattended: true });
    as.surfaceApproval({
      approval_id: 'ap-2',
      tool_name: 'Shell',
      action: 'execute',
      tool_input_display: { kind: 'command', command: 'rg -n scroll mobile/src' },
    });
    expect(events.some((e) => e.type === 'plan.document')).toBe(false);
    expect(calls.some((c) => c.path === '/sessions/sess-1/interactions/ap-2')).toBe(true);
    await adapter.dispose();
  });

  /**
   * 计划批注重审（2026-10-04）：KAP approvals 的原生 \`feedback\` 通道。
   *
   * 引擎侧实测（@moonshot-ai/kimi-code dist/main.mjs，rejectedApprovalResult）：
   * feedback 非空时**不 stopTurn**，把「User rejected the plan. Feedback: …」
   * 作为 tool result 喂回**同一回合**继续修订 —— 与 claude 的 deny message 同构。
   * 无 feedback 才 stopTurn 收尾并留在 plan 模式。故 reject 必须原样透传 note。
   */
  it('★ 计划批注：reject 附 note → approvals 请求体带 feedback 字段（同回合修订）', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.surfaceApproval(planItem);
    const req = events.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
    if (!req) throw new Error('missing permission request');
    adapter.answerPermission(req.requestId, 'reject', '请把第二步拆细一点');
    await new Promise((r) => setTimeout(r, 0));
    const call = calls.find((c) => c.path.includes('/interactions/'));
    expect(call?.body).toEqual({ kind: 'approval', decision: 'rejected', feedback: '请把第二步拆细一点' });
    // 无批注的普通拒绝仍是不带 feedback 的原形（引擎据此 stopTurn）。
    as.surfaceApproval({ ...planItem, approval_id: 'ap-note-empty' });
    const req2 = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request')[1];
    adapter.answerPermission(req2!.requestId, 'reject');
    await new Promise((r) => setTimeout(r, 0));
    const call2 = calls.filter((c) => c.path.includes('/interactions/')).at(-1);
    expect(call2?.body).toEqual({ kind: 'approval', decision: 'rejected' });
    await adapter.dispose();
  });

  it('交互会话：plan_review 照旧出卡且 plan 全文进 body（既有行为不回退）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.surfaceApproval(planItem);
    // 交互路径不出 plan.document（计划全文随审批卡承载，渲染层落 planDoc 卡）。
    expect(events.some((e) => e.type === 'plan.document')).toBe(false);
    const reqs = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.planReview).toBe(true);
    expect(reqs[0]!.body).toBe(PLAN);
    expect(reqs[0]!.options.map((o) => o.optionId)).toEqual(['approve', 'approve_session', 'reject']);
    await adapter.dispose();
  });

  it('多方案 plan_review：保留原始 label/description，选中后回传 selected_label', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    as.surfaceApproval({
      ...planItem,
      approval_id: 'ap-options',
      tool_input_display: {
        kind: 'plan_review',
        plan: PLAN,
        options: [
          { label: '方案 A (Recommended)', description: '复用现有适配层' },
          { label: ' 方案 B  ', description: '新增独立通道' },
        ],
      },
    });
    const req = events.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
    expect(req?.options).toEqual([
      { optionId: 'plan:0', name: '方案 A (Recommended)', kind: 'allow_once', description: '复用现有适配层' },
      { optionId: 'plan:1', name: ' 方案 B  ', kind: 'allow_once', description: '新增独立通道' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ]);
    adapter.answerPermission(req!.requestId, 'plan:1');
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.find((c) => c.path.includes('/interactions/'))?.body).toEqual({ kind: 'approval', decision: 'approved', selected_label: ' 方案 B  ' });
    await adapter.dispose();
  });

  it('计划批准后即使尚未收到 true 回声，false 也不再触发重开', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    await adapter.setPlanMode(true);
    const planItem = {
      approval_id: 'ap-plan-intent',
      tool_name: 'ExitPlanMode',
      action: 'plan_review',
      tool_input_display: { kind: 'plan_review', plan: '# 方案' },
    };
    as.surfaceApproval(planItem);
    const req = events.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
    adapter.answerPermission(req!.requestId, 'approve');
    calls.length = 0;
    as.syncModeFromEngine({ plan: false });
    expect(calls).toHaveLength(0);
    await adapter.dispose();
  });

  it('无人值守多方案：优先回传引擎标记的 Recommended，plan.document 仍照常投递', async () => {
    const { adapter, as, events, calls } = makeAdapter({ unattended: true, planMode: true });
    as.surfaceApproval({
      ...planItem,
      approval_id: 'ap-unattended-options',
      tool_input_display: {
        kind: 'plan_review',
        plan: PLAN,
        options: [
          { label: '方案 A', description: '普通方案' },
          { label: '方案 B (Recommended)', description: '推荐方案' },
        ],
      },
    });
    expect(events.some((e) => e.type === 'plan.document')).toBe(true);
    expect(calls.find((c) => c.path.includes('/interactions/'))?.body).toEqual({ kind: 'approval', decision: 'approved', selected_label: '方案 B (Recommended)' });
    calls.length = 0;
    as.syncModeFromEngine({ plan: false });
    expect(calls).toHaveLength(0);
    await adapter.dispose();
  });
});

describe('KimiKapAdapter 新会话首回合归属', () => {
  it('★ 空 TodoList 启动快照不占 0 号引擎锚：ordinal=0 仍归 dispatch-owner，不另立 self-resumed', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onWsMessage({
      type: 'todo',
      session_id: 'sess-1',
      agent_id: 'main',
      items: [{ title: '启动时的空待办快照', status: 'pending' }],
    });

    let releaseSubmit!: (value: { prompt_id: string }) => void;
    const submitted = new Promise<{ prompt_id: string }>((resolve) => {
      releaseSubmit = resolve;
    });
    as.api = async (_method, path) => path.endsWith('/prompts') ? submitted : {};
    const pending = adapter.prompt('hello');
    await new Promise((resolve) => setTimeout(resolve, 0));

    try {
      as.onWsMessage({
        type: 'turn.started',
        session_id: 'sess-1',
        agent_id: 'main',
        turn: {
          turn_id: 't_d1e8ebcb921d',
          ordinal: 0,
          kind: 'agent',
          status: 'running',
          started_at: '2026-11-19T13:34:09.233Z',
          steps: [],
        },
      });

      expect(events.some((e) => e.type === 'plan.update' && e.turnId === 0)).toBe(true);
      expect(events.filter((e) => e.type === 'turn.started').map((e) => e.turnId)).toEqual([1]);
    } finally {
      releaseSubmit({ prompt_id: 'msg_01M7T07GA0T5A0P25TCTV71Q67' });
      await adapter.dispose();
      await pending;
    }
  });
});

// ------------------------------------------------- skill 回合失配收尾（2026-09-29 真机）

/**
 * 真机事故（2026-09-29）：会话跑 /doc-and-commit（skill 激活回合）时用户连点 15 次
 * 停止毫无效果 —— 手机端每次 RPC 都「成功」，UI 却始终「执行中」。
 *
 * 根因链（kap-server 事件 journal 逐帧核实，seq 连续无空洞）：
 *  ① skill 激活的 REST 回包**不回传** prompt_id（只回 {activated:true}），适配器只能
 *     把 active.promptId 记为 'skill:<name>' 合成键；
 *  ② 唯一的解挂通道是 turn.ended 里「engineTurnId === 事件 turnId」的全等比对，而
 *     engineTurnId 只在 turn.started 帧里补记；
 *  ③ 冷恢复竞态下 turn.started **整帧丢失**（回合在 broadcaster 挂上 agent 事件总线
 *     之前就启动）→ engineTurnId 永远是 undefined → 全等永不成立；
 *  ④ 于是 active 槽永不释放：prompt() 的 `await done` 永不返回 → 适配器永不 emit
 *     turn.ended / session.status(idle) → 会话钉死「执行中」，cancel() 只是把 abort
 *     发给一个早已结束的引擎回合（服务端 40903「已结束」被静默吞掉）。
 *
 * 修复后的判据（三条独立通道，任一命中即收尾）：
 *  A. turn.started 帧在 → 补记 engineTurnId，全等比对（原路径）；
 *  B. turn.started 帧丢失 → 失配兜底：主 agent 活动帧留下的 turnId 锚 + 无其它在途
 *     回合认领该边界；
 *  C. turn.started 帧在 → 顺带补记 enginePromptId，prompt.completed/aborted 也能解挂。
 *
 * 反例（必须**不**收尾）：无任何活动证据的 turn.ended、以及已被其它回合（bgTurn）
 * 认领的边界 —— 误收尾会让活着的回合被判定结束（比漏收更糟）。
 */
/**
 * 权限档热切的**在途审批放行** —— kimi 适配器补齐跨引擎口径收口（2026-10-30）。
 *
 * 背景：dsh（DshAdapter.ts:925）/ opencode（OpencodeAdapter.ts:1303）在
 * `setMode` 切到 auto/yolo 时都会把**在途挂起审批一次性放行**（纯权限轴行为）；
 * kimi 独缺 → 用户切到 yolo 后，已挂起的审批卡仍一直等应答，「不再问」的意图
 * 落不了地（04-26 升级清单第 1 条记载的「既有设置联动」在 kimi 侧此前无实现）。
 *
 * 本组断言覆盖：
 *   ① 切到 yolo / auto → 在途审批一次性放行（回 KAP approvals）+ 出本地
 *      resolved（已出卡的收掉）；
 *   ② plan_review 走推荐项 selected_label 回填（选项不丢）；
 *   ③ **反例**：auto/yolo 档下**新到达**的审批仍如实出卡 —— 宿主不得在
 *      到达即放行（kimi 引擎的 `dangerous-command-ask` 策略排在
 *      `yolo-mode-approve` 之前，yolo 对危险命令仍逐条 ask；静默放行等于
 *      绕过引擎的危险命令守卫，详见 04-26 升级清单第 1 条的底线）。
 */
describe('KimiKapAdapter 权限档热切放行在途审批', () => {
  const shellItem = {
    approval_id: 'ap-shell',
    tool_name: 'Shell',
    action: 'execute',
    tool_input_display: { kind: 'command', command: 'rm -rf _use' },
  };

  it('idle 中的阻塞审批先进入 awaiting 再出卡，避免 G1 瞬时错配', async () => {
    const { adapter, as, events } = makeAdapter({ permissionMode: 'default' });
    events.length = 0;
    as.surfaceApproval(shellItem);
    const awaitingIndex = events.findIndex((event) => event.type === 'session.status' && event.status === 'awaiting');
    const requestIndex = events.findIndex((event) => event.type === 'permission.request');
    expect(awaitingIndex).toBeGreaterThanOrEqual(0);
    expect(requestIndex).toBeGreaterThan(awaitingIndex);
    await adapter.dispose();
  });

  it('切到 yolo：在途挂起审批一次性放行 + 出本地 resolved（已出卡收掉）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ permissionMode: 'default' });
    as.surfaceApproval(shellItem);
    expect(events.some((e) => e.type === 'permission.request')).toBe(true);
    events.length = 0;
    await adapter.setMode('yolo');
    expect(
      calls.some((c) => c.path === '/sessions/sess-1/interactions/ap-shell' && c.body?.decision === 'approved'),
    ).toBe(true);
    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved.map((e) => e.requestId)).toContain('ap-shell');
    await adapter.dispose();
  });

  it('切到 auto：同 yolo 一样放行在途审批（纯权限轴行为）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ permissionMode: 'default' });
    as.surfaceApproval(shellItem);
    events.length = 0;
    await adapter.setMode('auto');
    expect(
      calls.some((c) => c.path === '/sessions/sess-1/interactions/ap-shell' && c.body?.decision === 'approved'),
    ).toBe(true);
    await adapter.dispose();
  });

  it('plan_review 在切档放行时回填推荐项 selected_label（选项不丢）', async () => {
    const { adapter, as, events, calls } = makeAdapter({ permissionMode: 'default' });
    as.surfaceApproval({
      approval_id: 'ap-plan',
      tool_name: 'ExitPlanMode',
      action: 'plan_review',
      tool_input_display: {
        kind: 'plan_review',
        plan: '# 方案正文',
        options: [
          { label: '方案 A', description: '' },
          { label: '方案 B (Recommended)', description: '' },
        ],
      },
    });
    events.length = 0;
    await adapter.setMode('yolo');
    const approve = calls.find((c) => c.path === '/sessions/sess-1/interactions/ap-plan');
    expect(approve?.body?.decision).toBe('approved');
    expect(approve?.body?.selected_label).toBe('方案 B (Recommended)');
    await adapter.dispose();
  });

  it('反例：auto/yolo 档下**新到达**的审批仍如实出卡（宿主不得到达即放行）', async () => {
    for (const mode of ['auto', 'yolo'] as const) {
      const { adapter, as, events, calls } = makeAdapter({ permissionMode: mode });
      as.surfaceApproval(shellItem);
      const reqs = events.filter(
        (e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request',
      );
      expect(reqs).toHaveLength(1);
      expect(reqs[0]!.requestId).toBe('ap-shell');
      // 不得静默自动批准（否则绕过引擎侧危险命令守卫）。
      expect(calls.some((c) => c.path.includes('/interactions/'))).toBe(false);
      await adapter.dispose();
    }
  });
});

describe('KimiKapAdapter skill 回合失配收尾（turn.started 整帧丢失）', () => {
  /** 造一个「已提交、等待解挂」的 skill 回合槽（模拟 runSkill 占槽后的状态）。
   *  地板与真实占槽同口径：快照**占槽那一刻**的 lastMainEngineTurnId（见
   *  ActivePrompt.turnFloor）—— 不传则等价于「占槽时还没见过任何引擎回合」。 */
  function occupySkillSlot(as: EventInternals, name = 'doc-and-commit'): Promise<string> {
    const floor = (as as unknown as { lastMainEngineTurnId?: number }).lastMainEngineTurnId;
    return new Promise<string>((resolve) => {
      (as as unknown as { active: unknown }).active = {
        promptId: `skill:${name}`,
        localTurn: 1,
        resolve,
        turnFloor: floor,
      };
    });
  }

  const activeSlot = (as: EventInternals) =>
    (as as unknown as { active?: { promptId: string; engineTurnId?: number; enginePromptId?: string } }).active;

  it('★ 回归：turn.started 丢失 + 活动帧带 turnId → turn.ended 失配兜底解挂（不再卡死）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.mainAgentId = 'main';
    const done = occupySkillSlot(as);

    // turn.started 整帧丢失（真机形态）：只有回合内活动帧，带引擎 turnId=3。
    as.onEvent('tool.call.started', { agentId: 'main', turnId: 3, toolCallId: 'tc-1', name: 'Bash' });
    as.onEvent('tool.result', { agentId: 'main', turnId: 3, toolCallId: 'tc-1', output: 'ok' });
    expect(activeSlot(as)?.engineTurnId).toBeUndefined();

    // 用户在活动期间点停止：引擎把回合按 cancelled 收尾。
    as.onEvent('turn.ended', { agentId: 'main', turnId: 3, reason: 'cancelled' });

    // done resolve = runSkill/prompt 的 `await done` 解挂（槽位清空与 idle 外发
    // 在调用方 finally 里，本用例直调 onEvent 不经那条路径 —— 故这里只钉解挂本身）。
    await expect(done).resolves.toBe('cancelled');
    expect(events.some((e) => e.type === 'tool.upsert')).toBe(true);
    await adapter.dispose();
  });

  it('反例：无任何活动证据的 turn.ended 不误收尾（宁可漏收不可误收）', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    let settled = false;
    const done = occupySkillSlot(as).then((r) => {
      settled = true;
      return r;
    });

    // 从未见过任何带 turnId 的活动帧 → 兜底判据不成立。
    as.onEvent('turn.ended', { agentId: 'main', turnId: 9, reason: 'completed' });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    expect(activeSlot(as)).toBeDefined();

    // 清理：dispose 会 resolve 掉在途槽。
    await adapter.dispose();
    await done;
  });

  it('反例：turnId 不匹配（别的回合的边界）不误收尾', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    let settled = false;
    const done = occupySkillSlot(as).then((r) => {
      settled = true;
      return r;
    });

    // 活动锚是 turnId=3，边界却来自 turnId=4（并发/陈旧边界）。
    as.onEvent('tool.call.started', { agentId: 'main', turnId: 3, toolCallId: 'tc-1', name: 'Bash' });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 4, reason: 'completed' });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);

    await adapter.dispose();
    await done;
  });

  it('反例：bgTurn 已认领该边界时不抢收（引擎自发回合优先）', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    let settled = false;
    const done = occupySkillSlot(as).then((r) => {
      settled = true;
      return r;
    });

    as.onEvent('tool.call.started', { agentId: 'main', turnId: 3, toolCallId: 'tc-1', name: 'Bash' });
    // 白盒布置「引擎自发回合已持有该边界」：直接置 bgTurn（经 onEvent 构造不出 ——
    // turn.started 在 active 存在时走的是 active 分支，会记 engineTurnId 而跳过 bgTurn）。
    (as as unknown as { bgTurn?: unknown }).bgTurn = { engineTurnId: 3, localTurn: 99 };
    as.onEvent('turn.ended', { agentId: 'main', turnId: 3, reason: 'completed' });
    await new Promise((r) => setTimeout(r, 0));
    // 边界归 bgTurn，skill 槽不得抢收。
    expect(settled).toBe(false);

    await adapter.dispose();
    await done;
  });

  it('★ 回归：turn.started 帧在 → engineTurnId 全等（原路径）且补记 enginePromptId', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    const done = occupySkillSlot(as);

    // turn.started 帧在（正常形态）：补记 engineTurnId 与 enginePromptId。
    as.onEvent('turn.started', { agentId: 'main', turnId: 7, promptId: 'msg_engine_7', origin: { kind: 'skill_activation' } });
    expect(activeSlot(as)?.engineTurnId).toBe(7);
    expect(activeSlot(as)?.enginePromptId).toBe('msg_engine_7');

    as.onEvent('turn.ended', { agentId: 'main', turnId: 7, reason: 'completed' });
    await expect(done).resolves.toBe('completed');
    await adapter.dispose();
  });

  it('★ 回归：enginePromptId 通道 —— prompt.aborted 也能解挂（不必等 turn.ended）', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    const done = occupySkillSlot(as);

    as.onEvent('turn.started', { agentId: 'main', turnId: 7, promptId: 'msg_engine_7', origin: { kind: 'skill_activation' } });
    // 用户停止：引擎先发 prompt.aborted（prompt.completed/aborted 用引擎真值对齐）。
    as.onEvent('prompt.aborted', { agentId: 'main', promptId: 'msg_engine_7' });

    await expect(done).resolves.toBe('aborted');
    await adapter.dispose();
  });

  it('地板判据：占槽时已有的陈旧锚（== 地板）不会认领本回合边界', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    // 占槽前已有上一回合的锚（turnId=3）—— 它会被快照成本回合的地板。
    as.onEvent('tool.call.started', { agentId: 'main', turnId: 3, toolCallId: 'tc-old', name: 'Bash' });
    const done = occupySkillSlot(as);

    // 上一回合的迟到边界帧（同一个旧 turnId）：锚 == 地板 → 不是本回合的活动，
    // 不得认领（防把还没开跑/已跑完的新回合误判成收尾）。
    as.onEvent('turn.ended', { agentId: 'main', turnId: 3, reason: 'completed' });
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);

    await adapter.dispose();
    await done;
  });

  it('地板判据：占槽后出现的新锚（> 地板）正常认领边界', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    // 占槽前有旧锚（turnId=3）→ 地板 = 3。
    as.onEvent('tool.call.started', { agentId: 'main', turnId: 3, toolCallId: 'tc-old', name: 'Bash' });
    const done = occupySkillSlot(as);

    // 占槽后本回合的真实活动（turnId=4 > 地板）→ 锚点即本回合证据。
    as.onEvent('tool.call.started', { agentId: 'main', turnId: 4, toolCallId: 'tc-new', name: 'Bash' });
    as.onEvent('turn.ended', { agentId: 'main', turnId: 4, reason: 'cancelled' });
    await expect(done).resolves.toBe('cancelled');
    await adapter.dispose();
  });
});

/**
 * 周期性对账（reconcileActivePrompt）回归 —— 这是「连事件帧都丢光」时的最后一道自愈。
 *
 * 真机形态：turn.started 整帧丢失 ⇒ 连 enginePromptId 都拿不到，prompt 列表对账
 * 无从比对。此时改用与事件帧完全解耦的**会话状态查询**（GET /sessions/{id} 的
 * main_turn_active），并严守两条红线：
 *  ① 回执未回（submitDone=false）时**不查**：此刻回合还没开跑，false 是「尚未开始」
 *     而非「已结束」，据此解挂会把刚起的回合误判成收尾（假阳性，会丢结果）；
 *  ② 引擎报 main_turn_active === true 时**不收**：宁可漏收让下一次对账再来，
 *     也绝不误收一个活着的回合。
 */
describe('KimiKapAdapter 周期性对账（丢帧自愈）', () => {
  /** 与 occupySkillSlot 同构，但可显式控制 submitDone。 */
  function occupy(as: EventInternals, opts: { skill?: boolean; submitDone: boolean }): Promise<string> {
    const floor = (as as unknown as { lastMainEngineTurnId?: number }).lastMainEngineTurnId;
    return new Promise<string>((resolve) => {
      (as as unknown as { active: unknown }).active = {
        promptId: opts.skill === false ? 'msg-plain-1' : 'skill:doc-and-commit',
        localTurn: 1,
        resolve,
        turnFloor: floor,
        submitDone: opts.submitDone,
      };
    });
  }

  const reconcile = (as: EventInternals) =>
    (as as unknown as { reconcileActivePrompt(): Promise<void> }).reconcileActivePrompt();

  it('★ 回归：skill 回合丢帧（无 enginePromptId）+ 引擎已空闲 → 状态查询解挂', async () => {
    const { adapter, as, events } = makeEventAdapter();
    const calls: Array<{ method: string; path: string }> = [];
    const done = occupy(as, { submitDone: true });
    as.api = async (method: string, path: string) => {
      calls.push({ method, path });
      if (method === 'GET' && path === '/sessions/sess-1') return { main_turn_active: false };
      return {};
    };

    await reconcile(as);
    await expect(done).resolves.toBe('completed');
    // 只打了状态查询这一条（没有去比对 prompt 列表）。
    expect(calls.filter((c) => c.path === '/sessions/sess-1')).toHaveLength(1);
    await adapter.dispose();
    void events;
  });

  it('反例：引擎仍报 main_turn_active=true → 绝不误收（活着的回合）', async () => {
    const { adapter, as } = makeEventAdapter();
    let settled = false;
    const done = occupy(as, { submitDone: true }).then((r) => {
      settled = true;
      return r;
    });
    as.api = async (method: string, path: string) =>
      method === 'GET' && path === '/sessions/sess-1' ? { main_turn_active: true } : {};

    await reconcile(as);
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    await adapter.dispose();
    await done;
  });

  it('反例：回执未回（submitDone 未置位）→ 不查询、不解挂（防把「尚未开始」当「已结束」）', async () => {
    const { adapter, as } = makeEventAdapter();
    const calls: Array<{ method: string; path: string }> = [];
    let settled = false;
    const done = occupy(as, { submitDone: false }).then((r) => {
      settled = true;
      return r;
    });
    as.api = async (method: string, path: string) => {
      calls.push({ method, path });
      return { main_turn_active: false };
    };

    await reconcile(as);
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    // 关键：连查询都没发出去。
    expect(calls).toHaveLength(0);
    await adapter.dispose();
    await done;
  });

  it('普通回合：prompt 列表已无活跃项但引擎仍忙 → 维持不解挂（防误杀）', async () => {
    const { adapter, as } = makeEventAdapter();
    let settled = false;
    const done = occupy(as, { skill: false, submitDone: true }).then((r) => {
      settled = true;
      return r;
    });
    as.api = async (method: string, path: string) => {
      if (method === 'GET' && path.endsWith('/prompts')) return { active: null, queued: [] };
      if (method === 'GET' && path === '/sessions/sess-1') return { main_turn_active: true };
      return {};
    };

    await reconcile(as);
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    await adapter.dispose();
    await done;
  });

  it('普通回合：prompt 列表无活跃项且引擎已空闲 → 解挂（原路径保留）', async () => {
    const { adapter, as } = makeEventAdapter();
    const done = occupy(as, { skill: false, submitDone: true });
    as.api = async (method: string, path: string) => {
      if (method === 'GET' && path.endsWith('/prompts')) return { active: null, queued: [] };
      if (method === 'GET' && path === '/sessions/sess-1') return { main_turn_active: false };
      return {};
    };

    await reconcile(as);
    await expect(done).resolves.toBe('completed');
    await adapter.dispose();
  });
});

describe('NotifyUser 进度卡（引擎实验面，宿主无法拒收）', () => {
  it('args{title,message} → 正名卡：title 作卡头、message 作正文，不落裸入参 JSON', () => {
    const { as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-notify',
      name: 'NotifyUser',
      args: { title: '正在跑测试', message: '已改 3 个文件，正在跑 vitest' },
    });

    const card = upserts(events).find((e) => e.toolCallId === 'tc-notify');
    expect(card).toMatchObject({
      title: '正在跑测试',
      toolName: 'NotifyUser',
      status: 'in_progress',
      content: { text: '已改 3 个文件，正在跑 vitest' },
    });
    // 裸卡形态的根因是入参 JSON 被当正文透传 —— 该键必须缺席（运行时键面断言，
    // 与类型面无关：`ToolCallContent` 本就不声明 `input`，漏建键靠这条守住）。
    expect(Object.keys(card?.content ?? {})).not.toContain('input');
  });

  it('缺 title → 卡头用「进度更新」兜底；message 全空白 → 不建 content（不渲染空正文）', () => {
    const { as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-notify-bare',
      name: 'NotifyUser',
      args: { message: '   ' },
    });

    const card = upserts(events).find((e) => e.toolCallId === 'tc-notify-bare');
    expect(card?.title).toBe('进度更新');
    expect(card?.content).toBeUndefined();
  });
});

describe('实测漂移集：不再落 unknown-event（compat-audit 对齐锚点）', () => {
  /**
   * 名字取自 2026-10-11→10-16 本机 `compat-audit.jsonl` 的 91 条 kimi unknown-event。
   * 它们**不在** kap-server `events-zod` 的类型联合里，却真实到达（v1 broadcaster 把
   * 核心域事件原样透传）—— 故处理集只能按**实测 wire** 收敛。本用例就是那条
   * 「下次再漂移必须红」的锚点：往白名单里加名字而没有实测依据，或删掉名字，
   * 都会在这里体现。
   */
  const OBSERVED_DRIFT = [
    'context.spliced',
    'prompt.started',
    'prompt.queued',
    'turn.steer',
    'task.notified',
    'agent.created',
    'agent.disposed',
    'permission.approval.requested',
    'permission.approval.resolved',
    'event.approval.resolved',
    'event.question.answered',
  ];

  it.each(OBSERVED_DRIFT)('%s 不再进兼容审计', (type) => {
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { as } = makeEventAdapter();
      as.onEvent(type, {});
      expect(spy.mock.calls.filter((c) => c[1] === 'unknown-event' && c[2] === `kap:${type}`)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('plan.revision 是计划版本快照，不作为未知事件审计（2026-10-26 真链路观测）', () => {
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { as } = makeEventAdapter();
      as.onEvent('plan.revision', { key: 'plan/demo/v1.md', sha256: 'abc', bytes: 128 });
      expect(spy.mock.calls.filter((c) => c[1] === 'unknown-event' && c[2] === 'kap:plan.revision')).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('子代理第三终态：subagent.cancelled', () => {
  it('取消 → 卡收敛为 canceled（此前漏收会让卡永远停在 in_progress）', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-c1',
      subagentName: 'explore',
      description: '调查 X',
      runInBackground: true,
    });
    as.onEvent('subagent.cancelled', { subagentId: 'sa-c1' });

    const card = upserts(events).filter((e) => e.toolCallId === 'subagent:sa-c1').at(-1);
    expect(card?.status).toBe('canceled');
    await adapter.dispose();
  });
});

describe('NotifyUser 结果帧：message 正文不被回执样板覆盖', () => {
  it('tool.result 收状态并回带开卡 message，结果样板文本不落 content', async () => {
    // 引擎结果输出恒为固定样板（notifyUserTool.ts 的 NOTIFY_USER_DELIVERED_OUTPUT
    // = 'Update shown to the user.'），不是内容；终态由 PendingToolCards 合并开卡
    // content，保证 agent 真正播报的 message 仍在，而样板串不进 content。
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-notify-2',
      name: 'NotifyUser',
      args: { title: '正在迁移', message: '已改 5 个文件，正在跑构建' },
    });
    as.onEvent('tool.result', {
      toolCallId: 'tc-notify-2',
      output: 'Update shown to the user.',
      isError: false,
    });

    const cards = upserts(events).filter((e) => e.toolCallId === 'tc-notify-2');
    expect(cards.at(-1)?.status).toBe('completed');
    expect(cards.at(-1)?.content?.text).toBe('已改 5 个文件，正在跑构建');
    expect(cards.at(-1)?.content?.text).not.toContain('Update shown');
    await adapter.dispose();
  });

  it('结果帧 isError → 收 failed，同样回带开卡 message', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-notify-3',
      name: 'NotifyUser',
      args: { title: '通知关闭时的形态', message: '被引擎拒绝投递' },
    });
    as.onEvent('tool.result', {
      toolCallId: 'tc-notify-3',
      output: 'Notifications are disabled; the update was not displayed.',
      isError: true,
    });

    const cards = upserts(events).filter((e) => e.toolCallId === 'tc-notify-3');
    expect(cards.at(-1)?.status).toBe('failed');
    expect(cards.at(-1)?.content?.text).toBe('被引擎拒绝投递');
    await adapter.dispose();
  });
});

describe('实测漂移集：白名单接入的反向自检', () => {
  it('未知事件必须落 unknown-event —— 审计通道被误接/失明时本条先红', () => {
    // OBSERVED_DRIFT 只断言「名单内不进审计」，方向单一：若 default 审计分支
    // 被删，spy 恒零调用、整组用例静默变绿（契约 203 要防的形态）。本条补上
    // 反向锚点：全新名字（真实新漂移的最小形态）必须落审计。
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { as } = makeEventAdapter();
      as.onEvent('some.brand_new.event', {});
      expect(
        spy.mock.calls.some((c) => c[1] === 'unknown-event' && c[2] === 'kap:some.brand_new.event'),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- KAP 会话占用 / 全局事件

type RetryInternals = AdapterInternals & {
  server?: { origin: string; token: string; gen: number };
  apiRetry<T>(method: string, path: string, body?: Json, delaysMs?: readonly number[]): Promise<T>;
  active?: { promptId: string; localTurn: number; resolve(reason: string): void } | undefined;
  bgTurn?: unknown;
  compactTurn?: number;
  curModel: string;
  readonly turnId: number;
  turnWatchdog: { feed(): void };
  onTurnWatchdogFire(min: number): void;
  onTurnWatchdogKill(): void;
  onEvent(type: string, p: Json): void;
  onWsMessage(msg: Json): void;
  runSkill(name: string, args?: string): Promise<void>;
  terminatedByEngine: boolean;
};

/** 真 api()/apiRetry 的适配器：server 手工注入，fetch 由各用例桩掉。 */
function makeRetryAdapter(host: Partial<KapServerHost> = {}): {
  adapter: KimiKapAdapter;
  as: RetryInternals;
  events: EngineEvent[];
} {
  const events: EngineEvent[] = [];
  const adapter = new KimiKapAdapter({ host: host as KapServerHost, cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as RetryInternals;
  as.sessionId = 'sess-1';
  as.server = { origin: 'http://x', token: 't', gen: 1 };
  return { adapter, as, events };
}

const envelope = (body: Record<string, unknown>, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const okEnvelope = (data: unknown = {}) => envelope({ code: 0, msg: 'ok', data });
const errEnvelope = (code: number, details?: unknown) =>
  envelope({
    code,
    msg: `err ${code}`,
    data: null,
    request_id: 'req-1',
    ...(details === undefined ? {} : { details }),
  });

const errorEvents = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error');
const notices = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'system.notice' }> => e.type === 'system.notice');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('KimiKapAdapter KapApiError / 40931 退避', () => {
  it('api(): 40931 信封 → code/msg/details/method/path/httpStatus 保留；holderLabel 不含 token', async () => {
    const { adapter, as } = makeRetryAdapter();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        errEnvelope(40931, {
          sessionId: 'sess-1',
          holder: {
            version: 2,
            token: 'tok-secret',
            pid: 4242,
            hostname: 'box-a',
            startedAt: 1_700_000_000_000,
            clientIdentity: 'kimi-web',
            clientDisplayName: 'Kimi Code Web',
          },
        }),
      ),
    );

    const err = await as.api('POST', '/sessions/sess-1/prompts', {}).catch((e) => e);
    expect(err).toBeInstanceOf(KapApiError);
    const e = err as KapApiError;
    expect(e.code).toBe(40931);
    expect(e.msg).toBe('err 40931');
    expect(e.method).toBe('POST');
    expect(e.path).toBe('/sessions/sess-1/prompts');
    expect(e.httpStatus).toBe(200);
    expect(e.requestId).toBe('req-1');
    expect(e.sessionId).toBe('sess-1');
    expect(e.holder).toMatchObject({ pid: 4242, hostname: 'box-a', clientIdentity: 'kimi-web', clientDisplayName: 'Kimi Code Web' });
    expect(e.message).toBe('KAP POST /sessions/sess-1/prompts → err 40931 (code 40931)');
    const label = e.holderLabel() ?? '';
    expect(label).toContain('Kimi Code Web');
    expect(label).toContain('pid 4242');
    expect(label).toContain('box-a');
    expect(label).not.toContain('kimi-web');
    expect(label).toContain('2023-11-14T22:13:20.000Z');
    expect(label).not.toContain('tok-secret');
    await adapter.dispose();
  });

  it('40932 只暴露 sessionId；其它错误码不透出 details', async () => {
    const { adapter, as } = makeRetryAdapter();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(errEnvelope(40932, { sessionId: 'sess-1' }))
        .mockResolvedValueOnce(errEnvelope(50001, { secret: 'internal' })),
    );

    const stale = (await as.api('GET', '/x').catch((e) => e)) as KapApiError;
    expect(stale.code).toBe(40932);
    expect(stale.sessionId).toBe('sess-1');
    expect(stale.holder).toBeUndefined();
    expect(stale.holderLabel()).toBeUndefined();

    const other = (await as.api('GET', '/y').catch((e) => e)) as KapApiError;
    expect(other.code).toBe(50001);
    expect(other.details).toBeUndefined();
    await adapter.dispose();
  });

  it('api(): 非 JSON 响应 → KapApiError(httpStatus=status, code=status)', async () => {
    const { adapter, as } = makeRetryAdapter();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 502,
        json: async () => {
          throw new SyntaxError('not json');
        },
      })),
    );
    const err = (await as.api('GET', '/health').catch((e) => e)) as KapApiError;
    expect(err).toBeInstanceOf(KapApiError);
    expect(err.code).toBe(502);
    expect(err.httpStatus).toBe(502);
    expect(err.message).toContain('502');
    await adapter.dispose();
  });

  it('apiRetry: 40931 两次后成功 → 3 次调用、1s+2s 退避', async () => {
    vi.useFakeTimers();
    const { adapter, as } = makeRetryAdapter();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errEnvelope(40931))
      .mockResolvedValueOnce(errEnvelope(40931))
      .mockResolvedValueOnce(okEnvelope({ done: true }));
    vi.stubGlobal('fetch', fetchMock);

    const p = as.apiRetry<Json>('POST', '/x', {});
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toEqual({ done: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await adapter.dispose();
  });

  it('apiRetry: 40931 连续四次 → 第 4 次失败抛出；退避严格为 1s/2s/4s', async () => {
    vi.useFakeTimers();
    const { adapter, as } = makeRetryAdapter();
    const fetchMock = vi.fn(async () => errEnvelope(40931));
    vi.stubGlobal('fetch', fetchMock);

    const p = as.apiRetry('POST', '/x', {});
    const settled = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const err = await settled;
    expect(err).toBeInstanceOf(KapApiError);
    expect((err as KapApiError).code).toBe(40931);
    await adapter.dispose();
  });

  it.each([40932, 40001, 50001])('apiRetry: %i 不重试（恰好一次调用）', async (code) => {
    const { adapter, as } = makeRetryAdapter();
    const fetchMock = vi.fn(async () => errEnvelope(code));
    vi.stubGlobal('fetch', fetchMock);
    await expect(as.apiRetry('POST', '/x', {})).rejects.toMatchObject({ code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it('apiRetry: fetch TypeError 不重试（恰好一次调用）', async () => {
    const { adapter, as } = makeRetryAdapter();
    const fetchMock = vi.fn(async () => {
      throw new TypeError('network down');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(as.apiRetry('POST', '/x', {})).rejects.toBeInstanceOf(TypeError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it('prompt(): 40931 耗尽 → 一条 session-occupied + 一个 turn.ended(error)，active 清空', async () => {
    vi.useFakeTimers();
    const { adapter, as, events } = makeRetryAdapter();
    const fetchMock = vi.fn(async () => errEnvelope(40931));
    vi.stubGlobal('fetch', fetchMock);

    const p = adapter.prompt('hello');
    await vi.advanceTimersByTimeAsync(7_000);
    await p;

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    const errs = errorEvents(events);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ code: 'session-occupied', transient: false, turnId: 1 });
    const ends = turnEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('error');
    expect(as.active).toBeUndefined();
    await adapter.dispose();
  });

  it('prompt(): 40931 后成功 → 单回合、prompt_id 已记录、迟到 cancel 仍能中止', async () => {
    vi.useFakeTimers();
    const { adapter, as, events } = makeRetryAdapter();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errEnvelope(40931))
      .mockResolvedValueOnce(okEnvelope({})) // 空窗期 cancel → 会话级 abort
      .mockResolvedValueOnce(okEnvelope({ prompt_id: 'p-1' })) // 40931 后重试成功
      .mockResolvedValueOnce(okEnvelope({})); // prompt id 到达后的补发 abort
    vi.stubGlobal('fetch', fetchMock);

    const p = adapter.prompt('hello');
    // 第一次 40931 已发生、重试定时器在等；此刻用户点停止。
    await vi.advanceTimersByTimeAsync(1);
    await adapter.cancel();
    expect(as.active?.promptId).toBe('');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(as.active?.promptId).toBe('p-1');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain('/prompts/p-1:abort');

    // 补发 abort 已发出；resolve 等待让 prompt() 正常收尾。
    as.active?.resolve('completed');
    await p;

    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    expect(turnEnds(events)).toHaveLength(1);
    expect(turnEnds(events)[0]?.stopReason).toBe('end_turn');
    await adapter.dispose();
  });

  it('compact(): 40931 后成功 → 恰好一次 :compact，无重复压缩卡', async () => {
    vi.useFakeTimers();
    const { adapter, events } = makeRetryAdapter();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errEnvelope(40931))
      .mockResolvedValueOnce(okEnvelope({}));
    vi.stubGlobal('fetch', fetchMock);

    const p = adapter.compact();
    await vi.advanceTimersByTimeAsync(1_000);
    await p;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every((c) => String(c[0]).endsWith('/sessions/sess-1:compact'))).toBe(true);
    expect(events.filter((e) => e.type === 'tool.upsert')).toHaveLength(0);
    await adapter.dispose();
  });

  it('runSkill(): 40931 不重试 :activate（防重复 SkillActivated）', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    const fetchMock = vi.fn(async (..._args: unknown[]) => errEnvelope(40931));
    vi.stubGlobal('fetch', fetchMock);

    await as.runSkill('demo');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/skills/demo:activate');
    const errs = errorEvents(events);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ code: 'session-occupied', transient: false });
    expect(turnEnds(events)[0]?.stopReason).toBe('error');
    await adapter.dispose();
  });

  it('fork(): 40931 耗尽抛 KapApiError（不静默降级 null）；50001 仍回落 null+审计', async () => {
    vi.useFakeTimers();
    const first = makeRetryAdapter();
    const fetchMock = vi.fn(async () => errEnvelope(40931));
    vi.stubGlobal('fetch', fetchMock);
    const p = first.adapter.fork();
    const settled = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(7_000);
    const err = await settled;
    expect(err).toBeInstanceOf(KapApiError);
    expect((err as KapApiError).code).toBe(40931);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await first.adapter.dispose();
    vi.useRealTimers();

    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const second = makeRetryAdapter();
      vi.stubGlobal('fetch', vi.fn(async () => errEnvelope(50001)));
      await expect(second.adapter.fork()).resolves.toBeNull();
      expect(audit.mock.calls.some((c) => c[1] === 'rejected-method' && c[2] === 'kap sessions:fork')).toBe(true);
      await second.adapter.dispose();
    } finally {
      audit.mockRestore();
    }
  });

  it('controlGoal(resume): 40931 不重试，原样上抛并透出 session-occupied；pause 不重试；40932 不自动 reload', async () => {
    vi.useFakeTimers();
    const { adapter, events } = makeRetryAdapter();
    const fetchMock = vi.fn(async (..._args: unknown[]) => errEnvelope(40931));
    vi.stubGlobal('fetch', fetchMock);
    const settled = adapter.controlGoal('resume').catch((err) => err);
    // 退避窗口内不得再发请求：resume 的 40931 发生在服务端生命周期落库之后，
    // 重试会重放 active/paused GoalUpdate/GoalUpdated。
    await vi.advanceTimersByTimeAsync(7_000);
    const err = await settled;
    expect(err).toBeInstanceOf(KapApiError);
    expect((err as KapApiError).code).toBe(40931);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/sessions/sess-1/profile');
    const errs = errorEvents(events);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ code: 'session-occupied', transient: false });
    await adapter.dispose();
    vi.useRealTimers();

    const pause = makeRetryAdapter();
    const pauseFetch = vi.fn(async () => errEnvelope(40931));
    vi.stubGlobal('fetch', pauseFetch);
    await expect(pause.adapter.controlGoal('pause')).rejects.toMatchObject({ code: 40931 });
    expect(pauseFetch).toHaveBeenCalledTimes(1);
    await pause.adapter.dispose();

    const { adapter: staleAdapter, events: staleEvents } = makeRetryAdapter();
    const staleFetch = vi.fn(async (..._args: unknown[]) => errEnvelope(40932));
    vi.stubGlobal('fetch', staleFetch);
    await expect(staleAdapter.controlGoal('resume')).rejects.toMatchObject({ code: 40932 });
    expect(staleFetch).toHaveBeenCalledTimes(1);
    expect(staleFetch.mock.calls.every((c) => !String(c[0]).includes(':reload'))).toBe(true);
    const staleErrs = errorEvents(staleEvents);
    expect(staleErrs).toHaveLength(1);
    expect(staleErrs[0]).toMatchObject({ code: 'session-stale', transient: false });
    await staleAdapter.dispose();
  });

  it('takeoverSession()/reloadSession()/restoreSession(): 命中正确端点；忙碌时 takeover 不发请求', async () => {
    const { adapter, as, calls } = makeAdapter();
    await adapter.takeoverSession();
    expect(calls[0]).toEqual({ method: 'POST', path: '/sessions/sess-1:takeover', body: {} });

    await adapter.reloadSession();
    expect(calls.some((c) => c.method === 'POST' && c.path === '/sessions/sess-1:reload')).toBe(true);

    as.terminatedByEngine = true;
    await adapter.restoreSession();
    expect(calls.some((c) => c.method === 'POST' && c.path === '/sessions/sess-1:restore')).toBe(true);
    expect(as.terminatedByEngine).toBe(false);
    await adapter.dispose();

    const busy = makeRetryAdapter();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    busy.as.active = { promptId: '', localTurn: 1, resolve: () => undefined };
    await expect(busy.adapter.takeoverSession()).rejects.toThrow('不能接管');
    expect(fetchMock).not.toHaveBeenCalled();
    busy.as.active = undefined;
    await busy.adapter.dispose();
  });

  it('reloadSession(): 40901 原样上抛，不触发 refresh（调用方排队）', async () => {
    const { adapter, as } = makeRetryAdapter();
    const fetchMock = vi.fn(async () => errEnvelope(40901));
    vi.stubGlobal('fetch', fetchMock);
    const api = vi.spyOn(as, 'api');
    await expect(adapter.reloadSession()).rejects.toMatchObject({ code: 40901 });
    expect(api).toHaveBeenCalledTimes(1);
    expect(String(api.mock.calls[0]?.[0])).toBe('POST');
    expect(String(api.mock.calls[0]?.[1])).toBe('/sessions/sess-1:reload');
    await adapter.dispose();
  });

  it('__global__ event.model_catalog.changed: 强制刷目录，不喂看门狗/onEvent', async () => {
    vi.useFakeTimers();
    const catalog = [{ model: 'kimi-k3', displayName: 'Kimi K3' }];
    const catalogMock = vi.fn(async (_force?: boolean) => catalog);
    const { adapter, as, events } = makeRetryAdapter({
      fetchModelCatalog: catalogMock,
    } as unknown as Partial<KapServerHost>);
    as.curModel = 'kimi-k3';
    const feed = vi.spyOn(as.turnWatchdog, 'feed');
    const onEvent = vi.spyOn(as, 'onEvent');

    as.onWsMessage({
      type: 'event.model_catalog.changed',
      session_id: '__global__',
      payload: { changed: [], unchanged: [], failed: [] },
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(catalogMock).toHaveBeenCalledWith(true);
    const models = events.filter((e) => e.type === 'models.update');
    expect(models).toHaveLength(1);
    expect((models[0] as Extract<EngineEvent, { type: 'models.update' }>).catalog).toEqual(catalog);
    expect(feed).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('retired_default 命中当前模型 → system.notice（含目标展示名），不发 profile 写', async () => {
    vi.useFakeTimers();
    const catalogMock = vi.fn(async (_force?: boolean) => [
      { model: 'kimi-k4', displayName: 'Kimi K4' },
    ]);
    const { adapter, as, events } = makeRetryAdapter({
      fetchModelCatalog: catalogMock,
    } as unknown as Partial<KapServerHost>);
    as.curModel = 'kimi-k3';
    const api = vi.spyOn(as, 'api').mockResolvedValue({});

    as.onWsMessage({
      type: 'event.model_catalog.changed',
      session_id: '__global__',
      seq: 1,
      payload: {
        changed: [],
        unchanged: [],
        failed: [],
        retired_default: { from: 'kimi-k3', to: 'kimi-k4', from_display_name: 'Kimi K3' },
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);

    const ns = notices(events);
    expect(ns).toHaveLength(1);
    expect(ns[0]?.text).toContain('Kimi K4');
    expect(ns[0]?.text).toContain('Kimi K3');
    expect(ns[0]?.text).toContain('kimi-k3');
    expect(api.mock.calls.every((c) => c[0] === 'GET')).toBe(true);
    await adapter.dispose();
  });

  it('event.session.archived/deleted: 匹配本会话才终止；归档打 meta patch', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    as.onWsMessage({
      type: 'event.session.archived',
      session_id: '__global__',
      seq: 1,
      payload: { sessionId: 'other' },
    });
    expect(events).toHaveLength(0);

    as.onWsMessage({
      type: 'event.session.archived',
      session_id: '__global__',
      seq: 2,
      payload: { sessionId: 'sess-1' },
    });
    expect(as.terminatedByEngine).toBe(true);
    expect(notices(events)).toHaveLength(1);
    const meta = events.find((e) => e.type === 'session.meta') as Extract<EngineEvent, { type: 'session.meta' }>;
    expect(meta?.patch.archived).toBe(true);
    expect(meta?.patch.unread).toBe(false);
    const idle = events.find((e) => e.type === 'session.status') as Extract<EngineEvent, { type: 'session.status' }>;
    expect(idle?.status).toBe('idle');
    expect(idle?.detail).toBe('session-archived');
    await adapter.dispose();
  });

  it('event.session.deleted: 匹配本会话 → 通知 + idle(detail=session-deleted)，不归档', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    as.onWsMessage({
      type: 'event.session.deleted',
      session_id: '__global__',
      seq: 1,
      payload: { sessionId: 'sess-1' },
    });
    expect(as.terminatedByEngine).toBe(true);
    expect(notices(events)).toHaveLength(1);
    expect(events.some((e) => e.type === 'session.meta')).toBe(false);
    const idle = events.find((e) => e.type === 'session.status') as Extract<EngineEvent, { type: 'session.status' }>;
    expect(idle?.status).toBe('idle');
    expect(idle?.detail).toBe('session-deleted');
    await adapter.dispose();
  });

  it('event.config.changed(models): 先强制刷目录再 GET status；permission 不强制', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const catalogMock = vi.fn(async (_force?: boolean) => {
      order.push('catalog');
      return [];
    });
    const { adapter, as } = makeRetryAdapter({
      fetchModelCatalog: catalogMock,
    } as unknown as Partial<KapServerHost>);
    vi.spyOn(as, 'api').mockImplementation(async (method, path) => {
      order.push(`${method} ${path}`);
      return {};
    });

    as.onWsMessage({
      type: 'event.config.changed',
      session_id: '__global__',
      seq: 1,
      payload: { changedFields: ['models'] },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order[0]).toBe('catalog');
    expect(order).toContain('GET /sessions/sess-1');

    order.length = 0;
    as.onWsMessage({
      type: 'event.config.changed',
      session_id: '__global__',
      seq: 2,
      payload: { changedFields: ['permission'] },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).not.toContain('catalog');
    expect(order).toContain('GET /sessions/sess-1');
    await adapter.dispose();
  });

  it('startup setModel/setMode/setPlanMode 40931 → 三条 system.notice + compatAudit，start() 仍 resolve', async () => {
    const events: EngineEvent[] = [];
    const host = {
      ensure: async () => ({ origin: 'http://x', token: 't', gen: 1 }),
      fetchModelCatalog: async () => [],
    } as unknown as KapServerHost;
    const adapter = new KimiKapAdapter(
      { host, cwd: '.', modelId: 'kimi-k3', permissionMode: 'yolo', planMode: true },
      (e) => events.push(e),
    );
    const as = adapter as unknown as RetryInternals & {
      openSession(): Promise<string>;
      connectWs(): Promise<void>;
      refreshCatalog(): Promise<void>;
      refreshStatus(): Promise<void>;
      refreshSkills(): Promise<void>;
      setModel(model: string): Promise<void>;
      setMode(mode: PermissionMode): Promise<void>;
      setPlanMode(active: boolean): Promise<void>;
    };
    as.sessionId = 'sess-1';
    as.server = { origin: 'http://x', token: 't', gen: 1 };
    as.openSession = async () => 'sess-1';
    as.connectWs = async () => undefined;
    as.refreshCatalog = async () => undefined;
    as.refreshStatus = async () => undefined;
    as.refreshSkills = async () => undefined;
    const err = new KapApiError(40931, 'locked', 'POST', '/sessions/sess-1/profile', 200);
    vi.spyOn(as, 'setModel').mockRejectedValue(err);
    vi.spyOn(as, 'setMode').mockRejectedValue(err);
    vi.spyOn(as, 'setPlanMode').mockRejectedValue(err);
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'sess-1' });
    const ns = notices(events);
    expect(ns).toHaveLength(3);
    expect(ns.map((n) => n.text)).toEqual([
      expect.stringContaining('启动时应用模型失败'),
      expect.stringContaining('启动时应用权限模式失败'),
      expect.stringContaining('启动时应用计划模式失败'),
    ]);
    expect(ns.every((n) => n.text.includes('40931'))).toBe(true);
    expect(audit.mock.calls.filter((c) => c[1] === 'rejected-method')).toHaveLength(3);
    await adapter.dispose();
  });

  it('reassertMode 失败 → 一条 system.notice；60s 内第二次失败不再刷', async () => {
    vi.useFakeTimers();
    const { adapter, as, events } = makeRetryAdapter();
    const fetchMock = vi.fn(async () => errEnvelope(40931));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    (as as unknown as { desiredMode: string }).desiredMode = 'yolo';
    (as as unknown as { desiredPlan: boolean }).desiredPlan = true;

    (as as unknown as { reassertMode(): void }).reassertMode();
    await vi.advanceTimersByTimeAsync(0);
    expect(notices(events)).toHaveLength(1);

    // 绕过 5s 重断言节流，但仍落在 60s 通知节流窗口内。
    (as as unknown as { lastReassertAt: number }).lastReassertAt = 0;
    (as as unknown as { reassertMode(): void }).reassertMode();
    await vi.advanceTimersByTimeAsync(0);
    expect(notices(events)).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await adapter.dispose();
  });

  it('全局目录事件 1s 尾部去抖：100ms 内两帧只强制刷一次，latest payload 生效', async () => {
    vi.useFakeTimers();
    const catalogMock = vi.fn(async (_force?: boolean) => []);
    const { adapter, as } = makeRetryAdapter({
      fetchModelCatalog: catalogMock,
    } as unknown as Partial<KapServerHost>);
    as.curModel = 'm';
    vi.spyOn(as, 'api').mockResolvedValue({});

    as.onWsMessage({
      type: 'event.model_catalog.changed',
      session_id: '__global__',
      seq: 1,
      payload: { changed: [], unchanged: [], failed: [] },
    });
    await vi.advanceTimersByTimeAsync(100);
    as.onWsMessage({
      type: 'event.model_catalog.changed',
      session_id: '__global__',
      seq: 2,
      payload: { changed: [], unchanged: [], failed: [] },
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(catalogMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(catalogMock).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it('同一去抖窗口 config.changed 合并 changedFields；model_catalog 保留 retired_default', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const catalogMock = vi.fn(async (_force?: boolean) => {
      order.push('catalog');
      return [{ model: 'kimi-k4', displayName: 'Kimi K4' }];
    });
    const { adapter, as, events } = makeRetryAdapter({
      fetchModelCatalog: catalogMock,
    } as unknown as Partial<KapServerHost>);
    as.curModel = 'kimi-k3';
    vi.spyOn(as, 'api').mockImplementation(async (method, path) => {
      order.push(`${method} ${path}`);
      return {};
    });

    // 前一帧 models、后一帧 permission：changedFields 必须并集，不能丢掉 models。
    as.onWsMessage({
      type: 'event.config.changed',
      session_id: '__global__',
      seq: 1,
      payload: { changedFields: ['models'] },
    });
    as.onWsMessage({
      type: 'event.config.changed',
      session_id: '__global__',
      seq: 2,
      payload: { changedFields: ['permission'] },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order[0]).toBe('catalog');

    // 前一帧带 retired_default、后一帧不带：公告不能被后一帧吞掉。
    order.length = 0;
    events.length = 0;
    as.onWsMessage({
      type: 'event.model_catalog.changed',
      session_id: '__global__',
      seq: 3,
      payload: {
        changed: [],
        unchanged: [],
        failed: [],
        retired_default: { from: 'kimi-k3', to: 'kimi-k4', from_display_name: 'Kimi K3' },
      },
    });
    as.onWsMessage({
      type: 'event.model_catalog.changed',
      session_id: '__global__',
      seq: 4,
      payload: { changed: [], unchanged: [], failed: [] },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notices(events)).toHaveLength(1);
    expect(notices(events)[0]?.text).toContain('Kimi K4');
    await adapter.dispose();
  });

  it('归档/删除终态：收掉审批/提问/GoalBar，防死会话残留可点击卡', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    const internals = as as RetryInternals & {
      pendingApprovals: Set<string>;
      questions: QuestionFlowController<unknown>;
    };
    const flow = { qid: 'q-1', items: [{}], answers: {}, agentId: 'main' };
    internals.pendingApprovals.add('ap-1');
    internals.questions.beginFlow('q-1', flow);
    internals.questions.openStep('q-1#0', 'q-1', flow, 0, { options: [] });

    as.onWsMessage({
      type: 'event.session.deleted',
      session_id: '__global__',
      seq: 1,
      payload: { sessionId: 'sess-1' },
    });

    const resolved = events
      .filter((e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved')
      .map((e) => e.requestId);
    expect(resolved).toEqual(expect.arrayContaining(['ap-1', 'q-1#0']));
    expect(events.some((e) => e.type === 'goal.update' && e.goal === null)).toBe(true);
    expect(internals.pendingApprovals.size).toBe(0);
    expect(internals.questions.pendingCount()).toBe(0);
    expect(internals.questions.flowCount).toBe(0);
    await adapter.dispose();
  });
});

// ------------------------------------------------- v2 接线（transcript / interaction）
/**
 * KAP >=2.4 的 v2 接线行为锚点：扁平 interaction 帧单卡入口、transcript.reset/ops
 * 经 transcript ingress 翻译成既有内部事件、v2 下 legacy agent 事件丢弃。
 * 旧 legacy 用例全部保留（上方原 describe），本组只证明新入口不是死代码。
 */
type V2Internals = {
  wire?: Json;
  wireGen: number;
  onWsMessage(msg: Json): void;
  onEvent(type: string, p: Json): void;
};

function makeV2Adapter(opts?: { unattended?: boolean }): {
  adapter: KimiKapAdapter;
  as: AdapterInternals & V2Internals;
  events: EngineEvent[];
  calls: ApiCall[];
} {
  const base = makeAdapter(opts);
  const as = base.as as AdapterInternals & V2Internals;
  as.wire = {
    transport: 'v1',
    events: 'conversation',
    interaction: 'interaction',
    source: 'meta',
    gen: 1,
  };
  return { ...base, as };
}

const interactionFrame = (over: Json): Json => ({
  type: 'interaction',
  session_id: 'sess-1',
  agent_id: 'main',
  event_created_at: '2026-10-30T00:00:00.000Z',
  status: 'pending',
  kind: 'approval',
  ...over,
});

describe('KimiKapAdapter v2 interaction 帧（单卡入口）', () => {
  it('pending approval → 出卡；重复帧幂等；ended 收卡', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const frame = interactionFrame({
      interaction_id: 'int-a1',
      request: {
        tool_name: 'Shell',
        action: 'execute',
        tool_input_display: { kind: 'command', command: 'rm -rf tmp' },
      },
    });
    as.onWsMessage(frame);
    const reqs = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request',
    );
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.requestId).toBe('int-a1');
    expect(reqs[0]!.title).toContain('Shell');
    // 同 id 重发（重订阅回放）不得重复出卡。
    as.onWsMessage(frame);
    expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
    events.length = 0;
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-a1',
        status: 'ended',
        kind: 'approval',
        outcome: 'approved',
      }),
    );
    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved.map((e) => e.requestId)).toEqual(['int-a1']);
    await adapter.dispose();
  });

  it('approval 应答 POST 必须带 /sessions/{id} 前缀（2.4.1 interaction 路由）', async () => {
    const { adapter, as, calls } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-ap',
        request: {
          tool_name: 'Shell',
          action: 'execute',
          tool_input_display: { kind: 'command', command: 'echo ok' },
        },
      }),
    );
    adapter.answerPermission('int-ap', 'approve');
    await new Promise((r) => setTimeout(r, 0));
    expect(
      calls.some(
        (c) => c.path === '/sessions/sess-1/interactions/int-ap' && c.body?.kind === 'approval',
      ),
    ).toBe(true);
    await adapter.dispose();
  });

  it('question flow：answers 键 = question.id（q_0），一次 POST /interactions', async () => {
    const { adapter, as, calls, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-q1',
        kind: 'question',
        request: {
          questions: [
            {
              id: 'q_0',
              question: '选一个',
              multi_select: false,
              options: [{ id: 'opt_0_0', label: 'A' }],
            },
          ],
        },
      }),
    );
    adapter.answerPermission('int-q1#0', 'opt_0_0');
    await new Promise((r) => setTimeout(r, 0));
    const call = calls.find((c) => c.path === '/sessions/sess-1/interactions/int-q1');
    expect(call?.body).toEqual({
      kind: 'question',
      answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } },
      method: 'click',
    });
    // 单题（末题）成功收卡必须回带作答：否则记录卡被折叠成「已跳过」
    expect(events.filter((e) => e.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'int-q1#0',
      optionId: 'opt_0_0',
    });
    await adapter.dispose();
  });

  it('question flow：自定义回答成功收卡回带 note（单题不误判已跳过）', async () => {
    const { adapter, as, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-q5',
        kind: 'question',
        request: { questions: [{ id: 'q_0', question: '选一个', options: [{ id: 'opt_0_0', label: 'A' }] }] },
      }),
    );
    adapter.answerPermission('int-q5#0', undefined, '  自己写  ');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.filter((e) => e.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'int-q5#0',
      note: '自己写',
    });
    await adapter.dispose();
  });

  it('question 关闭（无选项无答案）→ dismissed，不冒充 skipped', async () => {
    const { adapter, as, calls } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-q2',
        kind: 'question',
        request: { questions: [{ id: 'q_0', question: '选一个', options: [{ id: 'opt_0_0', label: 'A' }] }] },
      }),
    );
    adapter.answerPermission('int-q2#0');
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.find((c) => c.path === '/sessions/sess-1/interactions/int-q2')?.body).toEqual({
      kind: 'question',
      dismissed: true,
    });
    await adapter.dispose();
  });
  it('question 两问：第一答出第二卡，第二答合并一次 POST（多选保留数组）', async () => {
    const { adapter, as, calls, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-q3',
        kind: 'question',
        request: {
          questions: [
            { id: 'q_0', question: '第一问', options: [{ id: 'a', label: 'A' }] },
            { id: 'q_1', question: '第二问', multi_select: true, options: [{ id: 'b', label: 'B' }, { id: 'c', label: 'C' }] },
          ],
        },
      }),
    );
    expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
    adapter.answerPermission('int-q3#0', 'a');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(2);
    // 切题收卡回带本题作答（否则第一题记录卡显示「已跳过」）
    expect(events.filter((e) => e.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'int-q3#0',
      optionId: 'a',
    });
    expect(calls.some((c) => c.path.endsWith('/interactions/int-q3'))).toBe(false);
    adapter.answerPermission('int-q3#1', ['b', 'c']);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.find((c) => c.path === '/sessions/sess-1/interactions/int-q3')?.body).toEqual({
      kind: 'question',
      answers: {
        q_0: { kind: 'single', option_id: 'a' },
        q_1: { kind: 'multi', option_ids: ['b', 'c'] },
      },
      method: 'click',
    });
    // 末题成功收卡同样回带作答（多选保留数组）
    expect(events.filter((e) => e.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'int-q3#1',
      optionId: ['b', 'c'],
    });
    await adapter.dispose();
  });

  it('question 第二问回退：收当前卡并重出第一问，不提交引擎', async () => {
    const { adapter, as, calls, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-q4',
        kind: 'question',
        request: {
          questions: [
            { id: 'q_0', question: '第一问', options: [{ id: 'a', label: 'A' }] },
            { id: 'q_1', question: '第二问', options: [{ id: 'b', label: 'B' }] },
          ],
        },
      }),
    );
    adapter.answerPermission('int-q4#0', 'a');
    await new Promise((r) => setTimeout(r, 0));
    events.length = 0;
    adapter.answerPermission('int-q4#1', ASK_BACK_OPTION_ID);
    await new Promise((r) => setTimeout(r, 0));
    const cards = events.filter((e) => e.type === 'permission.request');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.requestId).toBe('int-q4#0');
    expect(cards[0]?.reopen).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/interactions/int-q4'))).toBe(false);
    await adapter.dispose();
  });

  it('后台 AskUserQuestion（Order A）：tool_call ended 不提前收卡/写 tombstone，不切 awaiting，跨 turn.ended 后仍可作答', async () => {
    const { adapter, as, calls, events } = makeV2Adapter();
    const watchdog = as.turnWatchdog;
    const pause = vi.spyOn(watchdog, 'pause');
    const nowIso = '2026-11-24T02:08:38.532Z';
    as.api = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'POST' && path === '/sessions/sess-1/prompts') return { prompt_id: 'p-bgq' };
      return {};
    };
    const promptPromise = adapter.prompt('test');
    await new Promise((r) => setTimeout(r, 0));

    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    as.onWsMessage({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'user_message',
        item_id: 'u_1',
        status: 'ended',
        outcome: 'completed',
        created_at: nowIso,
        prompt_ids: ['p-bgq'],
        placement: 'opener',
        origin: { kind: 'user' },
        text: 'test',
      },
    });
    // Order A: tool_call item.started 先携带 background:true
    as.onWsMessage({
      type: 'item.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'tool_call',
        item_id: 'tc-ask-bg',
        status: 'running',
        created_at: nowIso,
        started_at: nowIso,
        name: 'AskUserQuestion',
        input: { background: true, questions: [{ question: '允许纳入？', options: [{ label: '允许' }] }] },
      },
    });
    const pendingFrame = interactionFrame({
      interaction_id: 'question_bgA',
      kind: 'question',
      tool_call_id: 'tc-ask-bg',
      request: {
        questions: [{ id: 'q_0', question: '允许纳入？', options: [{ id: 'opt_0_0', label: '允许' }] }],
      },
    });
    as.onWsMessage(pendingFrame);

    const reqs = events.filter((e) => e.type === 'permission.request');
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ requestId: 'question_bgA#0', isQuestion: true, background: true });
    expect(pause).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'session.status' && e.status === 'awaiting')).toBe(false);

    // Kimi detach 后立刻结束 tool_call（仍保留 interaction_id & task_id），且注册后台 task
    as.onWsMessage({
      type: 'task',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      task_id: 'askuserquestion-4i7qvw3n',
      kind: 'other',
      status: 'running',
      detached: true,
      description: '允许纳入？',
    });
    as.onWsMessage({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'tool_call',
        item_id: 'tc-ask-bg',
        status: 'ended',
        outcome: 'completed',
        created_at: nowIso,
        started_at: nowIso,
        ended_at: nowIso,
        name: 'AskUserQuestion',
        interaction_id: 'question_bgA',
        task_id: 'askuserquestion-4i7qvw3n',
        output: 'task_id: askuserquestion-4i7qvw3n\nstatus: running\nnext_step: Continue your work.',
      },
    });
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);

    // 服务端重推同一 pending 帧，不得被 tombstone 拦截；回合结束后提问依然保持可答
    as.onWsMessage(pendingFrame);
    as.onWsMessage({
      type: 'turn.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: nowIso, ended_at: nowIso, steps: [] },
    });
    await promptPromise;
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);

    adapter.answerPermission('question_bgA#0', 'opt_0_0');
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.find((c) => c.path === '/sessions/sess-1/interactions/question_bgA')?.body).toEqual({
      kind: 'question',
      answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } },
      method: 'click',
    });
    expect(events.filter((e) => e.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'question_bgA#0',
      optionId: 'opt_0_0',
    });
    await adapter.dispose();
  });

  it('无活跃 prompt 的自发回合收尾即时清理前台提问、agent 映射与 local-cancel tombstone', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const audit = vi.spyOn(compatAudit, 'record');
    const qid = 'q-spontaneous';
    try {
      const pending = interactionFrame({
        interaction_id: qid,
        kind: 'question',
        request: {
          questions: [{ id: 'q_0', question: '继续？', options: [{ id: 'opt-yes', label: '继续' }] }],
        },
      });
      as.onWsMessage(pending);
      expect(as.questions.pendingCount()).toBe(1);
      expect(as.interactionIngress.hasCards()).toBe(true);
      expect(adapter.interactionAgentIds.get(qid)).toBe('main');
      const nowIso = '2026-11-25T00:00:00.000Z';
      as.onWsMessage({
        type: 'turn.started',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: { turn_id: 't-spontaneous', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
      });
      as.onWsMessage({
        type: 'turn.ended',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: {
          turn_id: 't-spontaneous',
          ordinal: 1,
          kind: 'agent',
          status: 'ended',
          outcome: 'completed',
          started_at: nowIso,
          ended_at: nowIso,
          steps: [],
        },
      });

      expect(as.questions.pendingCount()).toBe(0);
      expect(as.questions.flowCount).toBe(0);
      expect(as.interactionIngress.hasCards()).toBe(false);
      expect(adapter.interactionAgentIds.has(qid)).toBe(false);
      expect(events.filter((event) => event.type === 'permission.resolved' && event.requestId === `${qid}#0`)).toHaveLength(1);

      as.onWsMessage(pending);
      expect(events.filter((event) => event.type === 'permission.request')).toHaveLength(1);
      expect(audit.mock.calls.at(-1)?.[1]).toBe('interaction-tombstoned');
      expect(audit.mock.calls.at(-1)?.[3]).toMatchObject({ id: qid, source: 'local-cancel' });
    } finally {
      audit.mockRestore();
      await adapter.dispose();
    }
  });

  it('后台 AskUserQuestion（Order B）：interaction 先到再收到 detached tool_call → 升级 background=true 并恢复看门狗与 running', async () => {
    const { adapter, as, calls, events } = makeV2Adapter();
    const watchdog = as.turnWatchdog;
    const pause = vi.spyOn(watchdog, 'pause');
    const resume = vi.spyOn(watchdog, 'resume');
    const nowIso = '2026-11-24T02:08:38.532Z';
    as.api = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'POST' && path === '/sessions/sess-1/prompts') return { prompt_id: 'p-bgq-b' };
      return {};
    };
    const promptPromise = adapter.prompt('test');
    await new Promise((r) => setTimeout(r, 0));

    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    as.onWsMessage({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'user_message',
        item_id: 'u_1',
        status: 'ended',
        outcome: 'completed',
        created_at: nowIso,
        prompt_ids: ['p-bgq-b'],
        placement: 'opener',
        origin: { kind: 'user' },
        text: 'test',
      },
    });
    // Order B: interaction.pending 先于 tool_call 到
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'question_bgB',
        kind: 'question',
        tool_call_id: 'tc-ask-b',
        request: {
          questions: [{ id: 'q_0', question: '确认升级？', options: [{ id: 'opt_0_0', label: '确认' }] }],
        },
      }),
    );
    expect(pause).toHaveBeenCalledTimes(1);
    const firstBgBReq = events.filter((e) => e.type === 'permission.request').at(-1);
    expect(firstBgBReq).toMatchObject({ requestId: 'question_bgB#0' });
    expect((firstBgBReq as Extract<EngineEvent, { type: 'permission.request' }>)?.background).toBeUndefined();

    // 随后到达 detached item.ended → 升级为 background=true、恢复 watchdog、恢复 running、不 tombstone
    as.onWsMessage({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'tool_call',
        item_id: 'tc-ask-b',
        status: 'ended',
        outcome: 'completed',
        created_at: nowIso,
        started_at: nowIso,
        ended_at: nowIso,
        name: 'AskUserQuestion',
        interaction_id: 'question_bgB',
        task_id: 'askuserquestion-xyz',
      },
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'permission.request').at(-1)).toMatchObject({
      requestId: 'question_bgB#0',
      background: true,
    });
    expect(events.filter((e) => e.type === 'session.status').at(-1)?.status).toBe('running');
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);

    // 回合结束仍可作答
    as.onWsMessage({
      type: 'turn.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: nowIso, ended_at: nowIso, steps: [] },
    });
    await promptPromise;
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);

    adapter.answerPermission('question_bgB#0', 'opt_0_0');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.filter((e) => e.type === 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'question_bgB#0',
      optionId: 'opt_0_0',
    });
    await adapter.dispose();
  });

});

describe('KimiKapAdapter Conversation v1 帧（2.6 事件词汇）', () => {
  it('turns 冷播种 + turn.started/item.started 投影 turn/text；v1 下 legacy 事件丢弃', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const nowIso = '2026-11-16T00:00:00.000Z';
    as.onWsMessage({
      type: 'turns',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turns: [],
      has_more: false,
    });
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);

    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: {
        turn_id: 't_1',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: nowIso,
        steps: [],
      },
    });
    as.onWsMessage({
      type: 'item.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'assistant_message',
        item_id: 'a_1',
        status: 'running',
        created_at: nowIso,
        text: 'hello v1',
      },
    });
    expect(events.some((e) => e.type === 'turn.started')).toBe(true);
    const deltas = events.filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta');
    expect(deltas.map((e) => e.text)).toEqual(['hello v1']);

    // v1 下 legacy assistant.delta 帧必须被丢弃，不得二次投影。
    as.onWsMessage({ type: 'assistant.delta', session_id: 'sess-1', seq: 3, payload: { delta: 'legacy-dup' } });
    expect(
      events.filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta').map((e) => e.text),
    ).toEqual(['hello v1']);
    await adapter.dispose();
  });

  it('★ 全链回归：onWsMessage 重叠续跑 + notification 开头，正文与 running/idle 归正确回合', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    Object.assign(as, {
      wire: { transport: 'v1', events: 'conversation', interaction: 'interaction', source: 'meta', gen: 1 },
      attachedAt: 0,
    });
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'msg-old' })));
    const nowIso = '2026-11-17T00:00:00.000Z';
    const send = (type: string, payload: Json): void => {
      as.onWsMessage({ type, session_id: 'sess-1', agent_id: 'main', event_created_at: nowIso, ...payload });
    };
    const start = (turnId: string, ordinal: number): void => {
      send('turn.started', {
        turn: { turn_id: turnId, ordinal, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
      });
    };
    const text = (turnId: string, itemId: string, value: string): void => {
      send('item.started', {
        turn_id: turnId,
        item: { type: 'assistant_message', item_id: itemId, status: 'running', created_at: nowIso, text: value },
      });
    };
    const first = adapter.prompt('hello');
    await new Promise((resolve) => setTimeout(resolve, 0));
    start('t_1', 1);
    text('t_1', 'a-first', 'first');
    start('t_2', 2);
    send('item.ended', {
      turn_id: 't_2',
      item: {
        type: 'notification', item_id: 'task:bg-1:completed', notification_id: 'task:bg-1:completed',
        status: 'ended', outcome: 'completed', created_at: nowIso, title: 'done', body: 'done',
        severity: 'info', notification_type: 'task.completed', source: { kind: 'background_task', id: 'bg-1' },
      },
    });
    text('t_2', 'a-continued', 'continued');
    as.active?.resolve('completed');
    await first;

    expect(events.filter((event) => event.type === 'turn.started').map((event) => event.turnId)).toEqual([1, 2]);
    expect(events.filter((event) => event.type === 'text.delta').map((event) => [event.turnId, event.text])).toEqual([
      [1, 'first'], [2, 'continued'],
    ]);
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('running');
    send('turn.ended', {
      turn: {
        turn_id: 't_2', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed',
        started_at: nowIso, ended_at: nowIso, steps: [],
      },
    });
    expect(events.filter((event) => event.type === 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('v1 子代理：父 tool_call agent_refs + 扁平 task 帧 → 归并父卡（policy 单点）', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const nowIso = '2026-11-16T00:00:00.000Z';
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: {
        turn_id: 't_1',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: nowIso,
        steps: [],
      },
    });
    as.onWsMessage({
      type: 'item.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'tool_call',
        item_id: 'tc-parent',
        status: 'running',
        created_at: nowIso,
        name: 'Agent',
        started_at: nowIso,
        display: { kind: 'agent_call', agent_name: 'explore', prompt: '查证' },
        agent_refs: [{ agent_id: 'child1', role: 'child' }],
      },
    });
    as.onWsMessage({
      type: 'task',
      session_id: 'sess-1',
      agent_id: 'main',
      task_id: 'task1',
      kind: 'subagent',
      status: 'running',
      detached: false,
      description: '子任务',
      child_agent_id: 'child1',
      parent_tool_call_id: 'tc-parent',
    });
    const cards = events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert',
    );
    const subCard = cards.filter((c) => c.toolCallId === 'tc-parent' && c.toolKind === 'task').at(-1);
    expect(subCard).toBeTruthy();
    expect(subCard!.title).toBe('explore · 子任务');
    await adapter.dispose();
  });
});

// ------------------------------------------------- W5 红队 blocking 回归锚点
type FakeSocket = {
  readyState: number;
  sent: string[];
  closed: boolean;
  send(data: string): void;
  close(): void;
};
const fakeSocket = (): FakeSocket => ({
  readyState: 1,
  sent: [],
  closed: false,
  send(data) {
    this.sent.push(String(data));
  },
  close() {
    this.closed = true;
  },
});

function makeWireAdapter(version: string): {
  adapter: KimiKapAdapter;
  as: AdapterInternals & {
    wireGen: number;
    wire?: Json;
    ws?: FakeSocket;
    lastMeta?: Json;
    subscriptions: { onResponse(frame: Json): void; send(ws: FakeSocket): void };
    onEvent(type: string, p: Json): void;
    onWsMessage(msg: Json): void;
    attachedAt: number;
  };
  events: EngineEvent[];
  calls: ApiCall[];
  socket: FakeSocket;
} {
  const base = makeAdapter();
  const as = base.as as unknown as ReturnType<typeof makeWireAdapter>['as'];
  as.lastMeta = {
    serverVersion: version,
    serverId: 'srv-1',
    startedAt: '2026-10-30T00:00:00.000Z',
    capabilities: {},
    fetchedAt: Date.now(),
  };
  as.wireGen = 1;
  as.wire = {
    transport: 'v1',
    events: 'conversation',
    interaction: 'interaction',
    source: 'meta',
    gen: 1,
    serverVersion: version,
  };
  const socket = fakeSocket();
  as.ws = socket;
  as.subscriptions.send(socket);
  return { ...base, as, socket };
}

describe('KimiKapAdapter v1 subscribe / 2s response 看护（B2/B3/M7）', () => {
  it('close-before-subscribe：connectWs 必须 reject，不得永久挂起（B2）', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => {
      if (wss.address()) resolve();
      else wss.once('listening', () => resolve());
    });
    const port = (wss.address() as AddressInfo).port;
    wss.once('connection', (ws) => ws.close());
    const adapter = new KimiKapAdapter({ host: {} as KapServerHost, cwd: '.' }, () => undefined);
    const as = adapter as unknown as {
      server?: { origin: string; token: string; gen: number };
      sessionId: string;
      connectWs(): Promise<void>;
    };
    as.server = { origin: `http://127.0.0.1:${port}`, token: 't', gen: 1 };
    as.sessionId = 'sess-1';
    await expect(as.connectWs()).rejects.toThrow(/subscribe/);
    await adapter.dispose();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  it('2.5.x 低于 2.7.2 baseline → refreshWireProfile 明确抛出版本错误', async () => {
    const host = new (class extends KapServerHost {
      override async fetchServerMeta(): Promise<KapServerMeta> {
        return {
          serverVersion: '2.5.2',
          serverId: 'srv-old',
          startedAt: '2026-10-30T00:00:00.000Z',
          capabilities: {},
          fetchedAt: Date.now(),
        };
      }
    })();
    const adapter = new KimiKapAdapter({ host, cwd: '.' }, () => undefined);
    const internals = adapter as unknown as {
      refreshWireProfile(server: { origin: string; token: string; gen: number }, reason: 'start'): Promise<boolean>;
    };
    await expect(
      internals.refreshWireProfile({ origin: 'http://x', token: 't', gen: 1 }, 'start'),
    ).rejects.toThrow(/2\.7\.2/);
    await adapter.dispose();
  });

  it('无关 request_id 的 response 不得误当 subscribe 回执（按 request_id 关联）', async () => {
    const { adapter, as, events, socket } = makeWireAdapter('2.7.2');
    const subscribeId = JSON.parse(socket.sent[0]!).request_id as string;
    as.subscriptions.onResponse({ type: 'response', request_id: 'other-id', code: 0 });
    expect(socket.sent).toHaveLength(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    as.subscriptions.onResponse({ type: 'response', request_id: subscribeId, code: 0 });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    await adapter.dispose();
  });

  it('v1 subscribe 2s 无 response → 重发一次 subscribe，再超时显式 error（不降级）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, events, socket } = makeWireAdapter('2.7.2');
      expect(socket.sent.filter((x) => JSON.parse(x).type === 'subscribe')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(socket.sent.filter((x) => JSON.parse(x).type === 'subscribe')).toHaveLength(2);
      expect(events.some((e) => e.type === 'error')).toBe(false);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(events.some((e) => e.type === 'error')).toBe(true);
      expect(socket.closed).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('v1 response 非 0 错误码（首次失败重试一次，再失败显式 reject error）', async () => {
    const { adapter, as, events, socket } = makeWireAdapter('2.7.2');
    const firstId = JSON.parse(socket.sent[0]!).request_id as string;
    as.subscriptions.onResponse({ type: 'response', request_id: firstId, code: 50000, msg: 'boom' });
    expect(socket.sent).toHaveLength(2);
    const secondId = JSON.parse(socket.sent[1]!).request_id as string;
    as.subscriptions.onResponse({ type: 'response', request_id: secondId, code: 50000, msg: 'boom' });
    expect(events.some((e) => e.type === 'error')).toBe(true);
    await adapter.dispose();
  });

  it('KAP 1.0 session 广播带 pending_interaction → 重发 subscribe 触发 pending 回放', async () => {
    const { adapter, as, socket } = makeWireAdapter('2.7.2');
    expect(socket.sent.filter((x) => JSON.parse(x).type === 'subscribe')).toHaveLength(1);
    // 2.7.2 的真实形状：无顶层 session_id（全局广播），pending_interaction 在 session 内。
    as.onWsMessage({
      type: 'session',
      change: 'updated',
      session: { id: 'sess-1', activity: 'idle', pending_interaction: 'approval' },
    });
    expect(socket.sent.filter((x) => JSON.parse(x).type === 'subscribe')).toHaveLength(2);
    await adapter.dispose();
  });

  it('v1 agent.status.updated.awaiting_approval → 重发 subscribe 补拉', async () => {
    const { adapter, as, socket } = makeWireAdapter('2.7.2');
    as.onEvent('agent.status.updated', { phase: { kind: 'awaiting_approval' } });
    expect(socket.sent.filter((x) => JSON.parse(x).type === 'subscribe')).toHaveLength(2);
    await adapter.dispose();
  });

  it('v1 40401 重试两次后显式 error + 终止，不静默', async () => {
    const { adapter, as, events, socket } = makeWireAdapter('2.7.2');
    as.api = async (method, path) => {
      if (method === 'GET' && path.startsWith('/sessions/sess-1')) return { archived: false };
      return {};
    };
    for (let i = 0; i < 3; i += 1) {
      const id = JSON.parse(socket.sent.at(-1)!).request_id as string;
      as.subscriptions.onResponse({ type: 'response', request_id: id, code: 40401, msg: 'not found' });
      const latestId = JSON.parse(socket.sent.at(-1)!).request_id as string;
      if (latestId !== id) {
        as.subscriptions.onResponse({ type: 'response', request_id: latestId, code: 40401, msg: 'not found' });
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(events.some((e) => e.type === 'error' && e.message.includes('会话'))).toBe(true);
    expect((as as unknown as { terminatedByEngine: boolean }).terminatedByEngine).toBe(true);
    await adapter.dispose();
  });
});

describe('KimiKapAdapter 对账/状态/收卡/reset 差分（B4/B5/B6/B7/B8）', () => {
  it('B4：session GET 抛错或缺 main_turn_active 字段时保持 active（不误收）', async () => {
    for (const sess of [undefined, {}] as const) {
      const { adapter, as } = makeEventAdapter();
      let settled = false;
      const done = new Promise<string>((resolve) => {
        (as as unknown as { active: unknown }).active = {
          promptId: 'msg-plain-1',
          localTurn: 1,
          resolve,
          turnFloor: undefined,
          submitDone: true,
        };
      }).then((r) => {
        settled = true;
        return r;
      });
      as.api = async (method, path) => {
        if (path.endsWith('/prompts')) return { active: null, queued: [] };
        if (path === '/sessions/sess-1') {
          if (sess === undefined) throw new Error('transient network');
          return sess;
        }
        return {};
      };
      await (as as unknown as { reconcileActivePrompt(): Promise<void> }).reconcileActivePrompt();
      await new Promise((r) => setTimeout(r, 0));
      expect(settled).toBe(false);
      await adapter.dispose();
      await done;
    }
  });

  it('B5：v2 approval 应答成功且 active 在 → session.status=running', async () => {
    const { adapter, as, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-a1',
        request: { tool_name: 'Shell', action: 'execute', tool_input_display: { kind: 'command', command: 'ls' } },
      }),
    );
    (as as unknown as { active: unknown }).active = {
      promptId: 'p1',
      localTurn: 1,
      resolve: () => undefined,
      turnFloor: undefined,
      submitDone: true,
    };
    adapter.answerPermission('int-a1', 'approve');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-a1')).toBe(true);
    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['awaiting', 'running']);
    await adapter.dispose();
  });

  it('B5：v2 question 最后一答成功且 active 在 → running；跨宿主 ended 同口径', async () => {
    const { adapter, as, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-q1',
        kind: 'question',
        request: { questions: [{ id: 'q_0', question: '选一个', options: [{ id: 'opt_0_0', label: 'A' }] }] },
      }),
    );
    (as as unknown as { active: unknown }).active = {
      promptId: 'p1',
      localTurn: 1,
      resolve: () => undefined,
      turnFloor: undefined,
      submitDone: true,
    };
    adapter.answerPermission('int-q1#0', 'opt_0_0');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['awaiting', 'running']);

    events.length = 0;
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-a2',
        request: { tool_name: 'Shell', action: 'execute', tool_input_display: { kind: 'command', command: 'pwd' } },
      }),
    );
    as.onWsMessage(interactionFrame({ interaction_id: 'int-a2', status: 'ended', kind: 'approval', outcome: 'approved' }));
    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['awaiting', 'running']);
    await adapter.dispose();
  });

  it('M4：审批过期只提示不静默 resolved，且 watchdog 恢复（不永久 pause）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T00:00:00.000Z'));
    try {
      const { adapter, as, events } = makeV2Adapter();
      const watchdog = as.turnWatchdog;
      const pause = vi.spyOn(watchdog, 'pause');
      const resume = vi.spyOn(watchdog, 'resume');
      as.onWsMessage(
        interactionFrame({
          interaction_id: 'int-exp',
          request: {
            tool_name: 'Shell',
            action: 'execute',
            tool_input_display: { kind: 'command', command: 'ls' },
            expires_at: '2026-10-30T00:00:01.000Z',
          },
        }),
      );
      expect(pause).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(resume).toHaveBeenCalled();
      expect(as.pendingApprovals.has('int-exp')).toBe(true);
      expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-exp')).toBe(false);
      expect(notices(events).some((n) => n.text.includes('时限'))).toBe(true);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('B6：turns 快照里的 tool_call ended 不再收卡（只认权威源）；权威列表缺席才收卡；resetAll 收卡', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const nowIso = '2026-11-16T00:00:00.000Z';
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-b1',
        request: { tool_name: 'Shell', action: 'execute', tool_input_display: { kind: 'command', command: 'ls' } },
      }),
    );
    expect(as.pendingApprovals.has('int-b1')).toBe(true);
    events.length = 0;
    as.onWsMessage({
      type: 'turns',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      has_more: false,
      turns: [
        {
          turn_id: 't_b1',
          ordinal: 0,
          kind: 'agent',
          status: 'ended',
          outcome: 'completed',
          started_at: nowIso,
          ended_at: nowIso,
          steps: [],
          items: [
            {
              type: 'tool_call',
              item_id: 'tc-b1',
              status: 'ended',
              outcome: 'completed',
              created_at: nowIso,
              name: 'Shell',
              started_at: nowIso,
              ended_at: nowIso,
              interaction_id: 'int-b1',
            },
          ],
        },
      ],
    });
    // transcript 快照里的 tool_call ended 只说明工具卡结束，不是 interaction 终态。
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);
    expect(as.pendingApprovals.has('int-b1')).toBe(true);

    // 权威 pending 列表缺席（transcript.pending_interactions 返回空集）才收卡。
    as.api = async (method, path) => {
      if (method === 'GET' && path.startsWith('/sessions/sess-1/transcript')) {
        return { pending_interactions: [] };
      }
      return {};
    };
    as.reconcileInteractions();
    await new Promise((r) => setTimeout(r, 0));
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-b1')).toBe(true);
    expect(as.pendingApprovals.size).toBe(0);

    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-b2',
        request: { tool_name: 'Shell', action: 'execute', tool_input_display: { kind: 'command', command: 'ls' } },
      }),
    );
    events.length = 0;
    as.interactionIngress.resetAll();
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-b2')).toBe(true);
    expect(as.pendingApprovals.size).toBe(0);
    await adapter.dispose();
  });

  it('B6：失败/中断工具只触发一次权威对账，不自行收卡；同代同交互去重', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const calls: string[] = [];
    as.api = async (method, path) => {
      calls.push(`${method} ${path}`);
      return { pending_interactions: ['int-live'] };
    };
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-24T00:00:00.000Z',
      turn: {
        turn_id: 't-fail',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: '2026-11-24T00:00:00.000Z',
        steps: [],
      },
    });
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-live',
        request: { tool_name: 'Shell', action: 'execute' },
      }),
    );
    const failedToolFrame = (itemId: string) => ({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-24T00:00:00.000Z',
      turn_id: 't-fail',
      item: {
        type: 'tool_call',
        item_id: itemId,
        status: 'ended',
        outcome: 'failed',
        created_at: '2026-11-24T00:00:00.000Z',
        started_at: '2026-11-24T00:00:00.000Z',
        ended_at: '2026-11-24T00:00:00.000Z',
        name: 'Shell',
        interaction_id: 'int-fail',
      },
    });
    as.onWsMessage(failedToolFrame('tc-fail-1'));
    as.onWsMessage(failedToolFrame('tc-fail-2'));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c === 'GET /sessions/sess-1/transcript?agent_id=main&page_size=1')).toHaveLength(1);
    // 服务端仍报告 pending：不收卡、不伪造终态。
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-fail')).toBe(false);
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-live')).toBe(false);
    await adapter.dispose();
  });

  it('B6：墓碑来源冲突 —— reconcile 缺席后再来权威 pending 必须发高危审计；answered 短尾只普通去重', async () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, events } = makeV2Adapter();
      as.api = async (method, path) => {
        if (method === 'GET' && path.startsWith('/sessions/sess-1/transcript')) {
          return { pending_interactions: [] };
        }
        return {};
      };
      as.onWsMessage(
        interactionFrame({ interaction_id: 'int-absent', request: { tool_name: 'Shell', action: 'execute' } }),
      );
      as.reconcileInteractions();
      await new Promise((r) => setTimeout(r, 0));
      expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-absent')).toBe(true);

      // 服务端重发权威 pending：本地已按缺席收掉 → 高危冲突审计，绝不复活卡片。
      as.onWsMessage(
        interactionFrame({ interaction_id: 'int-absent', request: { tool_name: 'Shell', action: 'execute' } }),
      );
      expect(
        events.filter((e) => e.type === 'permission.request' && e.requestId === 'int-absent'),
      ).toHaveLength(1);
      const conflicts = audit.mock.calls.filter((c) => String(c[1]) === 'interaction-tombstone-replay-conflict');
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.[3]).toEqual({
        sessionId: 'sess-1',
        id: 'int-absent',
        kind: 'approval',
        source: 'reconcile-absent',
        count: 1,
      });

      // 成功 POST 的 answered 墓碑：短尾 pending 只是普通去重，不升级为冲突。
      as.onWsMessage(
        interactionFrame({ interaction_id: 'int-answer', request: { tool_name: 'Shell', action: 'execute' } }),
      );
      adapter.answerPermission('int-answer', 'approve');
      await new Promise((r) => setTimeout(r, 0));
      as.onWsMessage(
        interactionFrame({ interaction_id: 'int-answer', request: { tool_name: 'Shell', action: 'execute' } }),
      );
      expect(
        events.filter((e) => e.type === 'permission.request' && e.requestId === 'int-answer'),
      ).toHaveLength(1);
      expect(audit.mock.calls.filter((c) => String(c[1]) === 'interaction-tombstone-replay-conflict')).toHaveLength(1);
      expect(audit.mock.calls.filter((c) => String(c[1]) === 'interaction-tombstoned').at(-1)?.[3]).toMatchObject({
        id: 'int-answer',
        source: 'answered',
      });
      await adapter.dispose();
    } finally {
      audit.mockRestore();
    }
  });

  it('定性终态错误收卡不回带 registry 未确认答案（authoritative-ended 裸 resolved）', async () => {
    const { adapter, as, events } = makeV2Adapter();
    as.api = async (method, path) => {
      if (method === 'POST' && path === '/sessions/sess-1/interactions/question_term') {
        throw Object.assign(new Error('interaction not found'), { code: 40404 });
      }
      return {};
    };
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'question_term',
        kind: 'question',
        tool_call_id: 'tc-term',
        request: {
          questions: [{ id: 'q_0', question: 'Q', options: [{ id: 'opt_0_0', label: 'A' }] }],
        },
      }),
    );
    adapter.answerPermission('question_term#0', 'opt_0_0');
    await new Promise((r) => setTimeout(r, 0));
    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.requestId).toBe('question_term#0');
    expect(resolved[0]?.optionId).toBeUndefined();
    expect(resolved[0]?.note).toBeUndefined();
    await adapter.dispose();
  });

  it('最后题答案 POST 在途→dismiss 成功：裸 resolved/local-cancel；迟到 answer 2xx 不回带', async () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, calls, events } = makeV2Adapter();
      let releaseAnswer: (() => void) | undefined;
      as.api = async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'POST' && path === '/sessions/sess-1/interactions/question_dismiss') {
          if (body?.dismissed === true) return {};
          return new Promise((resolve) => {
            releaseAnswer = () => resolve({});
          });
        }
        return {};
      };
      const pendingQuestion = interactionFrame({
        interaction_id: 'question_dismiss',
        kind: 'question',
        tool_call_id: 'tc-dismiss',
        request: {
          questions: [{ id: 'q_0', question: 'Q', options: [{ id: 'opt_0_0', label: 'A' }] }],
        },
      });
      as.onWsMessage(pendingQuestion);
      adapter.answerPermission('question_dismiss#0', 'opt_0_0');
      await new Promise((r) => setTimeout(r, 0));
      expect(
        calls.find((c) => c.path === '/sessions/sess-1/interactions/question_dismiss')?.body,
      ).toEqual({
        kind: 'question',
        answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } },
        method: 'click',
      });
      events.length = 0;

      // 答案 POST 仍在途，用户 dismiss：dismiss POST 成功 → 裸取消，绝不回带 registry 里的答案。
      adapter.answerPermission('question_dismiss#0');
      await new Promise((r) => setTimeout(r, 0));
      const dismissCall = calls.filter(
        (c) => c.path === '/sessions/sess-1/interactions/question_dismiss',
      ).at(-1);
      expect(dismissCall?.body).toEqual({ kind: 'question', dismissed: true });
      const resolved = events.filter(
        (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
      );
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.requestId).toBe('question_dismiss#0');
      expect(resolved[0]?.optionId).toBeUndefined();
      expect(resolved[0]?.note).toBeUndefined();

      // 迟到的 answers POST 2xx：hit=false，只审计 unknown，不二次 resolved、不改 tombstone。
      releaseAnswer?.();
      await new Promise((r) => setTimeout(r, 0));
      expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(1);
      expect(audit.mock.calls.some((c) => String(c[1]) === 'interaction-resolve-unknown')).toBe(true);

      as.onWsMessage(pendingQuestion);
      await new Promise((r) => setTimeout(r, 0));
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(0);
      expect(
        audit.mock.calls.filter((c) => String(c[1]) === 'interaction-tombstoned').at(-1)?.[3],
      ).toMatchObject({ id: 'question_dismiss', source: 'local-cancel' });
      await adapter.dispose();
    } finally {
      audit.mockRestore();
    }
  });

  it('对账 HTTP 失败不消费一次性去重键：同交互下一次失败帧仍会重试', async () => {
    const { adapter, as, events } = makeV2Adapter();
    let attempts = 0;
    as.api = async (method, path) => {
      if (method === 'GET' && path.startsWith('/sessions/sess-1/transcript')) {
        attempts += 1;
        if (attempts === 1) throw new Error('network down');
        return { pending_interactions: ['int-retry'] };
      }
      return {};
    };
    as.onWsMessage(
      interactionFrame({ interaction_id: 'int-retry', request: { tool_name: 'Shell', action: 'execute' } }),
    );
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-24T04:20:00.000Z',
      turn: {
        turn_id: 't_retry',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: '2026-11-24T04:20:00.000Z',
        steps: [],
      },
    });
    const failedTool = (itemId: string) => ({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-24T04:20:00.000Z',
      turn_id: 't_retry',
      item: {
        type: 'tool_call',
        item_id: itemId,
        status: 'ended',
        outcome: 'failed',
        created_at: '2026-11-24T04:20:00.000Z',
        started_at: '2026-11-24T04:20:00.000Z',
        ended_at: '2026-11-24T04:20:00.000Z',
        name: 'Shell',
        interaction_id: 'int-retry',
      },
    });
    as.onWsMessage(failedTool('tc-retry-1'));
    await vi.waitFor(() => expect(attempts).toBe(1));
    // 等第一次 HTTP 失败结算（callback false 释放 pending 键）后再发第二次。
    await new Promise((r) => setTimeout(r, 20));
    as.onWsMessage(failedTool('tc-retry-2'));
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);
    await adapter.dispose();
  });

  it('显式停止：pending 审批/提问零 interaction POST，resolved 全为裸取消', async () => {
    const { adapter, as, calls, events } = makeV2Adapter();
    as.bgTurn = { localTurn: 1, startedAt: Date.now() };
    as.onWsMessage(
      interactionFrame({ interaction_id: 'int-ap-cancel', request: { tool_name: 'Shell', action: 'execute' } }),
    );
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'question_cancel',
        kind: 'question',
        tool_call_id: 'tc-cancel',
        request: {
          questions: [{ id: 'q_0', question: 'Q', options: [{ id: 'opt_0_0', label: 'A' }] }],
        },
      }),
    );
    expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(2);
    calls.length = 0;
    events.length = 0;

    await adapter.cancel();

    expect(calls.filter((c) => c.path.includes('/interactions/'))).toEqual([]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /sessions/sess-1:cancel']);
    const resolved = events.filter(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
    );
    expect(resolved.map((e) => e.requestId)).toEqual(['question_cancel#0', 'int-ap-cancel']);
    for (const event of resolved) {
      expect(event.optionId).toBeUndefined();
      expect(event.note).toBeUndefined();
    }
    await adapter.dispose();
  });

  it('回合末清理：答案 POST 在途→turn.ended 只发一次裸取消；迟到 2xx/重放 pending 不复活', async () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, calls, events } = makeV2Adapter();
      const nowIso = '2026-11-24T04:00:00.000Z';
      let releasePost: (() => void) | undefined;
      as.api = async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'POST' && path === '/sessions/sess-1/prompts') return { prompt_id: 'p-late' };
        if (method === 'POST' && path === '/sessions/sess-1/interactions/question_late') {
          return new Promise((resolve) => {
            releasePost = () => resolve({});
          });
        }
        return {};
      };
      const promptPromise = adapter.prompt('test');
      await new Promise((r) => setTimeout(r, 0));
      as.onWsMessage({
        type: 'turn.started',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: { turn_id: 't_late', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
      });
      as.onWsMessage({
        type: 'item.ended',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn_id: 't_late',
        item: {
          type: 'user_message',
          item_id: 'u_late',
          status: 'ended',
          outcome: 'completed',
          created_at: nowIso,
          prompt_ids: ['p-late'],
          placement: 'opener',
          origin: { kind: 'user' },
          text: 'test',
        },
      });
      const pendingQuestion = interactionFrame({
        interaction_id: 'question_late',
        kind: 'question',
        tool_call_id: 'tc-late',
        request: {
          questions: [{ id: 'q_0', question: 'Q', options: [{ id: 'opt_0_0', label: 'A' }] }],
        },
      });
      as.onWsMessage(pendingQuestion);
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
      adapter.answerPermission('question_late#0', 'opt_0_0');
      await new Promise((r) => setTimeout(r, 0));
      expect(calls.some((c) => c.path === '/sessions/sess-1/interactions/question_late')).toBe(true);

      events.length = 0;
      as.onWsMessage({
        type: 'turn.ended',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: {
          turn_id: 't_late',
          ordinal: 1,
          kind: 'agent',
          status: 'ended',
          outcome: 'completed',
          started_at: nowIso,
          ended_at: nowIso,
          steps: [],
        },
      });
      await promptPromise;
      await new Promise((r) => setTimeout(r, 0));
      const cancelled = events.filter(
        (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved',
      );
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]?.requestId).toBe('question_late#0');
      expect(cancelled[0]?.optionId).toBeUndefined();
      expect(cancelled[0]?.note).toBeUndefined();

      // 答案 POST 迟到成功：hit=false，绝不把取消覆盖成 answered，也不二次 resolved。
      releasePost?.();
      await new Promise((r) => setTimeout(r, 0));
      expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(0);
      expect(audit.mock.calls.some((c) => String(c[1]) === 'interaction-resolve-unknown')).toBe(true);

      // 服务端重放 pending：local-cancel tombstone 挡住，不复活卡片（审计可查）。
      as.onWsMessage(pendingQuestion);
      await new Promise((r) => setTimeout(r, 0));
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(0);
      expect(audit.mock.calls.some((c) => String(c[1]) === 'interaction-tombstoned')).toBe(true);
      await adapter.dispose();
    } finally {
      audit.mockRestore();
    }
  });

  it('失败工具先于 pending：本地无卡不消费去重键，pending 到达后补触发 transcript 对账', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const gets: string[] = [];
    as.api = async (method, path) => {
      if (method === 'GET' && path.startsWith('/sessions/sess-1/transcript')) {
        gets.push(path);
        return { pending_interactions: ['int-fail-late'] };
      }
      return {};
    };
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-24T04:10:00.000Z',
      turn: {
        turn_id: 't_fail_first',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: '2026-11-24T04:10:00.000Z',
        steps: [],
      },
    });
    as.onWsMessage({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-24T04:10:00.000Z',
      turn_id: 't_fail_first',
      item: {
        type: 'tool_call',
        item_id: 'tc-fail-late',
        status: 'ended',
        outcome: 'failed',
        created_at: '2026-11-24T04:10:00.000Z',
        started_at: '2026-11-24T04:10:00.000Z',
        ended_at: '2026-11-24T04:10:00.000Z',
        name: 'Shell',
        interaction_id: 'int-fail-late',
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(gets).toEqual([]);

    as.onWsMessage(
      interactionFrame({ interaction_id: 'int-fail-late', request: { tool_name: 'Shell', action: 'execute' } }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(gets).toEqual(['/sessions/sess-1/transcript?agent_id=main&page_size=1']);
    expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);
    await adapter.dispose();
  });

  it('生产 onGenerationChanged：onReset 期间用旧代盖章，新代 pending 命中旧代 local-cancel 走高危冲突', async () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, events } = makeV2Adapter();
      as.wireGen = 1;
      const frame = interactionFrame({
        interaction_id: 'int-gen',
        request: { tool_name: 'Shell', action: 'execute' },
      });
      as.onWsMessage(frame);
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
      events.length = 0;

      as.wireGen = 2;
      as.wsClient.host.onGenerationChanged();
      const resolved = events.filter((e) => e.type === 'permission.resolved');
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ requestId: 'int-gen' });
      expect((resolved[0] as Extract<EngineEvent, { type: 'permission.resolved' }>).optionId).toBeUndefined();

      as.onWsMessage(frame);
      // 新代 pending 被旧代 tombstone 挡住：不复活卡片（events 在换代码前已清空）。
      expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(0);
      const conflicts = audit.mock.calls.filter(
        (c) => String(c[1]) === 'interaction-tombstone-replay-conflict',
      );
      expect(conflicts.at(-1)?.[3]).toEqual({
        sessionId: 'sess-1',
        id: 'int-gen',
        kind: 'approval',
        source: 'local-cancel',
        count: 1,
      });
      await adapter.dispose();
    } finally {
      audit.mockRestore();
    }
  });

  it('B6：ingress 换代丢状态后，同 id ended 仍按 adapter 已知卡收掉', async () => {
    const { adapter, as, events } = makeV2Adapter();
    as.onWsMessage(
      interactionFrame({
        interaction_id: 'int-b3',
        request: { tool_name: 'Shell', action: 'execute', tool_input_display: { kind: 'command', command: 'ls' } },
      }),
    );
    const ingress = as.interactionIngress;
    ingress.approvals.clear();
    ingress.kinds.clear();
    ingress.frameCounts.clear();
    events.length = 0;
    as.onWsMessage(interactionFrame({ interaction_id: 'int-b3', status: 'ended', kind: 'approval', outcome: 'approved' }));
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-b3')).toBe(true);
    await adapter.dispose();
  });

  it('B7：cron live turn 后 agent 转 idle → 2s 后 turn.ended(background)', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeV2Adapter();
      const nowIso = '2026-11-16T00:00:00.000Z';
      as.onWsMessage({
        type: 'turn.started',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: {
          turn_id: 't_cron',
          ordinal: 1,
          kind: 'agent',
          status: 'running',
          started_at: nowIso,
          steps: [],
        },
      });
      as.onWsMessage({
        type: 'item.ended',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn_id: 't_cron',
        item: {
          type: 'user_message',
          item_id: 'u_cron',
          status: 'ended',
          created_at: nowIso,
          prompt_ids: [],
          placement: 'opener',
          origin: {
            kind: 'cron',
            job_id: 'job-1',
            schedule: '* * * * *',
            recurring: true,
            coalesced_count: 0,
            stale: false,
          },
          text: 'cron tick',
          attachments: [],
          skills: [],
        },
      });
      expect(events.some((e) => e.type === 'turn.started')).toBe(true);
      events.length = 0;
      as.onWsMessage({
        type: 'agent',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        status: 'idle',
        compacting: false,
        plan_mode: false,
        swarm_mode: false,
        tower_mode: false,
      });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(events.some((e) => e.type === 'turn.ended' && e.stopReason === 'background')).toBe(true);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  const seedDetachedShell = (as: AdapterInternals & V2Internals): void =>
    as.onWsMessage({
      type: 'task',
      session_id: 'sess-1',
      agent_id: 'main',
      task_id: 'task-bg',
      kind: 'shell',
      status: 'running',
      detached: true,
      description: '后台 shell',
    });
  const sendTurnsSnapshot = (as: AdapterInternals & V2Internals, turns: Json[] = []): void =>
    as.onWsMessage({
      type: 'turns',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-16T00:00:00.000Z',
      turns,
      has_more: false,
    });

  it('T2-e：2.6 真形状 turns 快照（无 tasks）不清扫在跑任务', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeV2Adapter();
      seedDetachedShell(as);
      expect(events.some((e) => e.type === 'background.status' && e.change === 'started')).toBe(true);
      events.length = 0;
      sendTurnsSnapshot(as, []);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(events.some((e) => e.type === 'background.status' && e.change === 'terminated')).toBe(false);
      expect((adapter as unknown as { bg: { alive: number } }).bg.alive).toBe(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2-f：权威空集 task.list 仍清扫缺席的 running detached 任务', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeV2Adapter();
      seedDetachedShell(as);
      events.length = 0;
      as.onWsMessage({
        type: 'task.list',
        session_id: 'sess-1',
        agent_id: 'main',
        tasks: [],
      });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(events.some((e) => e.type === 'background.status' && e.change === 'terminated')).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === 'background.task.settled' && e.taskId === 'kimi:task-bg' && e.status === 'lost',
        ),
      ).toBe(true);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('B1：task.list 无 parentRef 子代理立即出卡；未登记卡不参与权威缺席清扫（F5）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeV2Adapter();
      as.onWsMessage({
        type: 'task.list',
        session_id: 'sess-1',
        agent_id: 'main',
        tasks: [
          {
            task_id: 'task-cold',
            kind: 'subagent',
            status: 'running',
            detached: false,
            description: '冷启动子代理',
            child_agent_id: 'child-cold',
          },
        ],
      });
      const cards = (): Array<Extract<EngineEvent, { type: 'tool.upsert' }>> =>
        events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
      expect(cards().some((e) => e.toolCallId === 'subagent:child-cold' && e.status === 'in_progress')).toBe(true);
      events.length = 0;
      as.onWsMessage({
        type: 'task.list',
        session_id: 'sess-1',
        agent_id: 'main',
        tasks: [],
      });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(cards().some((e) => e.toolCallId === 'subagent:child-cold' && e.status === 'failed')).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('普通回合 idle 后自动压缩仍在跑：2s 不得合成取消，完成回执同卡收尾', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeV2Adapter();
      const nowIso = '2026-11-16T00:00:00.000Z';
      as.onWsMessage({
        type: 'agent',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        status: 'running',
        compacting: true,
        plan_mode: false,
        swarm_mode: false,
        tower_mode: false,
      });
      const started = events.find(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolKind === 'compact',
      );
      expect(started?.status).toBe('in_progress');
      as.onWsMessage({
        type: 'agent',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        status: 'idle',
        compacting: false,
        plan_mode: false,
        swarm_mode: false,
        tower_mode: false,
      });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(events.some((e) => e.type === 'tool.upsert' && e.title?.includes('引擎端取消'))).toBe(false);
      expect((as as unknown as { compactTurn?: number }).compactTurn).toBeDefined();
      as.onWsMessage({
        type: 'turn.started',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: {
          turn_id: 't_sys',
          ordinal: 1,
          kind: 'system',
          status: 'running',
          started_at: nowIso,
          steps: [],
        },
      });
      as.onWsMessage({
        type: 'item.ended',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn_id: 't_sys',
        item: {
          type: 'system',
          item_id: 'cmp-done',
          kind: 'compaction',
          trigger: 'manual',
          status: 'ended',
          created_at: nowIso,
          tokens_before: 827_000,
          tokens_after: 49_600,
        },
      });
      const completed = events.filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolKind === 'compact',
      );
      expect(completed).toHaveLength(2);
      expect(completed[1]).toMatchObject({ toolCallId: started!.toolCallId, status: 'completed' });
      expect(completed[1]!.title).toContain('已压缩上下文');
      expect((as as unknown as { compactTurn?: number }).compactTurn).toBeUndefined();
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('B7：transcript-reset 缺失压缩结局只报结果未知；迟到 completed 仍收尾原卡', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeV2Adapter();
      const nowIso = '2026-11-16T00:00:00.000Z';
      as.onWsMessage({
        type: 'agent',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        status: 'running',
        compacting: true,
        plan_mode: false,
        swarm_mode: false,
        tower_mode: false,
      });
      expect((as as unknown as { compactTurn?: number }).compactTurn).toBeDefined();
      events.length = 0;
      as.onEvent('compaction.cancelled', { cause: 'transcript-reset' });
      expect(events.some((e) => e.type === 'turn.ended' && e.backgroundKind === 'compact')).toBe(true);
      expect((as as unknown as { compactTurn?: number }).compactTurn).toBeUndefined();
      const unknown = events.find(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.title?.includes('上下文压缩') === true,
      );
      expect(unknown?.title).toBe('上下文压缩结果未知（会话投影已重置）');
      const endCount = events.filter((e) => e.type === 'turn.ended' && e.backgroundKind === 'compact').length;
      as.onWsMessage({
        type: 'turn.started',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn: {
          turn_id: 't_sys2',
          ordinal: 2,
          kind: 'system',
          status: 'running',
          started_at: nowIso,
          steps: [],
        },
      });
      as.onWsMessage({
        type: 'item.ended',
        session_id: 'sess-1',
        agent_id: 'main',
        event_created_at: nowIso,
        turn_id: 't_sys2',
        item: {
          type: 'system',
          item_id: 'cmp-2',
          kind: 'compaction',
          trigger: 'manual',
          status: 'ended',
          created_at: nowIso,
          tokens_before: 827_000,
          tokens_after: 49_600,
        },
      });
      expect(unknown).toMatchObject({ toolKind: 'compact', status: 'canceled' });
      const completed = events.filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolKind === 'compact' && e.status === 'completed',
      );
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ toolCallId: unknown!.toolCallId, status: 'completed' });
      expect(completed[0]!.title).toContain('已压缩上下文');
      expect(events.filter((e) => e.type === 'turn.ended' && e.backgroundKind === 'compact')).toHaveLength(endCount);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('B4：turns.failed 只按 agent catch-up；child 回补不动 main', async () => {
    const { adapter, as } = makeV2Adapter();
    const nowIso = '2026-11-16T00:00:00.000Z';
    const calls: string[] = [];
    as.api = async (_method, path) => {
      calls.push(path);
      if (path.includes('/turns')) return { turns: [], has_more: false };
      return {};
    };
    as.onWsMessage({
      type: 'turns.failed',
      session_id: 'sess-1',
      agent_id: 'child',
      event_created_at: nowIso,
      code: 50000,
      msg: 'err',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((p) => p.includes('/agents/child/turns'))).toBe(true);
    expect(calls.some((p) => p.includes('/agents/main/turns'))).toBe(false);

    as.onWsMessage({
      type: 'turns.failed',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      code: 50000,
      msg: 'err',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((p) => p.includes('/agents/main/turns'))).toBe(true);
    await adapter.dispose();
  });

  it('B8：ISO startedAt 冷启动 turns 不启动，首个 live item 才 turn.started', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const nowIso = '2026-10-30T12:00:00.000Z';
    (as as unknown as { attachedAt: number }).attachedAt = Date.parse(nowIso);
    as.onWsMessage({
      type: 'turns',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      has_more: false,
      turns: [
        {
          turn_id: 't_1',
          ordinal: 1,
          kind: 'agent',
          status: 'running',
          started_at: '2026-10-30T11:00:00.000Z',
          steps: [],
          items: [],
        },
      ],
    });
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
    as.onWsMessage({
      type: 'item.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_1',
      item: {
        type: 'assistant_message',
        item_id: 'a_1',
        status: 'running',
        created_at: nowIso,
        text: 'resume live',
      },
    });
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    await adapter.dispose();
  });
});

describe('KimiKapAdapter v1 长工具输出 / resync / meta 身份 / legacy error（B3/B4/M5/M6）', () => {
  it('B3：v1 主 agent tool.result 5000+ 字符全文进入卡（不按 legacy 4000 截断）', async () => {
    const { adapter, as, events } = makeV2Adapter();
    const nowIso = '2026-11-16T00:00:00.000Z';
    const long = 'x'.repeat(5_001);
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: {
        turn_id: 't_long',
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: nowIso,
        steps: [],
      },
    });
    as.onWsMessage({
      type: 'item.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_long',
      item: {
        type: 'tool_call',
        item_id: 'tc-long',
        status: 'running',
        created_at: nowIso,
        name: 'Bash',
        input: { command: 'cat' },
        started_at: nowIso,
      },
    });
    as.onWsMessage({
      type: 'item.ended',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn_id: 't_long',
      item: {
        type: 'tool_call',
        item_id: 'tc-long',
        status: 'ended',
        outcome: 'completed',
        created_at: nowIso,
        name: 'Bash',
        started_at: nowIso,
        ended_at: nowIso,
        output: long,
      },
    });
    const card = events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
      .filter((e) => e.toolCallId === 'tc-long')
      .at(-1);
    expect((card?.content as { text?: string } | undefined)?.text?.length).toBe(5_001);
    await adapter.dispose();
  });

  it('B4：KapTranscriptCatchup 按 agent 拉取 Conversation v1 turns 页', async () => {
    const pages: Array<{ agentId: string; count: number; hasMore: boolean }> = [];
    const paths: string[] = [];
    const catchup = new KapTranscriptCatchup({
      sessionId: () => 'sess-1',
      api: async (_method, path) => {
        paths.push(path);
        return {
          turns: [{ turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', started_at: '2026-11-16T00:00:00Z', steps: [], items: [] }],
          has_more: false,
        };
      },
      applyTurnsPage: (agentId, turns, hasMore) =>
        pages.push({ agentId, count: turns.length, hasMore }),
      audit: () => undefined,
      notice: () => undefined,
    });
    await catchup.run('child', 'turns-failed');
    await catchup.run('main', 'resync');
    expect(paths[0]).toBe('/sessions/sess-1/agents/child/turns?page_size=50');
    expect(paths[1]).toBe('/sessions/sess-1/agents/main/turns?page_size=50');
    expect(pages).toEqual([
      { agentId: 'child', count: 1, hasMore: false },
      { agentId: 'main', count: 1, hasMore: false },
    ]);
  });

  it('M5：legacy error 的 retryable 缺省必须回落整码表 transient=true', async () => {
    const { adapter, as, events } = makeEventAdapter();
    as.onEvent('error', { code: 'provider.rate_limit', message: 'rate limited' });
    const error = events.find((e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error');
    expect(error?.transient).toBe(true);
    expect(error?.source).toBe('provider');
    await adapter.dispose();
  });

  it('M6：meta 失败不覆盖上次成功身份；startedAt 变化触发 wireGen 换代', async () => {
    const { adapter } = makeEventAdapter();
    const meta = (over: Json): Json => ({ capabilities: {}, fetchedAt: Date.now(), ...over });
    const seq = [
      meta({ serverVersion: '2.7.2', serverId: 'srv-1', startedAt: 't1' }),
      meta({ failure: 'timeout' }),
      meta({ serverVersion: '2.7.2', serverId: 'srv-1', startedAt: 't2' }),
    ];
    const host = {
      fetchServerMeta: async () => seq.shift(),
    } as unknown as KapServerHost;
    const internals = adapter as unknown as {
      server?: unknown;
      wireGen: number;
      lastMeta?: Json;
      refreshWireProfile(server: { origin: string; token: string; gen: number }, reason: 'start' | 'reconnect'): Promise<boolean>;
    };
    internals.server = { origin: 'http://x', token: 't', gen: 1 };
    (adapter as unknown as { opts: { host: KapServerHost } }).opts.host = host;
    await internals.refreshWireProfile({ origin: 'http://x', token: 't', gen: 1 }, 'start');
    const firstGen = internals.wireGen;
    await internals.refreshWireProfile({ origin: 'http://x', token: 't', gen: 1 }, 'reconnect');
    expect(internals.wireGen).toBe(firstGen);
    expect(internals.lastMeta?.serverId).toBe('srv-1');
    const changed = await internals.refreshWireProfile({ origin: 'http://x', token: 't', gen: 1 }, 'reconnect');
    expect(changed).toBe(true);
    expect(internals.wireGen).toBe(firstGen + 1);
  });
});

describe('子代理历史补种 / 公开面 parity（A-04 / A-02）', () => {
  it('A-04：多页 + tool_call item 补种，超页上限显式提示并 audit', async () => {
    const calls: string[] = [];
    const entries: Array<{ kind: string; text?: string; toolCallId?: string; output?: string }> = [];
    const notices: string[] = [];
    const audits: string[] = [];
    const view = {
      stream: {
        pushText: (text: string) => entries.push({ kind: 'text', text }),
        pushNotice: (text: string) => {
          entries.push({ kind: 'notice', text });
          notices.push(text);
        },
        setLine: () => undefined,
        pushToolCall: (input: { toolCallId?: string; text?: string }) =>
          entries.push({ kind: 'tool_call', toolCallId: input.toolCallId, text: input.text }),
        pushToolResult: (input: { toolCallId?: string; output?: string }) =>
          entries.push({ kind: 'tool_result', toolCallId: input.toolCallId, output: input.output }),
      },
    };
    const history = new KapSubagentHistory({
      getView: () => view,
      api: async (_method, path) => {
        calls.push(path);
        const nowIso = '2026-11-16T00:00:00.000Z';
        if (calls.length === 1) {
          return {
            turns: [
              {
                turn_id: 't1',
                ordinal: 5,
                kind: 'agent',
                status: 'ended',
                started_at: nowIso,
                steps: [],
                items: [
                  { type: 'assistant_message', item_id: 'a1', status: 'ended', created_at: nowIso, text: '第一页' },
                  {
                    type: 'tool_call',
                    item_id: 'tc1',
                    status: 'ended',
                    outcome: 'completed',
                    created_at: nowIso,
                    started_at: nowIso,
                    name: 'Bash',
                    input: { command: 'ls' },
                    output: 'ok',
                  },
                ],
              },
            ],
            has_more: true,
          };
        }
        return {
          turns: [
            {
              turn_id: `t${10 - calls.length}`,
              ordinal: 10 - calls.length,
              kind: 'agent',
              status: 'ended',
              started_at: nowIso,
              steps: [],
              items: [],
            },
          ],
          has_more: true,
        };
      },
      pushNotice: (_v, text) => notices.push(text),
      markHistoryReady: () => undefined,
      audit: (kind) => audits.push(kind),
      sessionId: () => 'sess-1',
    });
    await history.seed('child-1');
    expect(calls.length).toBe(5);
    expect(calls[1]).toContain('before_ordinal=5');
    expect(entries.some((e) => e.kind === 'tool_call' && e.toolCallId === 'tc1')).toBe(true);
    expect(entries.some((e) => e.kind === 'tool_result' && e.output === 'ok')).toBe(true);
    expect(notices.some((n) => n.includes('更早的子代理历史'))).toBe(true);
    expect(audits).toContain('subagent-history-capped');
  });

  it('子代理历史补种：单页 REST 卡死超时后按失败处理并放行 live（markHistoryReady 必达）', async () => {
    const notices: string[] = [];
    const audits: string[] = [];
    let ready = 0;
    const history = new KapSubagentHistory({
      getView: () => ({
        stream: {
          pushText: () => undefined,
          pushNotice: () => undefined,
          setLine: () => undefined,
          pushToolCall: () => undefined,
          pushToolResult: () => undefined,
        },
      }),
      api: () => new Promise<Record<string, unknown>>(() => undefined),
      pushNotice: (_v, text) => notices.push(text),
      markHistoryReady: () => {
        ready += 1;
      },
      audit: (kind) => audits.push(kind),
      sessionId: () => 'sess-1',
      pageTimeoutMs: 20,
    });
    await history.seed('child-1');
    expect(ready).toBe(1);
    expect(audits).toContain('subagent-history-failed');
    expect(notices.some((n) => n.includes('子代理历史读取失败') || n.includes('Subagent history read failed'))).toBe(true);
  });

  it('A-02：真实 KapTranscriptStore 对齐 KapTranscriptStoreLike 核心公开面', () => {
    const store = new KapTranscriptStore();
    const names = [
      'reset',
      'stateOf',
      'allAgents',
      'turnOrdinal',
      'applyTurnsPage',
      'applyTurnHeader',
      'applyTurnUpdated',
      'applyItem',
      'applyItemUpdated',
      'applyItemDelta',
      'applyItemRemoved',
      'applyTurnsRemoved',
      'applyAgentFeed',
      'localTurn',
      'setLocalTurn',
    ];
    for (const name of names) {
      expect(typeof (store as unknown as Record<string, unknown>)[name]).toBe('function');
    }
  });

  it('setSteerBoundaryListener：仅主回合 prompt.steered / turn.steer / turn.step.completed 通知', async () => {
    const { adapter, as } = makeEventAdapter();
    as.mainAgentId = 'main';
    let boundaries = 0;
    adapter.setSteerBoundaryListener(() => {
      boundaries += 1;
    });

    as.onEvent('turn.step.completed', { agentId: 'sub-1', usage: {} });
    as.onEvent('prompt.steered', { agentId: 'sub-1' });
    expect(boundaries).toBe(0);

    as.onEvent('prompt.steered', { agentId: 'main' });
    as.onEvent('turn.steer', { agentId: 'main' });
    as.onEvent('turn.step.completed', { agentId: 'main', usage: {} });
    expect(boundaries).toBe(3);
    await adapter.dispose();
  });

  it('question.requested：allow_other:false 标记 allowFreeText:false 且本地拒收自由文本 note（不发 POST），随后选合法项正常提交', async () => {
    const { adapter, as, events } = makeEventAdapter();
    const responded: Array<{ qid: string; body: unknown }> = [];
    as.respondQuestion = (flow, body) => {
      responded.push({ qid: flow.qid, body });
    };

    as.adoptQuestion({
      question_id: 'q-no-other',
      questions: [
        {
          id: 'item1',
          question: 'Choose mode',
          allow_other: false,
          options: [
            { id: 'opt-a', label: 'A' },
            { id: 'opt-b', label: 'B' },
          ],
        },
      ],
    });

    const req = events.find((e) => e.type === 'permission.request' && e.requestId === 'q-no-other#0');
    expect(req).toMatchObject({
      type: 'permission.request',
      requestId: 'q-no-other#0',
      isQuestion: true,
      allowFreeText: false,
    });

    expect(() => adapter.answerPermission('q-no-other#0', undefined, 'my free text')).toThrow(
      /不支持自由文本|free-text/i,
    );
    expect(responded).toHaveLength(0);

    adapter.answerPermission('q-no-other#0', 'opt-a');
    expect(responded).toHaveLength(1);
    await adapter.dispose();
  });
});

describe('KimiKapAdapter KAP 1.0 (2.7.0) 协议演进与双代兼容', () => {
  it('cancel()：KAP 1.0 会话级中止只走 :cancel（2.6 的 :abort 已随最低版本下线）', async () => {
    const h27 = makeWireAdapter('2.7.2');
    h27.as.bgTurn = { localTurn: 1, startedAt: Date.now() };
    await h27.adapter.cancel();
    expect(h27.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /sessions/sess-1:cancel']);
    await h27.adapter.dispose();

    // 元信息缺失（unknown 代际）同样只打 :cancel，绝不回退到已删除的 :abort。
    const hUnknown = makeAdapter();
    hUnknown.as.bgTurn = { localTurn: 1, startedAt: Date.now() };
    await hUnknown.adapter.cancel();
    expect(hUnknown.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /sessions/sess-1:cancel']);
    await hUnknown.adapter.dispose();
  });

  it('reconcileActivePrompt()：识别 activity=idle/background 收尾，turn 与脱敏占位符保持等待', async () => {
    for (const [activity, expectSettled] of [
      ['idle', true],
      ['background', true],
      ['turn', false],
      ['<text:length=4>', false],
    ] as const) {
      const { adapter, as } = makeAdapter();
      let resolved = false;
      const activePromise = new Promise<string>((resolve) => {
        as.active = {
          promptId: 'skill:my-skill',
          localTurn: 1,
          startedAt: Date.now(),
          submitDone: true,
          resolve: (r: string) => {
            resolved = true;
            resolve(r);
          },
        };
      });
      as.api = async () => ({ activity });
      await as.reconcileActivePrompt?.();
      expect(resolved, `activity=${activity}`).toBe(expectSettled);
      await adapter.dispose();
      await activePromise;
    }
  });

  it('refreshStatus()：2.7.0 跳过 GET /goal 并用 main agent feed 保底 swarm/tower 状态', async () => {
    const { adapter, as, calls, events } = makeWireAdapter('2.7.0');
    as.onWsMessage({
      type: 'agent',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-20T00:00:00.000Z',
      status: 'running',
      compacting: false,
      model: 'deepseek/deepseek-flash',
      permission_mode: 'auto',
      plan_mode: true,
      swarm_mode: true,
      tower_mode: true,
    });

    as.api = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/sessions/sess-1') {
        return { id: 'sess-1', activity: 'idle', pending_interaction: 'none' };
      }
      return {};
    };
    events.length = 0;

    await as.refreshStatus?.();
    expect(calls.some((c) => c.path.endsWith('/goal'))).toBe(false);
    expect(events.filter((e) => e.type === 'swarm.update').at(-1)).toMatchObject({ active: true });
    expect(events.filter((e) => e.type === 'tower.update').at(-1)).toMatchObject({ active: true });
    await adapter.dispose();
  });

  it('setGoal()：2.7.3+ 改目标走 goal_control:edit（idle 续跑 / busy 原地改写不打断），complete 态才 cancel+重建', async () => {
    const { adapter, as, calls } = makeWireAdapter('2.7.3');
    as.api = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'POST' && path === '/sessions/sess-1/prompts') {
        return { prompt_id: 'p-goal-1' };
      }
      return {};
    };
    as.onWsMessage({
      type: 'goal',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-20T00:00:00.000Z',
      goal: {
        id: 'g-1',
        objective: 'old objective',
        status: 'active',
        turns_used: 1,
        tokens_used: 10,
        wall_clock_ms: 100,
      },
    });

    const p1 = adapter.setGoal('new objective');
    await new Promise((r) => setTimeout(r, 20));
    const goalGetCalls = calls.filter((c) => c.method === 'GET' && c.path.endsWith('/goal'));
    expect(goalGetCalls).toHaveLength(0);
    const profilePosts = calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/profile'))
      .map((c) => c.body);
    expect(profilePosts).toEqual([
      { agent_config: { goal_control: 'edit', goal_objective: 'new objective' } },
    ]);
    (as.active as { resolve(reason: string): void } | undefined)?.resolve('end_turn');
    await p1;

    // busy 态支持实时改目标且不取消在跑回合、不补发 starter prompt
    expect(adapter.supportsLiveGoalEdit).toBe(true);
    calls.length = 0;
    as.bgTurn = { localTurn: 2, startedAt: Date.now() };
    await adapter.setGoal('live edited objective');
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/sessions/sess-1/profile',
        body: { agent_config: { goal_control: 'edit', goal_objective: 'live edited objective' } },
      },
    ]);
    as.bgTurn = undefined;

    // paused 态改目标 → edit 后走 goal_control:resume 拉起续跑，而不另起 starter prompt
    calls.length = 0;
    as.onWsMessage({
      type: 'goal',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-20T00:00:01.000Z',
      goal: {
        id: 'g-1',
        objective: 'live edited objective',
        status: 'paused',
        turns_used: 1,
        tokens_used: 10,
        wall_clock_ms: 100,
      },
    });
    await adapter.setGoal('resumed objective');
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/sessions/sess-1/profile',
        body: { agent_config: { goal_control: 'edit', goal_objective: 'resumed objective' } },
      },
      {
        method: 'POST',
        path: '/sessions/sess-1/profile',
        body: { agent_config: { goal_control: 'resume' } },
      },
    ]);

    // complete 态不可 edit → idle 下走 cancel + recreate；busy 下报错拒绝
    calls.length = 0;
    as.onWsMessage({
      type: 'goal',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-20T00:00:02.000Z',
      goal: {
        id: 'g-1',
        objective: 'done objective',
        status: 'complete',
        turns_used: 2,
        tokens_used: 20,
        wall_clock_ms: 200,
      },
    });
    as.bgTurn = { localTurn: 3, startedAt: Date.now() };
    await expect(adapter.setGoal('after complete')).rejects.toThrow(/完成|complete/i);
    as.bgTurn = undefined;
    const p2 = adapter.setGoal('fresh objective');
    await new Promise((r) => setTimeout(r, 20));
    expect(
      calls.filter((c) => c.method === 'POST' && c.path.endsWith('/profile')).map((c) => c.body),
    ).toEqual([
      { agent_config: { goal_control: 'cancel' } },
      { agent_config: { goal_objective: 'fresh objective' } },
    ]);
    (as.active as { resolve(reason: string): void } | undefined)?.resolve('end_turn');
    await p2;

    await adapter.dispose();
  });

  it('cancelSubagent()：通过 WS task.stop 停止运行中子代理，已终态或 404 返回 false', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const port = (wss.address() as AddressInfo).port;
    let clientSock: { send(data: string): void } | undefined;
    wss.on('connection', (sock) => {
      clientSock = sock;
      sock.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as Record<string, unknown>;
        sent.push(frame);
        if (frame.type === 'subscribe') {
          sock.send(JSON.stringify({ type: 'response', request_id: frame.request_id, code: 0, msg: 'ok' }));
        } else if (frame.type === 'task.stop') {
          sock.send(
            JSON.stringify({
              type: 'response',
              request_id: frame.request_id,
              code: frame.task_id === 'task-missing' ? 40406 : 0,
              task:
                frame.task_id === 'task-ended-race'
                  ? { task_id: frame.task_id, kind: 'subagent', status: 'ended', outcome: 'completed' }
                  : { task_id: frame.task_id, kind: 'subagent', status: 'ended', outcome: 'killed' },
            }),
          );
        }
      });
    });

    try {
      const host: KapServerHostLike = {
        ensure: async () => ({ origin: `http://127.0.0.1:${port}`, token: 't', gen: 1 }),
        fetchServerMeta: async () => ({ serverVersion: '2.7.3', capabilities: {}, fetchedAt: Date.now() }),
        fetchModelCatalog: async () => [{ model: 'kimi-k2', provider: 'kimi', maxContextSize: 200_000 }],
        stop: () => undefined,
      };
      const fetchImpl: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, '');
        const method = (init?.method ?? 'GET').toUpperCase();
        let data: unknown = {};
        if (method === 'POST' && path === '/sessions') data = { id: 'sess-ws-1' };
        else if (method === 'GET' && path === '/sessions/sess-ws-1') {
          data = { id: 'sess-ws-1', agent_config: { model: 'kimi-k2', permission_mode: 'manual', plan_mode: false } };
        } else if (method === 'GET' && path === '/sessions/sess-ws-1/skills') data = { skills: [] };
        else if (method === 'GET' && path.endsWith('/turns')) data = { turns: [], has_more: false };
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const events: EngineEvent[] = [];
      const adapter = new KimiKapAdapter({ host, cwd: '.', turnTimeoutMin: 0, fetchImpl }, (e) => events.push(e));
      await adapter.start();
      const pushTaskFrame = (msg: Json): void => {
        clientSock!.send(JSON.stringify(msg));
      };
      pushTaskFrame({
        type: 'task',
        session_id: 'sess-ws-1',
        agent_id: 'main',
        task_id: 'task-sub-1',
        kind: 'subagent',
        child_agent_id: 'ag-sub-1',
        status: 'running',
        detached: true,
        description: 'Research child',
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'kimi:task-sub-1')).toBe(true);
      });

      expect(await adapter.cancelSubagent('ag-unknown')).toBe(false);
      await expect(adapter.cancelSubagent('ag-sub-1')).resolves.toBe(true);
      const stopReq = sent.find((f) => f.type === 'task.stop');
      expect(stopReq).toMatchObject({
        type: 'task.stop',
        session_id: 'sess-ws-1',
        agent_id: 'main',
        task_id: 'task-sub-1',
      });

      // 已终态子代理不再发 WS 请求，直接返回 false
      const countBefore = sent.length;
      pushTaskFrame({
        type: 'task',
        session_id: 'sess-ws-1',
        agent_id: 'main',
        task_id: 'task-sub-1',
        kind: 'subagent',
        child_agent_id: 'ag-sub-1',
        status: 'ended',
        outcome: 'killed',
        detached: true,
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'background.task.settled' && e.taskId === 'kimi:task-sub-1')).toBe(true);
      });
      expect(await adapter.cancelSubagent('ag-sub-1')).toBe(false);
      expect(sent.length).toBe(countBefore);

      // 服务端回报已自然 completed → false
      pushTaskFrame({
        type: 'task',
        session_id: 'sess-ws-1',
        agent_id: 'main',
        task_id: 'task-ended-race',
        kind: 'subagent',
        child_agent_id: 'ag-sub-race',
        status: 'running',
        detached: true,
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'kimi:task-ended-race')).toBe(true);
      });
      await expect(adapter.cancelSubagent('ag-sub-race')).resolves.toBe(false);

      // 40406 task_not_found → false
      pushTaskFrame({
        type: 'task',
        session_id: 'sess-ws-1',
        agent_id: 'main',
        task_id: 'task-missing',
        kind: 'subagent',
        child_agent_id: 'ag-sub-missing',
        status: 'running',
        detached: true,
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'kimi:task-missing')).toBe(true);
      });
      await expect(adapter.cancelSubagent('ag-sub-missing')).resolves.toBe(false);

      await adapter.dispose();
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it('KapSubagentHistory 对 display.kind=diff 的工具调用透传 toolKind:edit 与 locations/diff（供子代理渲染 EditCard）', async () => {
    const pushed: Array<Record<string, unknown>> = [];
    const view = {
      stream: {
        pushText: () => undefined,
        pushNotice: () => undefined,
        setLine: () => undefined,
        pushToolCall: (input: Record<string, unknown>) => pushed.push(input),
        pushToolResult: () => undefined,
      },
    };
    const history = new KapSubagentHistory({
      getView: () => view,
      api: async () => ({
        turns: [
          {
            turn_id: 't1',
            ordinal: 1,
            kind: 'agent',
            status: 'ended',
            started_at: '2026-11-16T00:00:00.000Z',
            steps: [],
            items: [
              {
                type: 'tool_call',
                item_id: 'tc-diff',
                status: 'ended',
                outcome: 'completed',
                name: 'StrReplaceFile',
                display: { kind: 'diff', path: 'src/kimi.ts', before: 'old\n', after: 'new\nline\n' },
                input: { path: 'src/kimi.ts', edit: { old: 'old\n', new: 'new\nline\n' } },
                output: 'ok',
              },
              {
                type: 'tool_call',
                item_id: 'tc-nodisp',
                status: 'started',
                name: 'StrReplaceFile',
              },
            ],
          },
        ],
        has_more: false,
      }),
      pushNotice: () => undefined,
      markHistoryReady: () => undefined,
      audit: () => undefined,
      sessionId: () => 'sess-1',
    });
    await history.seed('child-diff');
    expect(pushed).toHaveLength(2);
    expect(pushed[0]).toMatchObject({
      toolCallId: 'tc-diff',
      toolName: 'StrReplaceFile',
      toolKind: 'edit',
      locations: ['src/kimi.ts'],
      diff: { path: 'src/kimi.ts', oldText: 'old\n', newText: 'new\nline\n' },
    });
    expect(pushed[1]).toMatchObject({
      toolCallId: 'tc-nodisp',
      toolName: 'StrReplaceFile',
      toolKind: 'other',
    });
  });
});

describe('KimiKapAdapter 静默 idle 收尾与跨代/看门狗归属回归（A2）', () => {
  it('★ 回归：主回合内子代理 transcript 绑定推进 nextTurnId 后，end_turn 仍发射 session.status(idle)', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    Object.assign(as, {
      wire: { transport: 'v1', events: 'conversation', interaction: 'interaction', source: 'meta', gen: 1 },
      attachedAt: 0,
    });
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'msg-sub-idle' })));
    const nowIso = '2026-12-01T00:00:00.000Z';
    const send = (type: string, payload: Json): void => {
      as.onWsMessage({ type, session_id: 'sess-1', event_created_at: nowIso, ...payload });
    };

    const p = adapter.prompt('run subagent');
    await new Promise((resolve) => setTimeout(resolve, 0));

    send('turn.started', {
      agent_id: 'main',
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    send('item.started', {
      agent_id: 'main',
      turn_id: 't_1',
      item: {
        type: 'tool_call',
        item_id: 'tc-agent-1',
        status: 'running',
        created_at: nowIso,
        started_at: nowIso,
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: 'sub task' },
        agent_refs: [{ agent_id: 'agent-0', role: 'child' }],
      },
    });
    send('task', {
      agent_id: 'main',
      task_id: 'task-sub-0',
      kind: 'subagent',
      status: 'running',
      detached: false,
      description: 'sub task',
      child_agent_id: 'agent-0',
      parent_tool_call_id: 'tc-agent-1',
    });
    // 子代理 transcript 回合绑定推进 nextTurnId（this.turnId 变为 2，大于主回合 localTurn=1）
    send('turn.started', {
      agent_id: 'agent-0',
      turn: { turn_id: 'ct_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    expect(as.turnId).toBeGreaterThan(1);

    send('turn.ended', {
      agent_id: 'agent-0',
      turn: {
        turn_id: 'ct_1',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: nowIso,
        ended_at: nowIso,
        steps: [],
      },
    });
    send('turn.ended', {
      agent_id: 'main',
      turn: {
        turn_id: 't_1',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: nowIso,
        ended_at: nowIso,
        steps: [],
      },
    });
    await p;

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });
    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['running', 'idle']);
    await adapter.dispose();
  });

  it('★ 回归：runSkill 回合内子代理推进 nextTurnId 后，收尾仍发射唯一 session.status(idle)', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    Object.assign(as, {
      wire: { transport: 'v1', events: 'conversation', interaction: 'interaction', source: 'meta', gen: 1 },
      attachedAt: 0,
    });
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({})));
    const nowIso = '2026-12-01T00:00:00.000Z';
    const send = (type: string, payload: Json): void => {
      as.onWsMessage({ type, session_id: 'sess-1', event_created_at: nowIso, ...payload });
    };

    const p = as.runSkill('demo');
    await new Promise((resolve) => setTimeout(resolve, 0));

    send('turn.started', {
      agent_id: 'main',
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    send('task', {
      agent_id: 'main',
      task_id: 'task-skill-sub',
      kind: 'subagent',
      status: 'running',
      detached: false,
      description: 'skill child',
      child_agent_id: 'agent-skill-0',
      parent_tool_call_id: 'tc-skill',
    });
    send('turn.started', {
      agent_id: 'agent-skill-0',
      turn: { turn_id: 'ct_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    expect(as.turnId).toBeGreaterThan(1);

    send('turn.ended', {
      agent_id: 'agent-skill-0',
      turn: {
        turn_id: 'ct_1',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: nowIso,
        ended_at: nowIso,
        steps: [],
      },
    });
    send('turn.ended', {
      agent_id: 'main',
      turn: {
        turn_id: 't_1',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: nowIso,
        ended_at: nowIso,
        steps: [],
      },
    });
    await p;

    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['running', 'idle']);
    await adapter.dispose();
  });

  it('★ 回归：onWsMessage steer 续跑已发 idle 后旧 prompt finally 不再重复发射第二个 idle', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    Object.assign(as, {
      wire: { transport: 'v1', events: 'conversation', interaction: 'interaction', source: 'meta', gen: 1 },
      attachedAt: 0,
    });
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'msg-steer-v1' })));
    const nowIso = '2026-12-01T00:00:00.000Z';
    const send = (type: string, payload: Json): void => {
      as.onWsMessage({ type, session_id: 'sess-1', agent_id: 'main', event_created_at: nowIso, ...payload });
    };

    const p = adapter.prompt('steer race');
    await new Promise((resolve) => setTimeout(resolve, 0));

    send('turn.started', {
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    send('turn.ended', {
      turn: {
        turn_id: 't_1',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'interrupted',
        started_at: nowIso,
        ended_at: nowIso,
        steps: [],
      },
    });
    // 旧 prompt 的 finally 尚未恢复前，续跑回合在同一 tick 开跑并收尾发出 idle
    send('turn.started', {
      turn: { turn_id: 't_2', ordinal: 2, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    send('turn.ended', {
      turn: {
        turn_id: 't_2',
        ordinal: 2,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: nowIso,
        ended_at: nowIso,
        steps: [],
      },
    });
    await p;

    const idles = events.filter((e) => e.type === 'session.status' && e.status === 'idle');
    expect(idles).toHaveLength(1);
    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual([
      'running',
      'running',
      'idle',
    ]);
    await adapter.dispose();
  });

  it('★ 回归：WS 重连 onGenerationChanged(advanceEpoch) -> reconcileActivePrompt -> emitActivePromptEnded -> finally 正常落回 idle', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && url.endsWith('/prompts')) return okEnvelope({ prompt_id: 'p-reconn' });
        if (url.endsWith('/prompts')) return okEnvelope({ active: null });
        if (url.endsWith('/sessions/sess-1')) return okEnvelope({ id: 'sess-1', activity: 'idle', main_turn_active: false });
        return okEnvelope({});
      }),
    );

    const p = adapter.prompt('reconnect turn');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(as.active?.promptId).toBe('p-reconn');

    as.wsClient.host.onGenerationChanged();
    await as.reconcileActivePrompt?.();
    await p;

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ turnId: 1, stopReason: 'end_turn' });
    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['running', 'idle']);
    await adapter.dispose();
  });

  it('★ 回归：看门狗报警与强杀报错归属 this.active.localTurn（不被子代理推进的 this.turnId 带偏）', async () => {
    const stopMock = vi.fn();
    const { adapter, as, events } = makeRetryAdapter({ stop: stopMock });
    Object.assign(as, {
      wire: { transport: 'v1', events: 'conversation', interaction: 'interaction', source: 'meta', gen: 1 },
      attachedAt: 0,
    });
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'p-watchdog' })));
    const nowIso = '2026-12-01T00:00:00.000Z';

    const p = adapter.prompt('slow turn');
    await new Promise((resolve) => setTimeout(resolve, 0));
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: nowIso,
      turn: { turn_id: 't_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    as.onWsMessage({
      type: 'task',
      session_id: 'sess-1',
      agent_id: 'main',
      task_id: 'task-wd',
      kind: 'subagent',
      status: 'running',
      detached: false,
      description: 'sub wd',
      child_agent_id: 'agent-wd',
      parent_tool_call_id: 'tc-wd',
    });
    as.onWsMessage({
      type: 'turn.started',
      session_id: 'sess-1',
      agent_id: 'agent-wd',
      event_created_at: nowIso,
      turn: { turn_id: 'ct_1', ordinal: 1, kind: 'agent', status: 'running', started_at: nowIso, steps: [] },
    });
    expect(as.turnId).toBeGreaterThan(1);

    as.onTurnWatchdogFire(30);
    const fireErr = errorEvents(events).find((e) => e.code === 'watchdog-idle-timeout');
    expect(fireErr?.turnId).toBe(1);

    as.onTurnWatchdogKill();
    const killErr = errorEvents(events).find((e) => e.code === 'watchdog-kill-escalated');
    expect(killErr?.turnId).toBe(1);
    expect(stopMock).toHaveBeenCalledTimes(1);

    await p;
    expect(events.filter((e) => e.type === 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('存在未决阻塞审批时 prompt finally 不抢发 idle（维持 awaiting）', async () => {
    const { adapter, as, events } = makeRetryAdapter();
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ prompt_id: 'p-await' })));
    const p = adapter.prompt('needs approval');
    await new Promise((resolve) => setTimeout(resolve, 0));

    as.surfaceApproval({ approval_id: 'app-blocking-1', tool_name: 'Bash', action: 'rm' });
    as.active?.resolve('completed');
    await p;

    expect(events.filter((e) => e.type === 'session.status').map((e) => e.status)).toEqual(['running', 'awaiting']);
    await adapter.dispose();
  });

  it('P0-1/P1-1: abortBlockedRetry 在 prompt:abort 与 session:cancel 均失败时不吞错，强停共享 host 并结清 error；陈旧 turnId 不误杀新回合', async () => {
    const stopMock = vi.fn();
    const { adapter, events } = makeRetryAdapter({ stop: stopMock });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/prompts')) return okEnvelope({ prompt_id: 'p-blocked' });
        // 模拟 :abort 和 :cancel 全部失败（普通 cancel() 会吞错，abortBlockedRetry 必须强停）
        return envelope({ code: 500, msg: 'abort failed', data: null }, 500);
      }),
    );
    const p1 = adapter.prompt('blocked-kimi');
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 陈旧/错代 turnId 不得触发任何中止或强停
    await adapter.abortBlockedRetry(999);
    expect(stopMock).not.toHaveBeenCalled();

    // 真实活跃回合 turnId=1：prompt:abort 与 session:cancel 均失败 → 强停 host 并以 error 收口
    await adapter.abortBlockedRetry(1);
    await p1;
    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'turn.ended')).toEqual([
      expect.objectContaining({ turnId: 1, stopReason: 'error' }),
    ]);
    await adapter.dispose();
  });
});
