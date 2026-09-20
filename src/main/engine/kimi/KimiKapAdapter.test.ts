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
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';
import { SUBAGENT_TRANSCRIPT_TEXT_MAX } from '@shared/subagentTranscript';
import { KimiKapAdapter, mapKapPerm, mapModeToKap } from './KimiKapAdapter';
import type { KapServerHost } from './KapServerHost';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：api 桩 / 会话 id / 回声入口。 */
type AdapterInternals = {
  sessionId: string;
  api(method: string, path: string, body?: Json): Promise<unknown>;
  syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean;
};

type ApiCall = { method: string; path: string; body?: Json };

function makeAdapter(): { adapter: KimiKapAdapter; as: AdapterInternals; events: EngineEvent[]; calls: ApiCall[] } {
  const events: EngineEvent[] = [];
  const calls: ApiCall[] = [];
  const adapter = new KimiKapAdapter({ host: {} as KapServerHost, cwd: '.' }, (e) => events.push(e));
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
  /** 主 agent id 锚（用量口径锚点里显式设定以验证 fromMain 门控）。 */
  mainAgentId?: string;
};

function makeEventAdapter(): { adapter: KimiKapAdapter; as: EventInternals; events: EngineEvent[] } {
  const { adapter, events } = makeAdapter();
  return { adapter, as: adapter as unknown as EventInternals, events };
}

const upserts = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');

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

  it('后台子代理不归并：派发回执卡（receipt 短文案）与独立进度卡并存', async () => {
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
    as.onEvent('tool.result', { toolCallId: 'tc-bg', output: 'task_id: task-1\nstatus: running\nnext_step: The completion arrives automatically.' });

    const ups = upserts(events);
    expect(ups.some((e) => e.toolCallId === 'subagent:sa-bg' && e.title === 'explore · 后台调查')).toBe(true);
    // 回执原文不上卡：父卡改发 receipt 短文案（改写细节见下条用例）。
    expect(ups.some((e) => e.toolCallId === 'tc-bg' && e.content?.receipt === true)).toBe(true);
    expect(ups.every((e) => e.toolCallId !== 'tc-bg' || !e.content?.text?.includes('next_step'))).toBe(true);
    // 后台进度不锚进已完结的回执卡。
    expect(ups.every((e) => e.toolCallId !== 'tc-bg' || e.title !== 'explore · 后台调查')).toBe(true);
    await adapter.dispose();
  });

  it('后台派发回执改写：父卡 completed + receipt 短文案带 task_id，独立子代理卡标 background', async () => {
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
    // 父卡：completed + receipt 标记，短文案含 task_id、不含原始回执的 next_step 等噪音。
    const done = ups.find((e) => e.toolCallId === 'tc-bg' && e.status === 'completed');
    expect(done?.content?.receipt).toBe(true);
    expect(done?.content?.text).toContain('task_id: agent-abc123');
    expect(done?.content?.text).not.toContain('next_step');
    // 独立子代理卡：background 标记（真实终态由 subagent.completed/failed 驱动）。
    const card = ups.find((e) => e.toolCallId === 'subagent:sa-bg');
    expect(card?.content?.background).toBe(true);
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

// ---------------------------------------------------------------- 后台任务挂起账本

/**
 * 后台任务挂起账本（background.task.* 精确链路）回归锚点 —— ① started/terminated
 * 计数与 background.status 快照发射（terminated 带 info.description 作 title）；
 * ② terminated 下溢补偿（alive 已为 0 不减、不变负，pending 照加）；③ turn.ended
 * 各发射点带 backgroundPending 快照；④ 引擎自发回合（bgTurn / compact 同族）开始
 * 消费 pendingCont（护 0）；⑤ 30s 无人认领兜底清零 + timeout 事件（fake timers）；
 * ⑥ （重）连握手归零广播 reset。直调私有 onEvent 驱动（同上文 internals 风格）。
 */
type BgInternals = EventInternals & {
  resetBackgroundLedger(): void;
};

function makeBgAdapter(): { adapter: KimiKapAdapter; as: BgInternals; events: EngineEvent[] } {
  const { adapter, events } = makeAdapter();
  return { adapter, as: adapter as unknown as BgInternals, events };
}

const bgStatuses = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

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
      ['terminated', 1, 1],
    ]);
    expect(seq[2]?.title).toBe('跑测试');
    await adapter.dispose();
  });

  it('terminated 下溢补偿：alive 已为 0 不减（不变负），pending 照加', async () => {
    const { adapter, as, events } = makeBgAdapter();
    // 无对应 started 的 terminated（引擎重启遗留幽灵任务）。
    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
    const seq = bgStatuses(events);
    expect(seq.map((e) => [e.change, e.alive, e.pending])).toEqual([['terminated', 0, 1]]);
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
    as.onEvent('background.task.started', { info: taskInfo });
    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
    // alive=0 / pending=1 → 自发回合（结果接续）开始即认领。
    as.onEvent('turn.started', { turnId: 21 });
    as.onEvent('turn.ended', { turnId: 21, reason: 'completed' });
    expect(turnEnds(events)[0]?.backgroundPending).toBe(false);
    // 再自起一回合：pending 已为 0，护 0 不变负 —— 之后新 terminated 计 1 即为证。
    as.onEvent('turn.started', { turnId: 22 });
    as.onEvent('turn.ended', { turnId: 22, reason: 'completed' });
    as.onEvent('background.task.terminated', { info: { ...taskInfo, taskId: 't-9', status: 'completed', endedAt: 3 } });
    expect(bgStatuses(events).at(-1)?.pending).toBe(1);
    await adapter.dispose();
  });

  it('compact 合成回合同属自发族：开始即消费 pendingCont，收尾不再挂起', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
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
      as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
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
      as.onEvent('background.task.terminated', { info: { ...taskInfo, status: 'completed', endedAt: 2 } });
      as.onEvent('turn.started', { turnId: 31 }); // 自发回合认领，pending 1→0，定时器拆除
      as.onEvent('turn.ended', { turnId: 31, reason: 'completed' });
      await vi.advanceTimersByTimeAsync(60_000);
      // 只有 terminated 那一次快照，没有 timeout。
      expect(bgStatuses(events).map((e) => e.change)).toEqual(['terminated']);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('（重）连握手归零账本并广播 reset 自愈', async () => {
    const { adapter, as, events } = makeBgAdapter();
    as.onEvent('background.task.started', { info: taskInfo });
    as.resetBackgroundLedger();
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
 * 条目正文封顶 8KB 且按「头 + … + 尾」截断（两头都留）；③ 结构事件（工具卡）
 * 先冲刷在途尾条再落新条目，顺序与窗口内最新增量都不丢；④ 终态先冲刷尾条
 * 再收卡，收卡后 cancel 不得补发陈旧尾条。直调私有 onEvent + fake timers 驱动。
 */
const transcripts = (events: EngineEvent[]) =>
  upserts(events).flatMap((e) => e.content?.progress?.transcript ?? []);

describe('KimiKapAdapter 子代理转录下发（尾沿节流 + 封顶）', () => {
  it('1500 个 delta 只产生常数级下发，条目正文封顶 8KB 且头尾兼留', async () => {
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
      expect(last.text!.length).toBeLessThanOrEqual(SUBAGENT_TRANSCRIPT_TEXT_MAX + 1);
      expect(last.text).toContain('…');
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

  it('子代理逐步 usage 并入同一回合账并记 usageSteps；终态 cumulative 跳过（防双计）', () => {
    const { adapter, as } = makeEventAdapter();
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
});
