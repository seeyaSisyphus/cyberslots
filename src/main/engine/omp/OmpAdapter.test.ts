/**
 * OmpAdapter task（子代理）卡单测：omp ACP 通道的 tool_call 不带可靠工具名，
 * task 必须按 rawInput 形态识别（单发 {agent,task} / 批量 {tasks:[…]}）。
 * 回归锚点 —— ① 单发/批量 task 调用识别为 toolName 'task'（TaskCard 分派锚点）；
 * ② task 卡带免审批标注；③ 回执文本尾行映射为卡内进度行；④ 非 task 不受影响。
 * 不经真实子进程：直调私有 onSessionUpdate 驱动事件流。
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { CreateElicitationRequest, Client } from '@agentclientprotocol/sdk';
import type { EngineEvent } from '@shared/types';
import { compatAudit } from '../compatAudit';
import { OmpAdapter, approvalBucket } from './OmpAdapter';
import { MD_FENCE_ECHO_BALANCED_TEXT, MD_FENCE_ECHO_UNPAIRED_TEXT } from '@shared/mdFenceEchoIncident';

/** 旧任务书上限（64KB）的**字面量**：常量已随 2026-09-23 去截断删除，用例仍跨过它做反向锚点。 */
const LEGACY_TASK_PROMPT_MAX = 65536;

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：ACP 事件入口、prompt 态与两轴内部件。 */
type AdapterInternals = {
  client: unknown;
  promptActive: boolean;
  turnId: number;
  sessionId: string;
  bgAlive: number;
  currentModelId?: string;
  lastUsage: { used: number; size: number } | undefined;
  onSessionUpdate(n: { update: Json }): void;
  applyMode(modeId: 'plan' | 'default'): Promise<void>;
  applyThinking(effort?: string): Promise<void>;
  reconcileModelAfterStart(desiredModel?: string): Promise<void>;
  respawnForApproval(): Promise<void>;
  cancelOpenSubagentCards(): void;
  closeBackgroundTurn(): void;
  resetBackgroundSniff(): void;
  buildClient(): Client;
  buildClientCapabilities(): { fs: { readTextFile: false; writeTextFile: false }; elicitation: { form: Record<string, never> } };
};

function makeAdapter(): { adapter: OmpAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.promptActive = true; // 走 prompt 回合通道，避免 background 计时器
  internals.turnId = 1;
  return { adapter, as: internals, events };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');

describe('OmpAdapter 压缩卡 id 唯一性（跨适配器代撞号回归）', () => {
  /** 压缩卡（toolKind=compact）的 id 序列。 */
  const compactIds = (events: EngineEvent[]): string[] =>
    events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
      .filter((e) => e.toolKind === 'compact')
      .map((e) => e.toolCallId);

  it('★ 两代适配器（各自局部 turnId 都从 1 起）压缩卡 id 必须互异 —— 2026-10-02 事故同型', () => {
    // 事故机理：旧实现 `compact-<局部 turnId>`，适配器代重建后局部号重计 → 新压缩帧
    // 被 messageFold 按 toolCallId 并进旧卡（正文看不到新卡）。omp 与 claude 同型同前缀。
    const run = (): string => {
      const { as } = makeAdapter();
      as.turnId = 1; // 两代都从 1 起（模拟适配器重建后局部号重计）
      return (as as unknown as { compactCardIdFor(): string }).compactCardIdFor();
    };
    const a = run();
    const b = run();
    expect(a).toMatch(/^compact-[0-9a-f-]{36}$/);
    expect(b).toMatch(/^compact-[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });

  it('★ 同一适配器实例内换回合（turnId 递增）必须换号，同回合内复用同号', () => {
    const { as } = makeAdapter();
    const inner = as as unknown as { compactCardIdFor(): string };
    as.turnId = 1;
    const t1a = inner.compactCardIdFor();
    const t1b = inner.compactCardIdFor();
    as.turnId = 2;
    const t2 = inner.compactCardIdFor();
    expect(t1a).toBe(t1b); // 同回合复用（起跑/完成配对）
    expect(t2).not.toBe(t1a); // 换回合换号（防跨回合并卡）
  });

  it('压缩卡 id 不随回合局部号可预测（旧形态 compact-3 数字后缀不再出现）', () => {
    const { as } = makeAdapter();
    const inner = as as unknown as { compactCardIdFor(): string };
    as.turnId = 3;
    expect(inner.compactCardIdFor()).not.toMatch(/^compact-\d+$/);
  });
});
describe('OmpAdapter task（子代理）卡识别', () => {
  it('引擎给的命令行标题过展示清洗：剥 pwsh 包装与自加的 cd <cwd> 前缀', async () => {
    // 实测（本机 store 2526 张）：omp 在 Windows 上用 `"…\pwsh.exe" -Command "cd <cwd> && …"`
    // 执行每一条命令，title 就是这整行 —— 不清洗则卡面被同一段绝对路径吃满截断宽度。
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-sh',
        title: '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -Command "cd . && dir mobile"',
        kind: 'execute',
        status: 'in_progress',
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-sh');
    expect(up?.title).toBe('dir mobile');
    // 原始命令行另存 content.command（展开区可查原文，标题仅展示清洗）。
    expect(up?.content?.command).toBe('"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -Command "cd . && dir mobile"');
    await adapter.dispose();
  });

  it('命令回显段从输出剥掉：展开区不再「命令 → 命令 → 输出」三段连排', async () => {
    // 成因（omp 18.1.18，acp-event-mapper.ts）：命令类工具的输出经**两帧**合出 ——
    // ① `tool_execution_start` 首帧：title/kind + `$ <command>` 回显段；②
    // `tool_execution_end` 末帧：**无 title/kind**，content = 回显段 + 真实结果
    // （mergeToolUpdateContent 的全等去重放行两段）。适配器只认首帧登记的命令原文。
    const cmd = '$ cd D:/work/demo-app && echo "=== 升级前备份旧二进制 ===" && cp my-gateway.exe gateway.exe.bak-20260916-1218';
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-echo',
        title: cmd, // 引擎 title 就是命令行本体
        kind: 'execute',
        status: 'in_progress',
      },
    });
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update', // 末帧：不带 title / kind（实证）
        toolCallId: 'tc-echo',
        status: 'completed',
        content: [
          // 回显段（引擎自加）—— 实测形态：结果本体不带 `$ ` 前缀。
          { type: 'content', content: { type: 'text', text: cmd } },
          { type: 'content', content: { type: 'text', text: '=== 升级前备份旧二进制 ===\n-rwxrwxrwx 1 somebody somegroup 11335168' } },
        ],
      },
    });
    const ups = upserts(events).filter((e) => e.toolCallId === 'tc-echo');
    const up = ups.at(-1);
    // 回显段消失，展开区输出首行直接是结果第一行。
    expect(up?.content?.text).toBe('=== 升级前备份旧二进制 ===\n-rwxrwxrwx 1 somebody somegroup 11335168');
    // 原文照旧可查（展开区 COMMAND 段用它）：首帧登记，渲染层浅合并保活。
    expect(ups[0]?.content?.command).toBe(cmd);
    await adapter.dispose();
  });

  it('输出首行恰好等于整条命令时不剥（无换行边界 → 按多留一份容错）', async () => {
    // `opencode debug` 这类 CLI 会把自己的命令行回打进输出（本机实测 2 例）：
    // 无从与「引擎回显段」区分，按「宁可留也不误删」方向容错。
    // 必须走**两帧**（首帧登记命令 → 末帧才有剥离闸门），否则测的是「台账缺席」而非判据。
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-self',
        title: '$ opencode debug',
        kind: 'execute',
        status: 'in_progress',
      },
    });
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-self',
        status: 'completed',
        // CLI 回打的命令行就是整段输出：与 command 全等、但**无换行边界** → 不剥。
        content: [{ type: 'content', content: { type: 'text', text: '$ opencode debug' } }],
      },
    });
    const up = upserts(events).filter((e) => e.toolCallId === 'tc-self').at(-1);
    expect(up?.content?.text).toBe('$ opencode debug');
    await adapter.dispose();
  });

  it('单发 task（rawInput.agent + task）识别为 task 卡并标免审批', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: '审计模块',
        kind: 'other',
        status: 'in_progress',
        rawInput: { agent: 'task', task: '审计一下模块', effort: 'high' },
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-1');
    expect(up?.toolName).toBe('task');
    expect(up?.content?.autoApproved).toBe(true);
    expect(up?.title).toBe('审计模块');
    // 真实任务书 = rawInput.task（标题只截了 description，任务书才是全文）。
    expect(up?.content?.taskPrompt).toBe('审计一下模块');
    expect(up?.content?.taskPromptTruncated).toBe(false);
    // 类别徽标数据源：rawInput.agent（角色/槽位名）。
    expect(up?.content?.subagent?.agentType).toBe('task');
    await adapter.dispose();
  });

  it('>64KB 任务书（rawInput.task）全文随行且 taskPromptTruncated 为假（不计大小）', async () => {
    const { adapter, as, events } = makeAdapter();
    // 不计大小全文保留（2026-09-23 用户要求：任务书是下游 AI 的行动依据，截断即无据
    // 可依）—— 哨兵跨过旧上限（64KB，现以字面量表示）落在头/中/尾，逐字对账。
    const long = `HEAD哨兵${'x'.repeat(LEGACY_TASK_PROMPT_MAX)}MID哨兵${'y'.repeat(140 * 1024)}TAIL哨兵`;
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-long',
        title: '长任务',
        kind: 'other',
        status: 'in_progress',
        rawInput: { agent: 'task', task: long },
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-long');
    expect(up?.content?.taskPromptTruncated).toBe(false);
    expect(up?.content?.taskPrompt).toBe(long);
    expect(up!.content!.taskPrompt!.length).toBeGreaterThan(200 * 1024);
    expect(up?.content?.taskPrompt).toContain('HEAD哨兵');
    expect(up?.content?.taskPrompt).toContain('MID哨兵');
    expect(up?.content?.taskPrompt).toContain('TAIL哨兵');
    expect(up?.content?.taskPrompt).not.toContain('已截断');
    await adapter.dispose();
  });

  it('批量并行 task（rawInput.tasks 数组）拆成独立子卡（toolCallId 后缀 ::i）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-2',
        title: 'task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { context: '大重构', tasks: [{ task: '子任务A' }, { task: '子任务B' }] },
      },
    });
    const ups = upserts(events);
    expect(ups.find((e) => e.toolCallId === 'tc-2')).toBeUndefined(); // 原始 id 不再出父卡
    const a = ups.find((e) => e.toolCallId === 'tc-2::0');
    const b = ups.find((e) => e.toolCallId === 'tc-2::1');
    expect(a).toMatchObject({ toolName: 'task', toolKind: 'task', title: '子任务A', status: 'in_progress' });
    expect(b).toMatchObject({ toolName: 'task', toolKind: 'task', title: '子任务B', status: 'in_progress' });
    expect(a?.content).toMatchObject({ autoApproved: true, background: true });
    // 逐槽位任务书：每张成员卡只带自己那一份 tasks[i].task，绝不复制父卡/整批。
    expect(a?.content?.taskPrompt).toBe('子任务A');
    expect(b?.content?.taskPrompt).toBe('子任务B');
    await adapter.dispose();
  });

  it('task 回执文本尾行 → 卡内进度行', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-3',
        status: 'in_progress',
        rawInput: { agent: 'task', task: '跑测试' },
        content: [{ type: 'content', content: { type: 'text', text: 'Spawned agent `BraveFox`\nRunning 2 agents…' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-3');
    expect(up?.toolName).toBe('task');
    expect(up?.content?.progress?.line).toBe('Running 2 agents…');
    await adapter.dispose();
  });

  it('非 task 工具（bash 形态 rawInput）不误判、无免审批标', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-4',
        title: 'ls src',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'ls src' },
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-4');
    expect(up?.toolName).not.toBe('task');
    expect(up?.content?.autoApproved).toBeUndefined();
    await adapter.dispose();
  });
});

describe('OmpAdapter task 卡标题与摘要', () => {
  it('单发带实例名且标题无信息时用实例名', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-11',
        title: 'task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { agent: 'scout', name: 'BraveFox', task: '侦察一下' },
      },
    });
    expect(upserts(events).find((e) => e.toolCallId === 'tc-11')?.title).toBe('BraveFox');
    await adapter.dispose();
  });

  it('收卡 <task-result> 摘要提取内文（去 XML 壳）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-12',
        status: 'completed',
        rawInput: { agent: 'task', task: '跑审计' },
        content: [{ type: 'content', content: { type: 'text', text: '<task-result id="job1" status="completed">\n审计结论：无重大问题\n</task-result>' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-12');
    expect(up?.content?.text).toBe('审计结论：无重大问题');
    expect(up?.content?.progress?.line).toBe('审计结论：无重大问题');
    await adapter.dispose();
  });

  it('收卡 <task-result> 未带 status 也补 completed（ACP 无子代理终态信号）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-13',
        rawInput: { agent: 'task', task: '跑审计' },
        content: [{ type: 'content', content: { type: 'text', text: '<task-result id="job1" status="completed">\n审计结论：无重大问题\n</task-result>' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-13');
    expect(up?.status).toBe('completed');
    await adapter.dispose();
  });

  it('无 <task-result> 的进度回执不误补终态', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-14',
        rawInput: { agent: 'task', task: '跑审计' },
        content: [{ type: 'content', content: { type: 'text', text: 'Spawned agent `BraveFox`\nRunning 2 agents…' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-14');
    expect(up?.status).toBeUndefined(); // status 缺失 → 渲染层保持原 in_progress
    await adapter.dispose();
  });
});

/**
 * 子代理**结果正文**（随切引擎交接带走的那一份）口径回归：旧口径把 content.text
 * 硬截到 4000（后抬到 SUBAGENT_RESULT_MAX 并加截断标注）。2026-09-23 用户明确
 * 要求：子代理结果是下游 AI 的行动依据，截断即无据可依 —— **不计大小全文保留**。
 * taskContent 是 task 卡正文的唯一出口（工具 update / <task-result> 信封 / 回填都
 * 过它或同口径），故在此锚定：① >200KB 全文随行；② 跨过全部历史上限（4000 /
 * 32KB）都**不再出现任何截断标记**（反向断言）；③ 短正文原样（防误伤）。
 *
 * ⚠ omp 的真实上限在上游（ACP 面把工具文本截到 ACP_TEXT_LIMIT=4000、另有
 * FULL_OUTPUT_THRESHOLD=5000 的头部预览），本侧改的是**我们自己的**落库口径。
 */
describe('OmpAdapter 子代理结果正文口径（不计大小全文保留）', () => {
  /** task 收卡帧：<task-result> 信封内文即结果正文。 */
  const frame = (toolCallId: string, body: string): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      rawInput: { agent: 'task', task: '跑审计' },
      content: [{ type: 'content', content: { type: 'text', text: `<task-result id="job1" status="completed">\n${body}\n</task-result>` } }],
    },
  });

  it('>200KB 结果全文随行（头 / 中 / 尾哨兵都在，长度逐字对账，无截断标记）', async () => {
    const { adapter, as, events } = makeAdapter();
    const body = `HEAD哨兵${'x'.repeat(40 * 1024)}MID哨兵${'y'.repeat(160 * 1024)}TAIL哨兵`;
    as.onSessionUpdate(frame('tc-20', body));
    const text = upserts(events).find((e) => e.toolCallId === 'tc-20')?.content?.text ?? '';
    expect(text).toBe(body); // 逐字对账：不截断、不改写、不加标记
    expect(text.length).toBe(body.length);
    expect(text).toContain('HEAD哨兵');
    expect(text).toContain('MID哨兵');
    expect(text).toContain('TAIL哨兵');
    expect(text).not.toContain('结果已截断');
    expect(text).not.toContain('…');
    await adapter.dispose();
  });

  it('跨过全部历史上限（4000 / 32KB）仍不出现任何截断标记（反向断言）', async () => {
    // 旧实现：4000 处头部**静默**截断（保头弃尾）、32KB 处截断并追加
    // 「…（结果已截断，原文 N 字）」。二者都不许再出现（防旧标记残留）。
    for (const [i, cap] of [4000, 32 * 1024].entries()) {
      const { adapter, as, events } = makeAdapter();
      const body = `HEAD哨兵${'x'.repeat(cap)}TAIL哨兵`;
      as.onSessionUpdate(frame(`tc-21-${i}`, body));
      const text = upserts(events).find((e) => e.toolCallId === `tc-21-${i}`)?.content?.text ?? '';
      expect(text).toBe(body);
      expect(text).toContain('TAIL哨兵'); // 尾部不再被头部口径切掉
      expect(text).not.toContain('已截断');
      await adapter.dispose();
    }
  });

  it('未超上限的结果正文原样（防误伤）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(frame('tc-22', '审计结论：无重大问题'));
    const text = upserts(events).find((e) => e.toolCallId === 'tc-22')?.content?.text ?? '';
    expect(text).toBe('审计结论：无重大问题');
    expect(text).not.toContain('结果已截断');
    await adapter.dispose();
  });
});

/**
 * 批量 task（fan-out）拆卡与逐 agent 回执分派回归锚点（oh-my-pi task/index.ts
 * 源码实证的回执形态）—— ① Spawned 列表（"- `X` (job `Y`)"）依序关联槽位；
 * ② "Background task X complete/failed." 驱动对应子卡独立终态，其余子卡不受
 * 牵连；③ 同步 fan-out 的 end content 逐 agent <task-result> 各自收卡；
 * ④ 整卡 failed → 未收终态子卡全标失败；⑤ 单发 task 终态不被迟到的
 * in_progress update 打回（mapper 硬编码，实测「结束后永远 Delegating」）。
 */
describe('OmpAdapter 批量 task 拆卡回执分派', () => {
  const fanoutStart = (toolCallId: string): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'task',
      kind: 'other',
      status: 'in_progress',
      rawInput: { tasks: [{ task: '调查A' }, { task: '调查B' }] },
    },
  });
  const spawnedList =
    'Spawned 2 background agents using default.\n- `RefProjects` (job `j1`)\n- `BraveFox` (job `j2`)';

  it('Spawned 列表关联 agent；逐 agent 完成回执只收敛对应子卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-f1'));
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: spawnedList } }] },
    });
    // 整卡 end（后台模式：spawn 即返回 completed），子代理仍在跑 → 子卡不误收敛。
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: spawnedList } }] },
    });
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Background task RefProjects complete.' } }] },
    });
    const last = (id: string) =>
      upserts(events).filter((e) => e.toolCallId === id).at(-1);
    expect(last('tc-f1::0')).toMatchObject({ status: 'completed', toolName: 'task' });
    expect(last('tc-f1::1')?.status).toBe('in_progress'); // BraveFox 仍在跑
    await adapter.dispose();
  });

  it('"Background task X failed." → 对应子卡 failed', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-f2'));
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f2', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: spawnedList } }] },
    });
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f2', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Background task BraveFox failed.' } }] },
    });
    const last = (id: string) => upserts(events).filter((e) => e.toolCallId === id).at(-1);
    expect(last('tc-f2::1')).toMatchObject({ status: 'failed' });
    expect(last('tc-f2::0')?.status).toBe('in_progress');
    await adapter.dispose();
  });

  it('同步 fan-out：end content 逐 agent <task-result> 各自收卡（无 Spawned 列表时按序关联）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-f3'));
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-f3',
        status: 'completed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: '<task-result id="a1" agent="Alpha" status="completed" duration="12s">\n<output>\nA 的结论\n</output>\n</task-result>\n\n<task-result id="a2" agent="Beta" status="failed" duration="8s">\n<output>\nB 失败了\n</output>\n</task-result>',
            },
          },
        ],
      },
    });
    const last = (id: string) => upserts(events).filter((e) => e.toolCallId === id).at(-1);
    expect(last('tc-f3::0')).toMatchObject({ status: 'completed' });
    expect(last('tc-f3::0')?.content?.text).toContain('A 的结论');
    expect(last('tc-f3::1')).toMatchObject({ status: 'failed' });
    await adapter.dispose();
  });

  it('整卡 failed → 未收终态的子卡全标失败', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-f4'));
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f4', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'engine blew up' } }] },
    });
    const last = (id: string) => upserts(events).filter((e) => e.toolCallId === id).at(-1);
    expect(last('tc-f4::0')).toMatchObject({ status: 'failed' });
    expect(last('tc-f4::1')).toMatchObject({ status: 'failed' });
    await adapter.dispose();
  });

  it('单发 task 终态不被迟到的 in_progress 回执打回（防 Delegating 挂死）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-f5', title: 'task', kind: 'other', status: 'in_progress', rawInput: { agent: 'scout', task: '跑侦察' } },
    });
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f5', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Spawned agent `Lynx` (job `j9`).' } }] },
    });
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f5', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Background task Lynx complete.' } }] },
    });
    const last = upserts(events).filter((e) => e.toolCallId === 'tc-f5').at(-1);
    expect(last).toMatchObject({ status: 'completed' });
    expect(last?.content?.text).toBe('Background task Lynx complete.'); // 内容照常更新
    await adapter.dispose();
  });

  /** 用户实测（2026-10-06）：并行派两个单任务 tasks 数组，子卡刚派发就成已完成态、
   *  「结果摘要」是 "Spawned agent … Results auto-deliver; NEVER poll…" 派发回执。
   *  根因：单 agent 回执形态无 "- " 前缀，① 没关联 agent，⑥ 把 completed+无 agent 当
   *  同步 fan-out 直接结算，且父台账随之删除（后续帧漏成幻影父卡）。 */
  it('单任务 tasks 数组的 Spawned 回执只关联 agent，不结算子卡也不删父台账', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-f6', title: 'task', kind: 'other', status: 'in_progress', rawInput: { tasks: [{ task: '调研 DWF' }] } },
    });
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-f6',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Spawned agent `DwfScout` (job `DwfScout`).\n\nResults auto-deliver; NEVER poll.' } }],
      },
    });
    // 回执之后父 id 的后续帧必须继续路由进子卡，而不是漏成新的父卡。
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f6', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Running background task DwfScout...' } }] },
    });
    const cards = upserts(events).filter((e) => e.toolCallId === 'tc-f6::0');
    expect(cards.at(-1)).toMatchObject({ status: 'in_progress' });
    expect(cards.some((e) => e.status === 'completed')).toBe(false);
    expect(upserts(events).some((e) => e.toolCallId === 'tc-f6')).toBe(false);
    // 真正的完成回执仍能收敛该子卡
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-f6', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Background task DwfScout complete.' } }] },
    });
    expect(upserts(events).filter((e) => e.toolCallId === 'tc-f6::0').at(-1)).toMatchObject({ status: 'completed' });
    await adapter.dispose();
  });
});

/**
 * 子代理产物回填回归锚点（用户实测：「omp 对话 subagent 为何只有任务，没有过程和结果」）
 * —— ① **过程**：上游 omp 的 ACP 面根本不发子代理过程流（subagent_lifecycle /
 *    subagent_progress / subagent_event 只由 modes/rpc/rpc-subagents.ts 发出，ACP
 *    分支连 subagentEventBus 都拿不到），本适配器无转录可发，不是投影丢字段；
 * ② **结果**：后台 spawn 的产物不落在 spawn 卡上 —— omp 只在主回合 yield 时注入，
 *    或被模型 `hub jobs/wait` 快照消费（实测快照文本自带 "Delivery: not
 *    auto-delivered; recovered by this snapshot."），spawn 卡这边只剩一句
 *    「Background task X complete.」作业回执。故：回执不得冒充「结果摘要」
 *    （receipt 正名），产物正文须从**别的卡**输出里的 <task-result id=…> 信封
 *    按 agentId 回填回本卡。
 */
describe('OmpAdapter 引擎死亡扫卡（fan-out 子卡的 cancel 时机）', () => {
  const fanoutStart = (toolCallId: string): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'task',
      kind: 'other',
      status: 'in_progress',
      rawInput: { tasks: [{ task: '穷举 loadHistory' }, { task: '穷举 saveMessages' }] },
    },
  });
  const receipt = (toolCallId: string, text: string): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text } }],
    },
  });
  const last = (events: EngineEvent[], id: string) => upserts(events).filter((e) => e.toolCallId === id).at(-1);

  it('引擎进程陪葬：未结算的 fan-out 子卡收 canceled（background 翻回，不再跨回合转圈）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-d1'));
    // 后台 spawn 的常态：整卡回执结束了、子代理仍在跑 —— 子卡保持 in_progress。
    as.onSessionUpdate(receipt('tc-d1', 'Spawned 2 background agents using default.\n- `RefProjects` (job `j1`)\n- `BraveFox` (job `j2`)'));
    expect(last(events, 'tc-d1::0')?.status).toBe('in_progress');
    expect(last(events, 'tc-d1::0')?.content?.background).toBe(true);
    // 进程退出路径（child exit / respawnForApproval 共用入口）。
    as.cancelOpenSubagentCards();
    for (const id of ['tc-d1::0', 'tc-d1::1']) {
      expect(last(events, id)?.status).toBe('canceled');
      // 标记必须显式翻回：否则卡永远挂着 in background 徽标（渲染层 content 浅合并）。
      expect(last(events, id)?.content?.background).toBe(false);
      expect(last(events, id)?.content?.receipt).toBe(false);
      expect(String(last(events, id)?.content?.text)).toContain('引擎进程停止');
    }
    // 幂等：重复扫（respawn 后再 exit）不再重发。
    const before = upserts(events).length;
    as.cancelOpenSubagentCards();
    expect(upserts(events).length).toBe(before);
    await adapter.dispose();
  });

  it('已收终态的子卡不翻：产物正文比 canceled 更全（翻掉不可逆）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-d2'));
    // 逐 agent 收卡：::0 拿到真产物，::1 仍在跑。
    as.onSessionUpdate(
      receipt('tc-d2', '<task-result id="a1" agent="RefProjects" status="completed">\n<output>\nA 的结论\n</output>\n</task-result>'),
    );
    expect(last(events, 'tc-d2::0')?.status).toBe('completed');
    as.cancelOpenSubagentCards();
    expect(last(events, 'tc-d2::0')?.status).toBe('completed');
    expect(last(events, 'tc-d2::0')?.content?.text).toContain('A 的结论');
    expect(last(events, 'tc-d2::1')?.status).toBe('canceled');
    await adapter.dispose();
  });

  it('迟到的真产物仍能纠正：扫卡后到达的 <task-result> 把 canceled 覆盖成 completed + 正文', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-d3'));
    as.onSessionUpdate(
      receipt('tc-d3', 'Spawned 2 background agents using default.\n- `RefProjects` (job `j1`)\n- `BraveFox` (job `j2`)'),
    );
    as.cancelOpenSubagentCards();
    expect(last(events, 'tc-d3::0')?.status).toBe('canceled');
    // 台账/槽位刻意不删（同 kimi「不删视图」）：进程刚死时管道里在途的帧还能落到原卡上
    // ——产物回填走 agentId→卡台账，终态→终态允许纠正，于是 canceled 被真产物覆盖。
    as.onSessionUpdate(
      receipt('tc-d3', '<task-result id="RefProjects" agent="RefProjects" status="completed">\n<output>\n真产物\n</output>\n</task-result>'),
    );
    expect(last(events, 'tc-d3::0')?.status).toBe('completed');
    expect(last(events, 'tc-d3::0')?.content?.text).toContain('真产物');
    await adapter.dispose();
  });

  it('接线：适配器内换进程（respawnForApproval）杀旧进程前先收卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-d7'));
    // 不起真进程：只验接线（旧进程陪葬 → 收卡 → 再 start）。
    (as as unknown as { start: () => Promise<unknown> }).start = async () => {
      throw new Error('no spawn in test');
    };
    await expect(as.respawnForApproval()).rejects.toThrow();
    expect(last(events, 'tc-d7::0')?.status).toBe('canceled');
    expect(last(events, 'tc-d7::1')?.status).toBe('canceled');
    await adapter.dispose();
  });

  it('会话销毁路径（dispose）刻意不 emit：残留进行态交给主进程加载期收敛', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-d4'));
    const before = upserts(events).length;
    await adapter.dispose();
    expect(upserts(events).length).toBe(before);
  });
});

describe('OmpAdapter 子代理产物回填（后台 spawn）', () => {
  const fanoutStart = (toolCallId: string, tasks: string[]): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'task',
      kind: 'other',
      status: 'in_progress',
      rawInput: { tasks: tasks.map((task) => ({ task })) },
    },
  });
  const frame = (toolCallId: string, text: string, status = 'in_progress'): { update: Json } => ({
    update: { sessionUpdate: 'tool_call_update', toolCallId, status, content: [{ type: 'content', content: { type: 'text', text } }] },
  });
  /** 引擎侧 hub jobs/wait 快照卡（非 task 工具）—— 产物正文的真实落点。 */
  const snapshot = (toolCallId: string, text: string): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'Waiting for scouts and bg job',
      kind: 'other',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
    },
  });
  const envelope = (id: string, role: string, status: string, body: string): string =>
    `<task-result id="${id}" agent="${role}" status="${status}" duration="6m5s">\n<meta lines="83" size="14.5KB" />\n<preview full-output="agent://${id}">\n${body}\n</preview>\n</task-result>`;
  const last = (events: EngineEvent[], id: string) => upserts(events).filter((e) => e.toolCallId === id).at(-1);

  it('三个同角色 scout：产物按 id 各回各卡（角色名不作匹配键）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-b1', ['侦察A', '侦察B', '侦察C']));
    as.onSessionUpdate(frame('tc-b1', 'Spawned 3 background agents.\n- `Aaa` (job `j1`)\n- `Bbb` (job `j2`)\n- `Ccc` (job `j3`)'));
    // 三张子卡各收一句作业回执落终态：只有回执、没有产物 → receipt 正名。
    as.onSessionUpdate(frame('tc-b1', 'Background task Aaa complete.\nBackground task Bbb complete.\nBackground task Ccc failed.'));
    for (const id of ['tc-b1::0', 'tc-b1::1', 'tc-b1::2']) {
      expect(last(events, id)?.content?.receipt).toBe(true);
      expect(last(events, id)?.content?.text).toContain('complete.');
    }
    // 产物在**另一张卡**（hub 快照）的输出里回到时间线 → 按 id 回填本卡、receipt 翻 false。
    as.onSessionUpdate(
      snapshot(
        'tc-snap',
        [
          '## Completed (3)',
          '### Aaa [scout] — completed',
          'Delivery: not auto-delivered; recovered by this snapshot.',
          envelope('Aaa', 'scout', 'completed', 'A 的产物正文'),
          envelope('Bbb', 'scout', 'completed', 'B 的产物正文'),
          envelope('Ccc', 'scout', 'failed', 'C 的产物正文'),
        ].join('\n'),
      ),
    );
    expect(last(events, 'tc-b1::0')).toMatchObject({ status: 'completed' });
    expect(last(events, 'tc-b1::0')?.content).toMatchObject({ text: 'A 的产物正文', receipt: false });
    expect(last(events, 'tc-b1::1')?.content?.text).toBe('B 的产物正文');
    expect(last(events, 'tc-b1::2')).toMatchObject({ status: 'failed' });
    expect(last(events, 'tc-b1::2')?.content?.text).toBe('C 的产物正文');
    await adapter.dispose();
  });

  it('回填只许变长：后到的短预览不覆盖更全的正文，也不重复 upsert', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-b2', ['侦察A', '侦察B']));
    as.onSessionUpdate(frame('tc-b2', 'Spawned 2 background agents.\n- `Aaa` (job `j1`)\n- `Bbb` (job `j2`)'));
    as.onSessionUpdate(frame('tc-b2', 'Background task Aaa complete.'));
    const full = 'F'.repeat(1200);
    as.onSessionUpdate(snapshot('tc-snap2', envelope('Aaa', 'scout', 'completed', full)));
    expect(last(events, 'tc-b2::0')?.content?.text).toBe(full);
    const before = upserts(events).filter((e) => e.toolCallId === 'tc-b2::0').length;
    as.onSessionUpdate(snapshot('tc-read2', envelope('Aaa', 'scout', 'completed', 'F'.repeat(200))));
    expect(upserts(events).filter((e) => e.toolCallId === 'tc-b2::0').length).toBe(before);
    expect(last(events, 'tc-b2::0')?.content?.text).toBe(full);
    await adapter.dispose();
  });

  it('单发 task 卡：产物同样按 agentId 从快照卡回填', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-b3', title: 'task', kind: 'other', status: 'in_progress', rawInput: { agent: 'scout', task: '跑侦察' } },
    });
    as.onSessionUpdate(frame('tc-b3', 'Spawned agent `Lynx` (job `j9`).', 'completed'));
    as.onSessionUpdate(frame('tc-b3', 'Background task Lynx complete.'));
    as.onSessionUpdate(snapshot('tc-snap3', envelope('Lynx', 'scout', 'completed', '单发产物正文')));
    expect(last(events, 'tc-b3')).toMatchObject({ status: 'completed' });
    expect(last(events, 'tc-b3')?.content).toMatchObject({ text: '单发产物正文', receipt: false });
    await adapter.dispose();
  });

  it('回填 >200KB 产物正文全文随行（applySubagentResult 不计大小，无截断标记）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-b9', title: 'task', kind: 'other', status: 'in_progress', rawInput: { agent: 'scout', task: '跑侦察' } },
    });
    as.onSessionUpdate(frame('tc-b9', 'Spawned agent `Big` (job `j10`).', 'completed'));
    as.onSessionUpdate(frame('tc-b9', 'Background task Big complete.'));
    // 旧口径在 32KB 处截断并加「…（结果已截断，原文 N 字）」；现为全文。
    const body = `HEAD哨兵${'x'.repeat(40 * 1024)}MID哨兵${'y'.repeat(160 * 1024)}TAIL哨兵`;
    as.onSessionUpdate(snapshot('tc-snap9', envelope('Big', 'scout', 'completed', body)));
    const got = last(events, 'tc-b9')?.content;
    expect(got?.text).toBe(body);
    expect(got?.text?.length).toBe(body.length);
    expect(got?.text).toContain('HEAD哨兵');
    expect(got?.text).toContain('MID哨兵');
    expect(got?.text).toContain('TAIL哨兵');
    expect(got?.text).not.toContain('已截断');
    expect(got?.receipt).toBe(false);
    await adapter.dispose();
  });

  it('回执晚于产物：产物正文不被回执顶掉（回填即置槽位终态）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-b6', ['侦察A', '侦察B']));
    as.onSessionUpdate(frame('tc-b6', 'Spawned 2 background agents.\n- `Aaa` (job `j1`)\n- `Bbb` (job `j2`)'));
    as.onSessionUpdate(snapshot('tc-snap6', envelope('Aaa', 'scout', 'completed', 'A 的产物正文')));
    as.onSessionUpdate(frame('tc-b6', 'Background task Aaa complete.'));
    const A = last(events, 'tc-b6::0');
    expect(A).toMatchObject({ status: 'completed' });
    expect(A?.content).toMatchObject({ text: 'A 的产物正文', receipt: false });
    await adapter.dispose();
  });

  it('单发卡：迟到的作业回执帧不携带 text/receipt（保活已回填的产物正文）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-b7', title: 'task', kind: 'other', status: 'in_progress', rawInput: { agent: 'scout', task: '跑侦察' } },
    });
    as.onSessionUpdate(frame('tc-b7', 'Spawned agent `Lynx` (job `j9`).', 'completed'));
    as.onSessionUpdate(snapshot('tc-snap7', envelope('Lynx', 'scout', 'completed', '单发产物正文')));
    expect(last(events, 'tc-b7')?.content?.text).toBe('单发产物正文');
    as.onSessionUpdate(frame('tc-b7', 'Background task Lynx complete.'));
    const after = last(events, 'tc-b7');
    // 本帧真删 text/receipt 键（不是置 undefined —— 浅合并里 undefined 同样覆盖），
    // 卡面正文由渲染层 `{...prev, ...next}` 保活，与 taskPrompt 保活同一条契约。
    expect(after?.content?.text).toBeUndefined();
    expect(after?.content && 'receipt' in after.content).toBe(false);
    await adapter.dispose();
  });

  it('aborted 信封只剩 meta/abort-reason：剥已知标签留文本，不把 XML 当结果', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-b5', ['侦察A', '侦察B']));
    as.onSessionUpdate(frame('tc-b5', 'Spawned 2 background agents.\n- `Aaa` (job `j1`)\n- `Bbb` (job `j2`)'));
    as.onSessionUpdate(
      snapshot(
        'tc-snap5',
        '<task-result id="Aaa" agent="scout" status="aborted" duration="2m1s">\n<meta lines="3" size="120B" />\n<abort-reason>soft budget stop — the agent is still live</abort-reason>\n</task-result>',
      ),
    );
    const A = last(events, 'tc-b5::0');
    expect(A).toMatchObject({ status: 'canceled' });
    expect(A?.content?.text).toBe('soft budget stop — the agent is still live');
    await adapter.dispose();
  });

  it('fanout 父帧的 Spawned 列表不造就幻影卡（父 id 从不发卡）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(fanoutStart('tc-b4', ['侦察A', '侦察B']));
    as.onSessionUpdate(frame('tc-b4', 'Spawned 2 background agents.\n- `Aaa` (job `j1`)\n- `Bbb` (job `j2`)'));
    as.onSessionUpdate(snapshot('tc-snap4', envelope('Aaa', 'scout', 'completed', 'A 的产物正文')));
    expect(upserts(events).filter((e) => e.toolCallId === 'tc-b4')).toHaveLength(0);
    expect(last(events, 'tc-b4::0')?.content?.text).toBe('A 的产物正文');
    await adapter.dispose();
  });
});

/**
 * 子代理模型徽标回归锚点（omp ≥15.5 TaskToolDetails.progress/results[].resolvedModel
 * 经 tool_call_update.rawOutput 透传，<provider>/<id>[:level]）—— ① 单发 task 卡
 * content.subagent.model；② fanout 子卡按 agentId（Spawned 已关联）→ tasks 下标
 * 两级匹配；③ 同模型去重不重复 upsert；④ 进度/终态 upsert 复挂徽标；
 * ⑤ 非 task 工具带 details 也不误挂。
 */
describe('OmpAdapter 子代理模型徽标（resolvedModel）', () => {
  const lastOf = (events: EngineEvent[], id: string) => upserts(events).filter((e) => e.toolCallId === id).at(-1);

  it('单发 task：details.progress[0].resolvedModel → subagent.model', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-m1', title: 'task', kind: 'other', status: 'in_progress', rawInput: { agent: 'explore', task: '摸底' } },
    });
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-m1',
        status: 'in_progress',
        rawInput: { agent: 'explore', task: '摸底' },
        content: [{ type: 'content', content: { type: 'text', text: 'Running background task BraveFox...' } }],
        rawOutput: { details: { progress: [{ index: 0, id: 'BraveFox', agent: 'explore', resolvedModel: 'openai/gpt-5-mini' }] } },
      },
    });
    // 同帧并存：类别（rawInput.agent）与实测模型（resolvedModel）互不覆盖。
    expect(lastOf(events, 'tc-m1')?.content?.subagent).toEqual({ agentType: 'explore', model: 'openai/gpt-5-mini' });
    await adapter.dispose();
  });

  it('批量 fanout：按 agentId 匹配子卡、同模型去重、终态 upsert 复挂徽标', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-m2', title: 'task', kind: 'other', status: 'in_progress', rawInput: { tasks: [{ task: '调查A' }, { task: '调查B' }] } },
    });
    const details = {
      progress: [
        { index: 0, id: 'RefProjects', agent: 'default', resolvedModel: 'openai/gpt-5-mini' },
        { index: 1, id: 'BraveFox', agent: 'default', resolvedModel: 'deepseek/deepseek-chat:high' },
      ],
    };
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-m2',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'Spawned 2 background agents using default.\n- `RefProjects` (job `j1`)\n- `BraveFox` (job `j2`)' } }],
        rawOutput: { details },
      },
    });
    expect(lastOf(events, 'tc-m2::0')?.content?.subagent?.model).toBe('openai/gpt-5-mini');
    expect(lastOf(events, 'tc-m2::1')?.content?.subagent?.model).toBe('deepseek/deepseek-chat:high');
    // 同一模型再次到达不重复 upsert（::0 的 upsert 计数不变）。
    const before = upserts(events).filter((e) => e.toolCallId === 'tc-m2::0').length;
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-m2', status: 'in_progress', rawOutput: { details } },
    });
    expect(upserts(events).filter((e) => e.toolCallId === 'tc-m2::0').length).toBe(before);
    // 终态 upsert 复挂徽标。
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-m2', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Background task RefProjects complete.' } }] },
    });
    const settled = lastOf(events, 'tc-m2::0');
    expect(settled).toMatchObject({ status: 'completed' });
    expect(settled?.content?.subagent?.model).toBe('openai/gpt-5-mini');
    await adapter.dispose();
  });

  it('results 兜底 + 无 agentId 关联时按 tasks 下标匹配', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-m3', title: 'task', kind: 'other', status: 'in_progress', rawInput: { tasks: [{ task: '甲' }, { task: '乙' }] } },
    });
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-m3',
        status: 'completed',
        rawOutput: {
          details: {
            results: [
              { index: 0, id: 'a1', agent: 'default', resolvedModel: 'anthropic/claude-haiku' },
              { index: 1, id: 'a2', agent: 'default', resolvedModel: 'anthropic/claude-sonnet' },
            ],
          },
        },
      },
    });
    expect(lastOf(events, 'tc-m3::0')?.content?.subagent?.model).toBe('anthropic/claude-haiku');
    expect(lastOf(events, 'tc-m3::1')?.content?.subagent?.model).toBe('anthropic/claude-sonnet');
    await adapter.dispose();
  });

  it('非 task 工具：details 带 resolvedModel 也不挂 subagent', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-m4',
        title: 'ls',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'ls' },
        rawOutput: { details: { progress: [{ index: 0, id: 'x', resolvedModel: 'openai/gpt-5-mini' }] } },
      },
    });
    expect(upserts(events).find((e) => e.toolCallId === 'tc-m4')?.content?.subagent).toBeUndefined();
    await adapter.dispose();
  });
});

/**
 * 两轴（permissionMode × planMode）回归锚点：plan 从权限枚举拆为独立开关后 ——
 * ① approvalBucket 只按权限档分桶（plan 不再是输入，类型层面已不可传）；
 * ② 引擎回声只动 plan 轴，权限轴恒以适配器记档为准；
 * ③ setPlanMode 走 ACP set_mode（applyMode），不触发审批 respawn。
 */
describe('OmpAdapter 两轴（permissionMode × planMode）', () => {
  it('approvalBucket 只按权限档分桶：auto→write / yolo→yolo / default→ask', () => {
    expect(approvalBucket('auto')).toBe('write');
    expect(approvalBucket('yolo')).toBe('yolo');
    expect(approvalBucket('default')).toBe('ask');
    // plan 已拆出 PermissionMode —— 传 'plan' 直接编译错误，桶函数无从误收。
  });

  it("回声 'plan' → planMode:true；随后 'default' 回声不动权限轴", async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.', permissionMode: 'yolo' }, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    as.onSessionUpdate({ update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } });
    as.onSessionUpdate({ update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } });
    const modes = events.filter((e) => e.type === 'modes.update');
    expect(modes[0]).toMatchObject({ current: 'yolo', planMode: true, available: ['default', 'auto', 'yolo'] });
    expect(modes[1]).toMatchObject({ current: 'yolo', planMode: false });
    await adapter.dispose();
  });

  it('setPlanMode 只走 ACP set_mode（applyMode），不触发审批 respawn', async () => {
    const { adapter, as, events } = makeAdapter();
    const calls: string[] = [];
    as.sessionId = 'sess-1'; // 会话已在：setPlanMode 才会下发 set_mode
    as.applyMode = async (modeId) => {
      calls.push(`apply:${modeId}`);
    };
    as.respawnForApproval = async () => {
      calls.push('respawn');
    };
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    expect(calls).toEqual(['apply:plan', 'apply:default']);
    const modes = events.filter((e) => e.type === 'modes.update');
    expect(modes[0]).toMatchObject({ current: 'default', planMode: true });
    expect(modes[1]).toMatchObject({ current: 'default', planMode: false });
    await adapter.dispose();
  });
});

describe('OmpAdapter system prompt 注入（--append-system-prompt）', () => {
  it('systemPrompt 注入为 spawn flag（追加语义）', async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.', systemPrompt: '【工具提示】hint' }, (e) => events.push(e));
    // 私有 spawn 参数构造（测试私有面，同 AdapterInternals 模式）。
    const withSpawn = adapter as unknown as { buildSpawnArgs(): string[] };
    const args = withSpawn.buildSpawnArgs();
    const idx = args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('【工具提示】hint');
    await adapter.dispose();
  });

  it('无 systemPrompt 不注入 flag', async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
    // 私有 spawn 参数构造（测试私有面，同 AdapterInternals 模式）。
    const withSpawn = adapter as unknown as { buildSpawnArgs(): string[] };
    const args = withSpawn.buildSpawnArgs();
    expect(args).not.toContain('--append-system-prompt');
    await adapter.dispose();
  });
});

/**
 * 后台作业账本回归锚点（降级嗅探 + 接续收账，omp 17.1.8 exe 内嵌源码实证）——
 * ① tool_call_update.rawOutput.details.async.state='running' → 记账并广播
 *   started（按 jobId 幂等，进度回执重复携带不重复计）；
 * ② 收账双起点（自发接续回合开启 / prompt 回合起点）= 完成信号或兜底：清零并广播
 *   timeout 快照（不开 pendingCont；不用 terminated —— 收账时接续回合往往已在跑，
 *   渲染层 terminated 公告文案会对不上）；
 * ③ 回合内在途收账（omp buildJobResult 对被 hub wait/jobs/cancel 消费的终态作业
 *   acknowledgeDeliveries 抑制注入，接续回合永远不来）：回执 details.async 终态 /
 *   details.jobs[] / details.cancelled[] 快照命中已跟踪 jobId 即逐笔收账；
 * ④ 带内收账/守卫（2026-09-13 台账假阳性挂 1 整夜致等待队列死锁实证）：作业
 *   自动后台化后结果仍随原工具调用前台返回时（宿主卡终态且无「Backgrounded as
 *   job」回执标记），模型不再轮询 hub，①②③ 全部失效 —— 派发嗅探守卫跳过
 *   迟到 running 回执的登记，宿主卡翻终态时 settleInBandBackground 即时结清；
 *   task 型「派发即完成」回执卡同形态不收，只向「少计」方向容错；
 * ⑤ 全部 turn.ended 发射点带 backgroundPending 快照；⑥ 引擎（重）启动归零广播 reset。
 */
describe('OmpAdapter 后台作业账本', () => {
  const bgEvents = (events: EngineEvent[]) => events.filter((e) => e.type === 'background.status');
  /** 引擎侧后台化派发回执（bash autoBackground / task 异步 spawn 共用形态）。 */
  const dispatchUpdate = (
    toolCallId: string,
    jobId = 'j1',
    state = 'running',
    type = 'bash',
    timeoutSeconds?: number,
  ): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      rawOutput: {
        content: [{ type: 'text', text: `Backgrounded as job ${jobId}; result will be delivered automatically.` }],
        details: { async: { state, jobId, type }, ...(typeof timeoutSeconds === 'number' ? { timeoutSeconds } : {}) },
      },
    },
  });
  /** hub wait/jobs 结果快照（omp CoordinationDetails.jobs：JobSnapshot 数组）。 */
  const hubJobsUpdate = (toolCallId: string, jobs: Array<{ id: string; status: string }>): { update: Json } => ({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      rawOutput: {
        content: [{ type: 'text', text: '## Completed (1)' }],
        details: { op: 'wait', jobs: jobs.map((j) => ({ type: 'bash', label: j.id, durationMs: 1, ...j })) },
      },
    },
  });

  it('生命周期上界兜底：声明超时者到点收账，未声明者取绝对上限（假账不挂永久）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.onSessionUpdate(dispatchUpdate('tc-life1', 'bg_life1', 'running', 'bash', 90));
      as.onSessionUpdate(dispatchUpdate('tc-life2', 'bg_life2', 'running', 'task'));
      expect(as.bgAlive).toBe(2);
      // 90s 声明超时 + 15s 宽限之前不动账。
      await vi.advanceTimersByTimeAsync(90_000);
      expect(as.bgAlive).toBe(2);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(as.bgAlive).toBe(1); // 只剩未声明超时的 task 账
      expect(bgEvents(events).at(-1)).toMatchObject({ change: 'timeout', alive: 1, pending: 0 });
      // 未声明 timeoutSeconds 的作业按 15min 绝对上限 + 宽限兜底清零。
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(as.bgAlive).toBe(0);
      expect(bgEvents(events).at(-1)).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('生命周期上界与其他收账路径互不干扰（早于上界收账后定时器不再补发）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.onSessionUpdate(dispatchUpdate('tc-life3', 'bg_life3', 'running', 'bash', 90));
      // hub 轮询在窗口内收账（路径③）→ 定时器应随之撤销。
      as.onSessionUpdate(hubJobsUpdate('tc-hub-life', [{ id: 'bg_life3', status: 'completed' }]));
      expect(as.bgAlive).toBe(0);
      events.length = 0;
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(as.bgAlive).toBe(0);
      expect(bgEvents(events)).toHaveLength(0);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('details.async.state=running → started 广播；同 jobId 进度回执去重', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg1', 'j1'));
    as.onSessionUpdate(dispatchUpdate('tc-bg1', 'j1')); // 进度/终态回执重复携带 details.async
    as.onSessionUpdate(dispatchUpdate('tc-bg2', 'j2'));
    const bg = bgEvents(events);
    expect(bg).toHaveLength(2);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0 });
    expect(bg[1]).toMatchObject({ change: 'started', alive: 2, pending: 0 });
    expect(as.bgAlive).toBe(2);
    await adapter.dispose();
  });

  it('state 非 running（completed）/ 无 details → 不广播', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg3', 'j3', 'completed'));
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-bg4', status: 'completed', rawOutput: { content: [] } },
    });
    expect(bgEvents(events)).toHaveLength(0);
    expect(as.bgAlive).toBe(0);
    await adapter.dispose();
  });

  it('hub wait/jobs 快照终态 → 回合内收账（omp 抑制注入后不再永久挂「后台任务运行中」）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg9', 'bg_2'));
    expect(as.bgAlive).toBe(1);
    // 模型同回合内用 hub wait 收走结果：快照 details.jobs 里 bg_2 已 completed
    //（omp buildJobResult 随之 acknowledgeDeliveries，接续注入不会再来）。
    as.onSessionUpdate(hubJobsUpdate('tc-hub1', [{ id: 'bg_2', status: 'completed' }]));
    expect(as.bgAlive).toBe(0);
    const bg = bgEvents(events);
    expect(bg).toHaveLength(2);
    expect(bg[1]).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('hub 快照仍 running 不收账；未跟踪 jobId 终态不广播', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg10', 'bg_1'));
    events.length = 0;
    as.onSessionUpdate(hubJobsUpdate('tc-hub2', [{ id: 'bg_1', status: 'running' }]));
    as.onSessionUpdate(hubJobsUpdate('tc-hub3', [{ id: 'bg_other', status: 'completed' }]));
    expect(as.bgAlive).toBe(1);
    expect(bgEvents(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('task 聚合回执翻终态（details.async completed）→ 收账', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg11', 'BraveFox', 'running', 'task'));
    expect(as.bgAlive).toBe(1);
    // task fan-out 聚合回执：全 spawn 收齐后 details.async.state 翻 completed
    //（omp task/index.ts buildAsyncDetails，经原 tool_call 的 onUpdate 转发）。
    as.onSessionUpdate(dispatchUpdate('tc-bg11', 'BraveFox', 'completed', 'task'));
    expect(as.bgAlive).toBe(0);
    expect(bgEvents(events)).toHaveLength(2);
    expect(bgEvents(events)[1]).toMatchObject({ change: 'timeout', alive: 0 });
    await adapter.dispose();
  });

  it('task 型作业不被 hub 快照误收（fan-out 主 spawn 先收不代表整批收齐）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg12', 'AgentA', 'running', 'task'));
    events.length = 0;
    // hub 快照里主 spawn 作业已 completed，但聚合台账按批计 1 —— 等①的聚合终态。
    as.onSessionUpdate(hubJobsUpdate('tc-hub4', [{ id: 'AgentA', status: 'completed' }]));
    expect(as.bgAlive).toBe(1);
    expect(bgEvents(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('单发 task 派发回执 → 该卡打 receipt 标记（不动 text、不打 background，每卡一次）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg13', 'j9', 'running', 'task'));
    as.onSessionUpdate(dispatchUpdate('tc-bg13', 'j9', 'running', 'task')); // 进度回执重复携带，jobId 幂等去重
    const receiptUps = upserts(events).filter((e) => e.toolCallId === 'tc-bg13' && e.content?.receipt === true);
    expect(receiptUps).toHaveLength(1);
    expect(receiptUps[0]?.content?.background).toBeUndefined();
    expect(receiptUps[0]?.content?.text).toBeUndefined(); // 只置标记
    await adapter.dispose();
  });

  it('fan-out 父调用的聚合派发回执不打 receipt（父卡/子卡均不带）', async () => {
    const { adapter, as, events } = makeAdapter();
    // 批量 task 首发 tool_call 拆卡登记台账（父 id 本身不发卡）。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-bg14',
        title: 'task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { tasks: [{ task: '调查A' }, { task: '调查B' }] },
      },
    });
    // 聚合派发回执（jobId=primaryJobId）仍走 sniff 正常记账，但不打 receipt。
    as.onSessionUpdate(dispatchUpdate('tc-bg14', 'primaryJob', 'running', 'task'));
    expect(as.bgAlive).toBe(1);
    expect(upserts(events).some((e) => e.content?.receipt === true)).toBe(false);
    await adapter.dispose();
  });

  it('自发接续回合开启 = 收账：turn.started 后广播 timeout，收尾 turn.ended 带 backgroundPending:false', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg5'));
    expect(as.bgAlive).toBe(1);
    // 无活跃 prompt 时内容事件到达 → 自发接续回合（后台结果注入）。
    as.promptActive = false;
    as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台结果' } } });
    const bg = bgEvents(events);
    expect(bg).toHaveLength(2);
    expect(bg[1]).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
    expect(as.bgAlive).toBe(0);
    // 时序：收账快照（timeout）在接续回合 turn.started 之后发射（drain 路径 A 留给回合收尾）。
    const startedIdx = events.findIndex((e) => e.type === 'turn.started');
    const settledIdx = events.findIndex((e) => e.type === 'background.status' && e.change === 'timeout');
    expect(startedIdx).toBeGreaterThan(-1);
    expect(settledIdx).toBeGreaterThan(startedIdx);
    as.closeBackgroundTurn();
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end).toMatchObject({ stopReason: 'background', backgroundKind: 'task', backgroundPending: false });
    await adapter.dispose();
  });

  it('无账可收的自发回合不收账', async () => {
    const { adapter, as, events } = makeAdapter();
    as.promptActive = false;
    as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '普通注入' } } });
    expect(bgEvents(events)).toHaveLength(0);
    await adapter.dispose();
  });

  it('自发回合期间嗅探到新派发 → 收尾 turn.ended 带 backgroundPending:true', async () => {
    const { adapter, as, events } = makeAdapter();
    as.promptActive = false;
    // tool_call_update 是 contentish：先开接续回合（无账可收），再嗅探到新派发。
    as.onSessionUpdate(dispatchUpdate('tc-bg6'));
    expect(as.bgAlive).toBe(1);
    expect(bgEvents(events)).toHaveLength(1); // 只有 started，无收账快照
    as.closeBackgroundTurn();
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end).toMatchObject({ stopReason: 'background', backgroundPending: true });
    await adapter.dispose();
  });

  it('prompt 回合起点收账（注入折进活跃回合的兜底）：timeout 快照排在 turn.started 后、收尾不挂起', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = { prompt: async () => ({ stopReason: 'end_turn' }) };
    as.onSessionUpdate(dispatchUpdate('tc-bg8'));
    expect(as.bgAlive).toBe(1);
    events.length = 0;
    await adapter.prompt('继续');
    const startedIdx = events.findIndex((e) => e.type === 'turn.started');
    const settledIdx = events.findIndex((e) => e.type === 'background.status' && e.change === 'timeout');
    expect(startedIdx).toBeGreaterThan(-1);
    expect(settledIdx).toBeGreaterThan(startedIdx); // 收账在 turn.started 后（drain 路径 B 不命中，留给路径 A）
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end).toMatchObject({ stopReason: 'end_turn', backgroundPending: false });
    await adapter.dispose();
  });

  it('resetBackgroundSniff 归零并广播 reset（引擎（重）启动自愈点）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg7'));
    as.resetBackgroundSniff();
    expect(as.bgAlive).toBe(0);
    const bg = bgEvents(events);
    expect(bg).toHaveLength(2);
    expect(bg[1]).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('带内送达守卫：宿主卡已前台终态（无后台化标记），迟到 running 回执不挂账', async () => {
    const { adapter, as, events } = makeAdapter();
    // 前台完整结果先收尾（omp 自动后台化后结果仍随原调用返回的形态）：
    // status completed + 完整输出文本，无「Backgrounded as job」标记。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-inband1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'vite ✓ built in 40.2s（完整构建输出）' } }],
      },
    });
    // 迟到的后台化 running 残帧（omp 缺陷：完成回执 details 被 onProgress 丢弃后只剩它）。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-inband1',
        status: 'completed',
        rawOutput: { details: { async: { state: 'running', jobId: 'bg_4', type: 'bash' } } },
      },
    });
    expect(as.bgAlive).toBe(0);
    expect(bgEvents(events)).toHaveLength(0); // 无 started/收账广播，账本保持归零
    await adapter.dispose();
  });

  it('带内收账：running 登记后宿主卡以完整结果翻终态 → 即时结清并广播', async () => {
    const { adapter, as, events } = makeAdapter();
    // running 回执先到（结果未返、卡未终态）→ 正常记账。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-inband2',
        status: 'in_progress',
        rawOutput: { details: { async: { state: 'running', jobId: 'bg_7', type: 'bash' } } },
      },
    });
    expect(as.bgAlive).toBe(1);
    // 结果随原调用前台返回：终态 + 完整输出、无后台化标记 → 立即收账（不等 hub/注入）。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-inband2',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'npm run build:mobile 全量输出 ✓' } }],
      },
    });
    expect(as.bgAlive).toBe(0);
    const bg = bgEvents(events);
    expect(bg).toHaveLength(2);
    expect(bg[1]).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
    await adapter.dispose();
  });

  it('真后台化派发回执（completed + 标记 + running 同帧）照常记账，守卫不误伤', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate(dispatchUpdate('tc-bg15', 'bg_9'));
    expect(as.bgAlive).toBe(1);
    expect(bgEvents(events)).toHaveLength(1); // 只有 started
    // 同卡后续再带标记文本的终态 update：不触发带内收账（结果应走 hub/注入路径）。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bg15',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: 'Backgrounded as job bg_9; result will be delivered automatically.' }] },
      },
    });
    expect(as.bgAlive).toBe(1);
    expect(bgEvents(events)).toHaveLength(1);
    await adapter.dispose();
  });

  it('task 型「派发即完成」终态卡（无 bash 标记）不触发带内收账', async () => {
    const { adapter, as, events } = makeAdapter();
    // 单发 task 派发回执：completed 终态 + 无 bash 后台化标记 + details.async running
    // —— 与带内送达同形态，但 task 收账归注入/聚合回执，带内路径必须绕开。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bg16',
        status: 'completed',
        rawOutput: {
          content: [{ type: 'text', text: '子代理已后台派发，结果将在完成后自动接续。' }],
          details: { async: { state: 'running', jobId: 'AgentB', type: 'task' } },
        },
      },
    });
    expect(as.bgAlive).toBe(1);
    const bg = bgEvents(events);
    expect(bg).toHaveLength(1); // 只有 started，无收账快照
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0 });
    await adapter.dispose();
  });
});

/**
 * 回合请求次数估算回归锚点 —— omp ACP 面无逐 API 调用信号，统计侧原先对
 * 每个回合兜底计 1 次（agent 回合内数十次工具循环全部丢失）。适配器按
 * 1 + 回合内去重工具调用数估算 apiCalls 并标 apiCallsEstimated：
 * ① 同 toolCallId 的 tool_call / tool_call_update 去重；② res.usage 与
 * usage_update 快照两分支都合并估算值；③ 跨回合重置不串账。
 */
describe('OmpAdapter 回合请求次数估算', () => {
  it('res.usage 分支合并 apiCalls = 1 + 去重工具调用数并标 estimated', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', status: 'in_progress', rawInput: {} } });
        as.onSessionUpdate({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawInput: {} } });
        as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-2', status: 'in_progress', rawInput: {} } });
        return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end?.usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      apiCalls: 3,
      apiCallsEstimated: true,
    });
    await adapter.dispose();
  });

  it('无 res.usage 走 usage_update 快照分支仍带估算值及 outputTokens', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 50, size: 200 };
    as.client = { prompt: async () => ({ stopReason: 'end_turn' }) };
    events.length = 0;
    await adapter.prompt('继续');
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end?.usage).toMatchObject({
      outputTokens: 1, // estimateTokens(0 chars) = max(1, 0) = 1
      contextUsed: 50,
      contextMax: 200,
      apiCalls: 1,
      apiCallsEstimated: true,
    });
    await adapter.dispose();
  });

  it('跨回合重置：新回合不继承上一回合的工具调用账', async () => {
    const { adapter, as, events } = makeAdapter();
    let first = true;
    as.client = {
      prompt: async () => {
        if (first) {
          first = false;
          as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-x', status: 'in_progress', rawInput: {} } });
          return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } };
        }
        return { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } };
      },
    };
    events.length = 0;
    await adapter.prompt('第一问');
    const firstEnd = events.find((e) => e.type === 'turn.ended');
    expect(firstEnd?.usage).toMatchObject({ apiCalls: 2, apiCallsEstimated: true });
    events.length = 0;
    await adapter.prompt('第二问');
    const secondEnd = events.find((e) => e.type === 'turn.ended');
    expect(secondEnd?.usage).toMatchObject({ apiCalls: 1, apiCallsEstimated: true });
    await adapter.dispose();
  });
});

/**
 * 上游会话冲突假回合检测回归锚点（2026-08-22「kimi 报 session already in use
 * 后丢上下文」事故）—— 上游把「会话已在用」错误当正常文本流回、prompt 正常
 * resolve，协议层无 error 信号。适配器在回合收尾做签名检测（四重护栏：签名 +
 * 瞬时完成 + 零工具调用 + 极短正文），命中则按失败回合收尾并补发
 * session.contextLost，供 SessionManager 把本地历史序列化进 contextSeed 自愈。
 */
describe('OmpAdapter 上游会话冲突假回合检测', () => {
  /** 事故原样签名（上游原文，无句号）。 */
  const CONFLICT_TEXT = 'Session 7c5fa88d-30d7-47e8-a430-5821b8345f13 is already in use';
  /** 在 prompt 回合内流一段 agent_message_chunk 后正常收尾。 */
  const mockTurnWith = (as: AdapterInternals, text: string): void => {
    as.client = {
      prompt: async () => {
        if (text) as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 36, totalTokens: 46 } };
      },
    };
  };

  it('签名 + 极短 + 无工具 + 快速回合 → 转 provider 错误 + contextLost + 失败收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurnWith(as, CONFLICT_TEXT);
    events.length = 0;
    await adapter.prompt('kimi你的意见');
    const err = events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ source: 'provider' });
    const lost = events.find((e) => e.type === 'session.contextLost');
    expect(lost).toMatchObject({ reason: 'provider-session-conflict', transcript: CONFLICT_TEXT });
    const ends = events.filter((e) => e.type === 'turn.ended');
    expect(ends).toHaveLength(1); // 只发一次收尾（失败版），不再走常规 end_turn
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('非签名的极短正常回复不误判', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurnWith(as, '好');
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('命中签名但正文超长（>200 字符）不误判（护栏）', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurnWith(as, `${CONFLICT_TEXT}。${'补充说明。'.repeat(60)}`);
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('有工具调用的回合即便短且匹配签名也不误判（护栏）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-c1', status: 'in_progress', rawInput: {} } });
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: CONFLICT_TEXT } } });
        return { stopReason: 'end_turn' };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    await adapter.dispose();
  });

  it('client.prompt 直接抛错的路径同样补发 contextLost（JSON-RPC 形态）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        throw new Error('Session 7c5fa88d-30d7-47e8-a430-5821b8345f13 is already in use');
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    const lost = events.find((e) => e.type === 'session.contextLost');
    expect(lost).toMatchObject({ reason: 'provider-session-conflict' });
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('跨回合重置：上一回合的冲突文本不泄漏进下一回合判定', async () => {
    const { adapter, as, events } = makeAdapter();
    let first = true;
    as.client = {
      prompt: async () => {
        if (first) {
          first = false;
          as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: CONFLICT_TEXT } } });
          return { stopReason: 'end_turn' };
        }
        // 第二回合正常短回复：若回合起点未清缓冲，残留签名会拼接成误判源。
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } } });
        return { stopReason: 'end_turn' };
      },
    };
    await adapter.prompt('第一问'); // 命中检测的回合
    events.length = 0;
    await adapter.prompt('第二问');
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });
});

/**
 * 末位回执 dump 假正常收尾的**引擎层**回归锚点（2026-09-30 事故 5f90ee34…：
 * 模型把「想发起工具调用」序列化成正文吐出后，omp 按 end_turn 正常收尾，
 * 文档任务静默停摆；与上方 MALFORMED_FUNCTION_CALL 后缀形态互补）。
 * 判据本体（endsWithToolCallEcho 的围栏守卫/末位锚定）由
 * src/shared/mdFence.normalize.test.ts 覆盖，本组只钉接线：固件原文 → 改判
 * error + 自动重试可识别；end_turn 之外的收尾不触碰。
 */
describe('OmpAdapter 工具调用回执 dump 假正常检测（无失败后缀形态）', () => {
  it('未配平形态固件（19 行 dump 收尾）→ provider 错误（code 锚点）+ error 收尾，不发 contextLost', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        // 失败前已有正常工具调用（事故回合即如此）：不妨碍识别。
        as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-e1', status: 'in_progress', rawInput: {} } });
        // 跨帧投递（事故回合经多个 agent_message_chunk 到达）。
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MD_FENCE_ECHO_UNPAIRED_TEXT.slice(0, 700) } } });
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MD_FENCE_ECHO_UNPAIRED_TEXT.slice(700) } } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 36, totalTokens: 46 } };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    const err = events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ source: 'provider', code: 'tool-call-echo-stall', transient: true });
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    const ends = events.filter((e) => e.type === 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('配平形态固件（`}``` ` 双写收尾）同样改判', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MD_FENCE_ECHO_BALANCED_TEXT } } });
        return { stopReason: 'end_turn' };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'tool-call-echo-stall' });
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('dump 后仍有正文 → 不改判（中途 dump 是自愈续跑，不是停摆）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${MD_FENCE_ECHO_UNPAIRED_TEXT}\n\n随后我继续完成了剩余工作，结论如下。` } } });
        return { stopReason: 'end_turn' };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('用户取消（stopReason cancelled）即便文本以 dump 收尾也不改判（取消非停摆）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MD_FENCE_ECHO_UNPAIRED_TEXT } } });
        return { stopReason: 'cancelled' };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
    await adapter.dispose();
  });

  it('跨回合重置：上一回合的 dump 尾不泄漏进下一回合判定', async () => {
    const { adapter, as, events } = makeAdapter();
    let first = true;
    as.client = {
      prompt: async () => {
        if (first) {
          first = false;
          as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MD_FENCE_ECHO_UNPAIRED_TEXT } } });
          return { stopReason: 'end_turn' };
        }
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } } });
        return { stopReason: 'end_turn' };
      },
    };
    await adapter.prompt('第一问'); // 命中检测的回合
    events.length = 0;
    await adapter.prompt('第二问');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('长回合：dump 距回合起点超 8KB 错误签名缓冲、仍被尾沿缓冲接住并改判', async () => {
    // 判别性锚点：若判据改用头截断的 turnTextBuffer（8KB 上限），长回合前段
    // 会把 dump 挤掉、识别失效 —— 尾沿保留（TURN_TEXT_TAIL_CAP）是修复本形态的
    // 必要件，本用例把它钉死。
    const { adapter, as, events } = makeAdapter();
    const filler = `长回合前文占位。${'无签名正文段落，持续产出。'.repeat(900)}\n`;
    expect(filler.length).toBeGreaterThan(8 * 1024);
    as.client = {
      prompt: async () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: filler } } });
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MD_FENCE_ECHO_UNPAIRED_TEXT } } });
        return { stopReason: 'end_turn' };
      },
    };
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'tool-call-echo-stall' });
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });
});

describe('OmpAdapter 上游生成失败假正常检测', () => {
  /** 事故原样签名（gemini-3.8-flash 经 omp 的原文，dump 与失败行连写无换行）。 */
  const DUMP_TEXT =
    'call:default_api:write{content:{"handle":460956},i:Activating CyberSlots window,path:xd://mcp__cyberslots_computer_activate}Generation failed with finish reason: MALFORMED_FUNCTION_CALL';
  const mockTurnWith = (as: AdapterInternals, text: string): void => {
    as.client = {
      prompt: async () => {
        if (text) as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 36, totalTokens: 46 } };
      },
    };
  };

  it('dump 原文命中 → 转 provider 错误 + 失败收尾（引擎上下文完好，不发 contextLost）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        // 失败前已有正常工具调用（事故回合即如此）：不妨碍识别。
        as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-g1', status: 'in_progress', rawInput: {} } });
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: DUMP_TEXT } } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 36, totalTokens: 46 } };
      },
    };
    events.length = 0;
    await adapter.prompt('依次执行');
    const err = events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ source: 'provider' });
    expect(String((err as { message?: string } | undefined)?.message)).toContain('MALFORMED_FUNCTION_CALL');
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    const ends = events.filter((e) => e.type === 'turn.ended');
    expect(ends).toHaveLength(1); // 只发一次收尾（失败版），不再走常规 end_turn
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('尾部命中、前文带正常回答也改判（omp agent loop 失败即弃局，失败原话必收尾）', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurnWith(as, `先说一句。\n${DUMP_TEXT}`);
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toMatchObject({ source: 'provider' });
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('短语出现在中段、后面仍有正文不误判', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurnWith(as, '上次报错 Generation failed with finish reason: MALFORMED_FUNCTION_CALL 的原因是……结论如下。');
    events.length = 0;
    await adapter.prompt('为什么会报这个错');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('内容类 finish reason（SAFETY）不误判（不在工具调用类名单）', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurnWith(as, 'Generation failed with finish reason: SAFETY');
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('跨回合重置：上一回合的失败签名不泄漏进下一回合判定', async () => {
    const { adapter, as, events } = makeAdapter();
    let first = true;
    as.client = {
      prompt: async () => {
        if (first) {
          first = false;
          as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: DUMP_TEXT } } });
          return { stopReason: 'end_turn' };
        }
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } } });
        return { stopReason: 'end_turn' };
      },
    };
    await adapter.prompt('第一问'); // 命中检测的回合
    events.length = 0;
    await adapter.prompt('第二问');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });
});


/**
 * omp plan 审批（xd://propose）经 ACP elicitation 的回归锚点 ——
 * ① 必须声明 elicitation.form 能力，否则 omp ACP 面直接自批计划；
 * ② `local://<slug>-plan.md` write 入参全文被缓存进审批卡 body/planDoc；
 * ③ 交互会话即使 yolo 也弹计划审批卡；④ 无人值守（赛马）自动批 Approve。
 */
describe('OmpAdapter plan 审批 elicitation 通道', () => {
  const planElicitation = (message = 'Approve plan "race-done-page-fixes" and start implementation?\n\n# Plan\n\nFirst 12 lines…'): CreateElicitationRequest => ({
    mode: 'form',
    sessionId: 'sess-1',
    message,
    requestedSchema: {
      type: 'object',
      properties: { value: { type: 'string', enum: ['Approve and execute', 'Refine plan'] } },
      required: ['value'],
    },
  });

  it('initialize 声明 elicitation.form（缺失会让 omp 自动批准计划）', async () => {
    const { adapter, as } = makeAdapter();
    expect(as.buildClientCapabilities()).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, elicitation: { form: {} } });
    await adapter.dispose();
  });

  it('计划 write 后 xd://propose elicitation 弹计划审批卡并带全文', async () => {
    const { adapter, as, events } = makeAdapter();
    const fullPlan = '# 赛马完成页修复\n\n## Step 1\n\n完整实施步骤正文';
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'plan-write',
        title: '写计划文件',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: 'local://race-done-page-fixes-plan.md', content: fullPlan },
      },
    });

    const elicitation = as.buildClient().unstable_createElicitation;
    expect(elicitation).toBeTypeOf('function');
    const answerP = elicitation!(planElicitation());
    // onElicitation 内 await 了计划制品读取；等微任务/事件循环让卡落地。
    await new Promise((r) => setTimeout(r, 0));

    const req = events.find((e) => e.type === 'permission.request');
    expect(req).toMatchObject({
      type: 'permission.request',
      isQuestion: false,
      title: '批准计划并开始执行？',
      planReview: true,
      options: [
        { optionId: 'Approve and execute', name: '批准并执行', kind: 'allow_once' },
        { optionId: 'Refine plan', name: '修改计划', kind: 'reject_once' },
      ],
    });
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    expect(req.body).toBe(fullPlan);

    adapter.answerPermission(req.requestId, 'Approve and execute');
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { value: 'Approve and execute' } });
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === req.requestId)).toBe(true);
    await adapter.dispose();
  });

  it('Refine plan 回传原值，计划模式继续等待修改', async () => {
    const { adapter, as, events } = makeAdapter();
    const elicitation = as.buildClient().unstable_createElicitation;
    const answerP = elicitation!(planElicitation());
    await new Promise((r) => setTimeout(r, 0));
    const req = events.find((e) => e.type === 'permission.request');
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    adapter.answerPermission(req.requestId, 'Refine plan');
    await expect(answerP).resolves.toEqual({ action: 'accept', content: { value: 'Refine plan' } });
    await adapter.dispose();
  });

  it('交互会话 yolo 档也弹计划审批卡（计划审批不是工具权限）', async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.', permissionMode: 'yolo' }, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    as.promptActive = true;
    as.turnId = 1;
    const answerP = as.buildClient().unstable_createElicitation!(planElicitation());
    await new Promise((r) => setTimeout(r, 0));
    expect(events.some((e) => e.type === 'permission.request' && e.planReview === true)).toBe(true);
    await adapter.dispose();
  });

  it('无人值守（赛马角色）自动批准计划，不挂审批卡', async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.', unattended: true }, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    as.promptActive = true;
    as.turnId = 1;
    const res = await as.buildClient().unstable_createElicitation!(planElicitation());
    expect(res).toEqual({ action: 'accept', content: { value: 'Approve and execute' } });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    await adapter.dispose();
  });

  /**
   * 回归（审批卡预览残缺）：plan 规范鼓励 write 骨架 + edit 增量补全。edit 回执
   * 正文是「Updated local://<slug>-plan.md」（用户入参虚拟路径），旧逻辑把它当
   * 磁盘路径覆盖掉 write 回执的 fsPath → readFile 必败 → 退回首帧骨架缓存。
   */
  const planWrite = (content: string, url = 'local://race-done-page-fixes-plan.md'): Json => ({
    sessionUpdate: 'tool_call',
    toolCallId: 'plan-write',
    title: '写计划文件',
    kind: 'edit',
    status: 'in_progress',
    rawInput: { path: url, content },
  });

  it('edit 增补后审批卡展示增补后全文（回执 newText 缓存）', async () => {
    const { adapter, as, events } = makeAdapter();
    const skeleton = '# 计划\n\n## Context\n\n骨架';
    as.onSessionUpdate({ update: planWrite(skeleton) });
    // edit 增补：start 带 rawInput.path（local://），end 回执 details.newText 是终稿全文
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'plan-edit',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: 'local://race-done-page-fixes-plan.md', op: 'update', diff: '...' },
      },
    });
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'plan-edit',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Updated local://race-done-page-fixes-plan.md' } }],
        rawOutput: {
          content: [{ type: 'text', text: 'Updated local://race-done-page-fixes-plan.md' }],
          details: {
            path: 'C:\\omp\\artifacts\\local\\race-done-page-fixes-plan.md',
            newText: '# 计划\n\n## Context\n\n骨架 + 增补的完整终稿',
          },
        },
      },
    });
    const answerP = as.buildClient().unstable_createElicitation!(planElicitation());
    await new Promise((r) => setTimeout(r, 0));
    const req = events.find((e) => e.type === 'permission.request');
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    // fsPath 指向不存在的路径（测试无真实文件）→ 读盘失败退缓存，缓存必须是 newText 终稿而非骨架。
    expect(req.body).toBe('# 计划\n\n## Context\n\n骨架 + 增补的完整终稿');
    adapter.answerPermission(req.requestId, 'Approve and execute');
    await answerP;
    await adapter.dispose();
  });

  it('edit 回执正文的 local:// 不污染 fsPath，磁盘读兜底拿全文', async () => {
    const { adapter, as, events } = makeAdapter();
    const dir = await mkdtemp(path.join(tmpdir(), 'omp-plan-'));
    try {
      const fsPath = path.join(dir, 'race-done-page-fixes-plan.md');
      // omp 侧经 edit 已把磁盘文件补成全文；宿主只见过骨架 write 入参。
      const diskFull = '# 计划\n\n## Approach\n\n磁盘上的完整终稿';
      await writeFile(fsPath, diskFull, 'utf8');
      as.onSessionUpdate({ update: planWrite('# 计划\n\n骨架') });
      as.onSessionUpdate({
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'plan-write',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Successfully wrote 12 bytes to ${fsPath}` } }],
          rawOutput: { content: [{ type: 'text', text: `Successfully wrote 12 bytes to ${fsPath}` }], details: { resolvedPath: fsPath } },
        },
      });
      // 中毒场景：edit 回执只带「Updated local://…」正文、无 details —— 旧逻辑会把
      // local:// 覆盖进 fsPath 导致读盘必败退残缺骨架。
      as.onSessionUpdate({
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'plan-edit',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Updated local://race-done-page-fixes-plan.md' } }],
        },
      });
    const answerP = as.buildClient().unstable_createElicitation!(planElicitation());
    // onElicitation 内 await 了计划制品读取；等微任务/事件循环让卡落地。
    await vi.waitFor(() => {
      if (!events.some((e) => e.type === 'permission.request')) throw new Error('waiting for plan card');
    });
    const req = events.find((e) => e.type === 'permission.request');
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    expect(req.body).toBe(diskFull);
      adapter.answerPermission(req.requestId, 'Approve and execute');
      await answerP;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await adapter.dispose();
  });

  it('制品缺失时审批卡降级附注「全文以计划文件为准」，不再静默残缺', async () => {
    const { adapter, as, events } = makeAdapter();
    const answerP = as.buildClient().unstable_createElicitation!(planElicitation());
    await new Promise((r) => setTimeout(r, 0));
    const req = events.find((e) => e.type === 'permission.request');
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    expect(req.body).toContain('First 12 lines…');
    expect(req.body).toContain('全文以计划文件为准');
    adapter.answerPermission(req.requestId, 'Refine plan');
    await answerP;
    await adapter.dispose();
  });

  it('审批消息 title 自带 -plan 尾缀时仍能命中计划制品', async () => {
    const { adapter, as, events } = makeAdapter();
    // omp slug 剥尾缀 -plan：title "auth-plan" 对应文件 auth-plan.md（非 auth-plan-plan.md）。
    as.onSessionUpdate({ update: planWrite('# Auth 计划', 'local://auth-plan.md') });
    const msg = 'Approve plan "auth-plan" and start implementation?\n\n# Auth 计划…';
    const answerP = as.buildClient().unstable_createElicitation!(planElicitation(msg));
    await new Promise((r) => setTimeout(r, 0));
    const req = events.find((e) => e.type === 'permission.request');
    if (!req || req.type !== 'permission.request') throw new Error('missing plan permission request');
    expect(req.body).toBe('# Auth 计划');
    adapter.answerPermission(req.requestId, 'Approve and execute');
    await answerP;
    await adapter.dispose();
  });
});

/**
 * /compact 压缩后水位回填回归锚点 —— omp ACP 内建命令路径压缩后不推
 * usage_update（usage_update 仅 agent_end 发，slash 命令回合没有 agent_end），
 * 适配器从结果文本「Compaction complete. Tokens: before -> after (saved N).」
 * 解析压缩后水位：回填 lastUsage + 补发 usage.update（ContextRing 立即刷新，
 * 不等下个回合），turn.ended 统计行的 contextUsed 同为新值。护栏：仅
 * compact 回合解析（普通回合模型复述同形文本不误伤）、after < before 才采信、
 * 解析失败静默降级维持旧行为。
 */
describe('OmpAdapter /compact 压缩后水位回填', () => {
  const mockCompactTurn = (as: AdapterInternals, text: string): void => {
    as.client = {
      prompt: async () => {
        if (text) as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
        return { stopReason: 'end_turn' };
      },
    };
  };

  it('压缩结果文本 → 补发 usage.update（after 值）+ turn.ended 携带新水位', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete. Tokens: 201210 -> 90500 (saved 110710).');
    events.length = 0;
    await adapter.prompt('/compact');
    const upd = events.find((e) => e.type === 'usage.update');
    expect(upd).toMatchObject({ used: 90500, size: 1048576 });
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
    expect(end?.usage).toMatchObject({ contextUsed: 90500, contextMax: 1048576 });
    expect(as.lastUsage).toEqual({ used: 90500, size: 1048576 });
    const ups = events.filter((e) => e.type === 'tool.upsert');
    expect(ups).toContainEqual(expect.objectContaining({
      type: 'tool.upsert',
      toolKind: 'compact',
      status: 'in_progress',
      title: '正在压缩上下文…',
    }));
    expect(ups).toContainEqual(expect.objectContaining({
      type: 'tool.upsert',
      toolKind: 'compact',
      status: 'completed',
      title: '已压缩上下文：201k (19.2%) → 90.5k (8.6%) · 释放 111k (10.6%)',
    }));
    await adapter.dispose();
  });

  it('千分位数字同样解析（Tokens: 201,210 -> 90,500）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete. Tokens: 201,210 -> 90,500 (saved 110,710).');
    events.length = 0;
    await adapter.prompt('/compact');
    expect(events.find((e) => e.type === 'usage.update')).toMatchObject({ used: 90500 });
    await adapter.dispose();
  });

  it('无 token 计数的结果（"Compaction complete."）不回填、维持旧值', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete.');
    events.length = 0;
    await adapter.prompt('/compact');
    expect(events.find((e) => e.type === 'usage.update')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')?.usage).toMatchObject({ contextUsed: 201210 });
    await adapter.dispose();
  });

  it('护栏：after >= before（未降反升）不采信', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 90500, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete. Tokens: 90500 -> 201210 (saved -110710).');
    events.length = 0;
    await adapter.prompt('/compact');
    expect(events.find((e) => e.type === 'usage.update')).toBeUndefined();
    expect(as.lastUsage?.used).toBe(90500);
    await adapter.dispose();
  });

  it('护栏：普通回合复述同形文本不触发回填', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, '上次压缩的输出是：Compaction complete. Tokens: 201210 -> 90500 (saved 110710).');
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'usage.update')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')?.usage).toMatchObject({ contextUsed: 201210 });
    await adapter.dispose();
  });
});

/**
 * omp 压缩回合的**失败识别与三出口归一**（契约 22）。
 *
 * 事故（2026-10-03）：切引擎到 omp 后立刻点压缩，此时引擎侧会话是空的，引擎如实回
 * `Compaction failed: Nothing to compact (session too small)`。适配器的 catch-all 把这句
 * 引擎原文当标题、**硬编码 `status:'completed'`** 发出；渲染层 `parseCompaction` 对该标题
 * 返回 null（标记正则要求以「已压缩上下文…」开头）⇒ `CompactionCard` 冒认「已压缩上下文」，
 * 失败静默伪装成功，且看不到压了多少（用户报障原文）。
 *
 * 三出口归一的规格：
 *   ① 失败回执        → `status:'failed'` + 标题 = 引擎原文（落库留证/双端「原因行」）
 *   ② 有指标          → 诚实渲染真实前后值（**含 after>=before 未降反升**，不得转原文）
 *   ③ 无指标成功回执  → 归一为本地化成功标记（不得退化成裸英文原文）
 *   ④ 零输出          → 收「未发生压缩」（杜绝卡停在 in_progress）
 */
describe('OmpAdapter /compact 失败帧与三出口归一', () => {
  const mockCompactTurn = (as: AdapterInternals, text: string): void => {
    as.client = {
      prompt: async () => {
        if (text) as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
        return { stopReason: 'end_turn' };
      },
    };
  };
  /** 压缩卡（toolKind=compact）的 upsert 序列。 */
  const compactCards = (events: EngineEvent[]) => upserts(events).filter((e) => e.toolKind === 'compact');
  const lastCompact = (events: EngineEvent[]) => compactCards(events).at(-1);

  it('★ 失败回执 → status:failed，标题为引擎原文（不再硬编码 completed 假成功）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 460812, size: 1048576 };
    mockCompactTurn(as, 'Compaction failed: Nothing to compact (session too small)');
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'failed' });
    expect(done?.title).toContain('Nothing to compact (session too small)');
    // 失败不得再冒认成功：不得出现任何 completed 的压缩卡。
    expect(compactCards(events).some((c) => c.status === 'completed')).toBe(false);
    await adapter.dispose();
  });

  it('★ 无 token 计数的成功回执 → 标题归一为本地化成功标记（不得退化成裸英文原文）', async () => {
    // 引擎拿不到水位时的**合法成功**出口（dist: `else await t.output("Compaction complete.")`）。
    // 该串 parseCompaction 返回 null；若原样当标题，渲染层会退化成裸英文原文。
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete.');
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'completed' });
    expect(done?.title).toBe('已压缩上下文');
    await adapter.dispose();
  });

  it('★ 有指标但未降反升（after>=before）→ 诚实渲染真实指标，不得静默转原文', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 90500, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete. Tokens: 90500 -> 201210 (saved -110710).');
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'completed' });
    // 指标照出（用户自己看得见没省下多少）；不得退回 `Compaction complete. Tokens: …` 原文。
    expect(done?.title).toContain('已压缩上下文：');
    expect(done?.title).toContain('90.5k');
    expect(done?.title).toContain('201k');
    // 未真降 ⇒ 不回填水位。
    expect(events.find((e) => e.type === 'usage.update')).toBeUndefined();
    await adapter.dispose();
  });

  it('★ 引擎零输出（中止分支一个字都不发）→ 收「未发生压缩」，卡不得停在 in_progress', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, '');
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'canceled', title: '未发生压缩' });
    // 同一张卡：起跑帧与收尾帧同号，且末帧为终态（不得停在 in_progress）。
    const cards = compactCards(events);
    expect(new Set(cards.map((c) => c.toolCallId)).size).toBe(1);
    expect(done?.status).not.toBe('in_progress');
    await adapter.dispose();
  });

  it('★ 兜底：prompt 抛错 → 收 failed（卡不得停在 in_progress，契约 22 后半句）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    as.client = { prompt: async () => { throw new Error('ACP connection closed'); } };
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'failed' });
    expect(done?.title).toContain('ACP connection closed');
    // 起跑帧之后必须有终态帧（不能只有 in_progress）。
    expect(compactCards(events).length).toBeGreaterThanOrEqual(2);
    await adapter.dispose();
  });

  it('★ 兜底（catch 路径）：prompt 抛错且用户主动停止 → 收 canceled（不得残留 in_progress）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        // 模拟「用户在本回合进行中点停止」，再让 prompt 以错误收尾。
        (as as unknown as { promptCancelRequested: boolean }).promptCancelRequested = true;
        throw new Error('cancelled by user');
      },
    };
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'canceled' });
    expect(done?.title).toBe('未发生压缩');
    await adapter.dispose();
  });

  it('★ 失败帧里的超窗真值回填占用环 —— lastUsage 未定义时同样回填（事故会话形态）', async () => {
    // fork 后空引擎会话：lastUsage 从未被写过（引擎没推过 usage、resume 也无锚点），
    // 而「压缩因超窗失败」恰恰是最需要把真值灌进环的场合。判据不得以 lastUsage 为前提。
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = undefined;
    mockCompactTurn(
      as,
      "Compaction failed: This model's maximum context length is 1048576 tokens. However, you requested 1153198 tokens (1121198 in the messages, 32000 in the completion).",
    );
    events.length = 0;
    await adapter.prompt('/compact');
    expect(lastCompact(events)).toMatchObject({ status: 'failed' });
    const upd = events.find((e) => e.type === 'usage.update');
    expect(upd).toMatchObject({ used: 1121198 });
    await adapter.dispose();
  });

  it('★ 兜底让位：真实成功帧已收尾后，随后异常不得把「已压缩上下文 N→M」顶成失败', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete. Tokens: 201210 -> 90500 (saved 110710).');
    events.length = 0;
    await adapter.prompt('/compact');
    const cards = compactCards(events);
    expect(cards.at(-1)).toMatchObject({ status: 'completed' });
    expect(cards.at(-1)?.title).toContain('已压缩上下文：');
    // 让位台账：收尾块跑完后必须已置位 —— 否则后续兜底会覆盖这张成功卡。
    expect((as as unknown as { compactCardSettled: boolean }).compactCardSettled).toBe(true);
    await adapter.dispose();
  });

  it('★ 让位真执行：真实成功帧收尾后再走兜底 → 「已压缩上下文 N→M」不被顶成失败', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 201210, size: 1048576 };
    mockCompactTurn(as, 'Compaction complete. Tokens: 201210 -> 90500 (saved 110710).');
    events.length = 0;
    await adapter.prompt('/compact');
    const settledTitle = compactCards(events).at(-1)?.title;
    expect(settledTitle).toContain('已压缩上下文：');
    const before = compactCards(events).length;
    // 收尾之后再触发兜底（catch / 早退两条路径共用的那个出口）。
    (as as unknown as { settleCompactCardFallback: (t: number, f: boolean, d?: string) => void })
      .settleCompactCardFallback(1, true, 'boom');
    // 让位生效：没有新增帧，成功卡未被改写。
    expect(compactCards(events)).toHaveLength(before);
    expect(compactCards(events).at(-1)?.title).toBe(settledTitle);
    expect(compactCards(events).at(-1)?.status).toBe('completed');
    await adapter.dispose();
  });

  it('★ 未识别的引擎文本 → 收 failed 并保留原文（绝不归一成「已压缩上下文」假成功）', async () => {
    // dist 实证：`/compact snapcompact …` 的拒收回执走 t.output() 同一 command_output
    // 通道。宽判据（「非空就归一」）会把它变成成功的标记标题，且标记标题还能让加载期
    // 收敛翻不了案 —— 与本次要修的「失败静默伪装成功」同一形态。
    const { adapter, as, events } = makeAdapter();
    mockCompactTurn(as, '/compact snapcompact does not take focus instructions (it archives history without an LLM summary).');
    events.length = 0;
    await adapter.prompt('/compact');
    const done = lastCompact(events);
    expect(done).toMatchObject({ status: 'failed' });
    expect(done?.title).toContain('does not take focus instructions');
    expect(compactCards(events).some((c) => c.title === '已压缩上下文')).toBe(false);
    await adapter.dispose();
  });
});

/**
 * omp thinking 值域的模型归属回归锚点 —— 渲染层与远端都按 \`model\` 归属丢弃旧模型
 * 值域（桌面 src/renderer/src/effort.ts omp 分支 / 远端 remoteService 视图）。
 * omp 的 thinking configOption 是模型相关的（带模型 spawn 后才扩展出精细档），
 * 而切模型后引擎不保证回推 config_option_update：thinking.update 少了归属，
 * 界面就会一直挂着上一个模型的档位。锚点：① 引擎实报模型优先打标；② 模型项与
 * thinking 项顺序无关；③ 运行时面无模型项时用适配器当前模型兜底。
 */
describe('OmpAdapter thinking 值域的模型归属', () => {
  const thinkingEvents = (events: EngineEvent[]) => events.filter((e) => e.type === 'thinking.update');
  const configUpdate = (options: Json[]): { update: Json } => ({
    update: { sessionUpdate: 'config_option_update', configOptions: options },
  });
  const thinkingOption: Json = {
    id: 'thinking',
    currentValue: 'high',
    options: [{ value: 'off' }, { value: 'auto' }, { value: 'high' }, { value: 'max' }],
  };

  it('引擎实报模型回填 currentModelId，thinking 值域带该归属', async () => {
    const { adapter, as, events } = makeAdapter();
    as.currentModelId = 'old/model';
    as.onSessionUpdate(configUpdate([
      { id: 'model', currentValue: 'new/model', options: [{ value: 'old/model' }, { value: 'new/model' }] },
      thinkingOption,
    ]));
    expect(as.currentModelId).toBe('new/model');
    expect(thinkingEvents(events)[0]).toMatchObject({ type: 'thinking.update', current: 'high', model: 'new/model' });
    await adapter.dispose();
  });

  it('模型项排在 thinking 之后同样打对归属（项顺序无契约）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.currentModelId = 'old/model';
    as.onSessionUpdate(configUpdate([
      thinkingOption,
      { id: 'model', currentValue: 'new/model', options: [{ value: 'new/model' }] },
    ]));
    expect(thinkingEvents(events)[0]).toMatchObject({ model: 'new/model' });
    await adapter.dispose();
  });

  it('运行时面无模型项（空 currentValue）时归属回退到适配器当前模型', async () => {
    const { adapter, as, events } = makeAdapter();
    as.currentModelId = 'p/a';
    as.onSessionUpdate(configUpdate([{ id: 'model', currentValue: '', options: [] }, thinkingOption]));
    expect(as.currentModelId).toBe('p/a');
    expect(thinkingEvents(events)[0]).toMatchObject({ model: 'p/a' });
    await adapter.dispose();
  });

  it('setModel 成功后的乐观 models.update 不影响后续 thinking 归属来源', async () => {
    const { adapter, as, events } = makeAdapter();
    as.currentModelId = 'p/a';
    as.onSessionUpdate(configUpdate([thinkingOption]));
    expect(thinkingEvents(events)[0]).toMatchObject({ model: 'p/a' });
    await adapter.dispose();
  });
});

/**
 * 思考档下发字段名回归 —— omp 的 ACP 面（自 v13.14.2 起）只读 `params.configId`，
 * 从不认 optionId。2026-09-16 前的实现写的是 optionId → 每次下发都被引擎拒绝
 * （Invalid params / Unknown ACP config option: undefined），又被 prompt() 的
 * 静默 catch 吞掉，导致 omp 思考档自接入起从未真正生效（引擎一直跑自身默认档）。
 * 锚点：① 主路径 payload 必须是 configId；② 被拒才二段降级 optionId；
 * ③ 两段都失败必须留兼容账（不静默）；④ 未指定 effort 不下发。
 */
describe('OmpAdapter 思考档下发字段名（setSessionConfigOption）', () => {
  it('主路径用 configId 下发 effort（不再是 optionId）', async () => {
    const { adapter, as } = makeAdapter();
    as.sessionId = 'sess-1';
    const calls: unknown[] = [];
    as.client = {
      setSessionConfigOption: async (params: unknown) => {
        calls.push(params);
        return { configOptions: [] };
      },
    };
    await as.applyThinking('max');
    expect(calls).toEqual([{ sessionId: 'sess-1', configId: 'thinking', value: 'max' }]);
    await adapter.dispose();
  });

  it('configId 被拒时二段降级 optionId（旧版兼容）', async () => {
    const { adapter, as } = makeAdapter();
    as.sessionId = 'sess-2';
    const seen: string[] = [];
    as.client = {
      setSessionConfigOption: async (params: Record<string, unknown>) => {
        const field = 'configId' in params ? 'configId' : 'optionId';
        seen.push(field);
        if (field === 'configId') throw new Error('Invalid params');
        return {};
      },
    };
    await as.applyThinking('high');
    expect(seen).toEqual(['configId', 'optionId']);
    await adapter.dispose();
  });

  it('两段都被拒 → 记兼容账（不再静默吞掉）', async () => {
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => {});
    try {
      const { adapter, as } = makeAdapter();
      as.sessionId = 'sess-3';
      as.client = {
        setSessionConfigOption: async () => {
          throw new Error('Unknown ACP config option: undefined');
        },
      };
      await as.applyThinking('low');
      expect(record).toHaveBeenCalledWith(
        'omp',
        'rejected-method',
        'setSessionConfigOption(thinking)',
        expect.stringContaining('Unknown ACP config option'),
      );
      await adapter.dispose();
    } finally {
      record.mockRestore();
    }
  });

  it('effort 缺省（未显式选档）不下发', async () => {
    const { adapter, as } = makeAdapter();
    let called = 0;
    as.client = {
      setSessionConfigOption: async () => {
        called += 1;
        return {};
      },
    };
    await as.applyThinking(undefined);
    expect(called).toBe(0);
    await adapter.dispose();
  });
});

/**
 * 引擎忙拒（session_busy / -32003）回归 —— omp 18.1.18 源码实证：异步后台作业结果
 * 注入会自起「接续回合」，而服务端事件映射在没有开放 promptTurn 时直接丢弃（客户端
 * 收不到任何通知），唯一可感知的信号就是此刻 session/prompt 被 -32003 拒绝。该拒绝
 * 意味着消息尚未送达引擎：必须退避重投而不是判错（2026-09-17 实证「好了」丢失）。
 * 锚点：① 忙拒 → 不发射 error 事件、退避后原样重投；② 重投窗口耗尽才按错误收尾；
 * ③ 等待期间用户停止 → 立即按 cancelled 收尾且不再重投。
 */
describe('OmpAdapter 引擎忙拒重投（session_busy）', () => {
  const busyError = () =>
    Object.assign(
      new Error('Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.'),
      { code: -32003, data: { reason: 'session_busy', hint: 'steer|followUp|wait' } },
    );

  it('忙拒 → 不判错，退避后原样重投同一消息（消息不丢）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.sessionId = 'sess-busy';
      const sent: unknown[] = [];
      let calls = 0;
      as.client = {
        prompt: async (params: unknown) => {
          sent.push(params);
          calls += 1;
          if (calls === 1) throw busyError();
          return { stopReason: 'end_turn' };
        },
      };
      const turn = adapter.prompt('好了');
      await vi.advanceTimersByTimeAsync(1_500);
      await turn;
      expect(calls).toBe(2);
      expect(sent[1]).toEqual(sent[0]); // 同一消息原样重投
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'end_turn' });
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('重投窗口耗尽才按错误回合收尾', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.sessionId = 'sess-busy2';
      let calls = 0;
      as.client = {
        prompt: async () => {
          calls += 1;
          throw busyError();
        },
      };
      const turn = adapter.prompt('再来');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events.some((e) => e.type === 'error')).toBe(false); // 窗口内不判错
      await vi.advanceTimersByTimeAsync(200_000);
      await turn;
      expect(calls).toBeGreaterThanOrEqual(5); // 多次退避重投
      const err = events.find((e) => e.type === 'error');
      expect(err && 'message' in err ? err.message : '').toContain('already processing');
      expect(events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('重投等待期间用户停止 → 立即按 cancelled 收尾且不再重投', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.sessionId = 'sess-busy3';
      let calls = 0;
      as.client = {
        prompt: async () => {
          calls += 1;
          throw busyError();
        },
        cancel: async () => ({}),
      };
      const turn = adapter.prompt('停下');
      await vi.advanceTimersByTimeAsync(0); // 进入第一次退避等待
      await adapter.cancel();
      await vi.advanceTimersByTimeAsync(3_000);
      await turn;
      expect(calls).toBe(1);
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'cancelled' });
      // 非压缩回合：绝不能凭空发出压缩卡（2026-10-05 实施审核 blocker 回归锚点）——
      // 早退兜底若无 `if (compactTurn)` 与「本回合开过卡」自证，这里会多出一张
      // 双端常驻的「未发生压缩」幻影卡并落库。
      expect(events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact')).toHaveLength(0);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 压缩回合 busy 退避期用户停止 → 同号收 canceled，无孤儿 in_progress', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.sessionId = 'sess-compact-busy';
      as.client = { prompt: async () => { throw busyError(); }, cancel: async () => ({}) };
      const turn = adapter.prompt('/compact');
      await vi.advanceTimersByTimeAsync(0); // 进入第一次退避等待
      await adapter.cancel();
      await vi.advanceTimersByTimeAsync(3_000);
      await turn;
      const cards = events.filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolKind === 'compact',
      );
      // 起跑 in_progress 必须被同一张卡收尾（同号），且末帧为终态。
      expect(new Set(cards.map((c) => c.toolCallId)).size).toBe(1);
      expect(cards.at(-1)).toMatchObject({ status: 'canceled' });
      expect(cards.at(-1)?.status).not.toBe('in_progress');
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 从未压缩过的会话：非压缩回合 busy 退避期停止 → 不得凭空发出压缩卡', async () => {
    // 实施审核 blocker 回归锚点：早退兜底若既无 `if (compactTurn)`、也无「本回合确实
    // 开过卡」的自证，就会在从未压缩过的会话上造出一张双端常驻的「未发生压缩」幻影卡
    // （toolKind='compact' 直接进 CompactionCard，且随 tool.upsert 落库）。
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeAdapter();
      as.sessionId = 'sess-plain-busy';
      as.client = { prompt: async () => { throw busyError(); }, cancel: async () => ({}) };
      const turn = adapter.prompt('普通消息');
      await vi.advanceTimersByTimeAsync(0);
      await adapter.cancel();
      await vi.advanceTimersByTimeAsync(3_000);
      await turn;
      expect(events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact')).toHaveLength(0);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * 启动模型对齐回归 —— resume 回来的引擎会话保留其持久化模型（--model flag 不
 * 覆盖 resume 的存储配置），cron switchEngine 同引擎目标在适配器挂起期
 * setModel 只落了 meta，resume 后引擎仍跑旧模型（composer 与真实生效都被引擎
 * 实报接管）。锚点：① 期望 ≠ 实报时下发 setModel 对齐；② 一致或期望为空不
 * 下发；③ 下发失败仅留痕不阻断启动。
 */
describe('OmpAdapter 启动模型对齐（resume 漂移 reconcile）', () => {
  it('期望与引擎实报不符：下发 setModel 对齐为期望模型', async () => {
    const { adapter, as, events } = makeAdapter();
    as.sessionId = 'sess-r1';
    as.currentModelId = 'engine/glm-5.3'; // applyConfigOptions 后的引擎实报
    const calls: unknown[] = [];
    as.client = {
      unstable_setSessionModel: async (params: unknown) => {
        calls.push(params);
        return {};
      },
    };
    await as.reconcileModelAfterStart('cfg/gemini-3.8-flash');
    expect(calls).toEqual([{ sessionId: 'sess-r1', modelId: 'cfg/gemini-3.8-flash' }]);
    expect(as.currentModelId).toBe('cfg/gemini-3.8-flash');
    expect(events.filter((e) => e.type === 'models.update').at(-1)).toMatchObject({ current: 'cfg/gemini-3.8-flash' });
    await adapter.dispose();
  });

  it('实报与期望一致 / 期望为空或缺省：不下发', async () => {
    const { adapter, as } = makeAdapter();
    as.sessionId = 'sess-r2';
    as.currentModelId = 'cfg/gemini';
    let called = 0;
    as.client = {
      unstable_setSessionModel: async () => {
        called += 1;
        return {};
      },
    };
    await as.reconcileModelAfterStart('cfg/gemini');
    await as.reconcileModelAfterStart('');
    await as.reconcileModelAfterStart(undefined);
    expect(called).toBe(0);
    await adapter.dispose();
  });

  it('下发失败仅留痕不抛出（对齐失败不阻断启动）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.sessionId = 'sess-r3';
    as.currentModelId = 'engine/glm';
    as.client = {
      unstable_setSessionModel: async () => {
        throw new Error('no such method');
      },
      setSessionConfigOption: async () => {
        throw new Error('no such method either');
      },
    };
    await expect(as.reconcileModelAfterStart('cfg/gemini')).resolves.toBeUndefined();
    // 2026-10-04 事故回归锚点：模型不在引擎目录里时 `--model`/setModel 双双被拒，
    // 引擎静默按实报模型继续跑（用户选 5.5 实际跑 4.5）—— 必须弹可见 notice，
    // 否则「选了没生效」在界面上与成功不可区分（额度照烧）。
    const notices = events.filter((e): e is Extract<EngineEvent, { type: 'system.notice' }> => e.type === 'system.notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.turnId).toBe(-1);
    expect(notices[0]!.text).toContain('cfg/gemini');
    expect(notices[0]!.text).toContain('engine/glm');
    await adapter.dispose();
  });

  it('对齐成功不弹 notice（失败提示不得污染正常路径）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.sessionId = 'sess-r4';
    as.currentModelId = 'engine/glm';
    as.client = {
      unstable_setSessionModel: async () => ({}),
    };
    await as.reconcileModelAfterStart('cfg/gemini');
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
    await adapter.dispose();
  });
});

/**
 * 伪工具转录（` ```cmd glob path=… `）假正常收尾的引擎层回归锚点。
 *
 * 2026-10-18 事故：omp + gemini-3.8-flash 把工具调用写成文本，整回合零真实
 * toolCall，却继续编造测试通过/提交 SHA（58,107 字符 / 27 处伪转录），引擎按
 * `end_turn` 正常收尾。判据本体在 `./textToolTranscriptGuard`（omp-rpc 共用），
 * 本组只钉接线：命中 → provider error（语言无关 code + transient）→ error 收尾；
 * 真实 toolCall 之后的短引用/用户取消不误伤。
 */
describe('OmpAdapter 伪工具转录假正常检测', () => {
  /** 两处伪调用（`glob path=` / `grep path= pattern=`）+ 伪输出围栏。 */
  const TRANSCRIPT = [
    '```cmd',
    'glob path="docs/features/04-features/*.md"',
    '```',
    '```',
    'docs/features/04-features/04-45-background-tasks.md',
    '```',
    '```cmd',
    'grep path="docs/features/04-features/*.md" pattern="WorkflowCard"',
    '```',
    '```',
    'docs/features/04-features/04-42-subagent-execution-modal.md:37: WorkflowCard',
    '```',
  ].join('\n');

  const mockTurn = (as: AdapterInternals, fn: () => void, stopReason = 'end_turn'): void => {
    as.client = {
      prompt: async () => {
        fn();
        return { stopReason, usage: { inputTokens: 10, outputTokens: 36, totalTokens: 46 } };
      },
    };
  };

  it('零真实 toolCall + 伪转录 → provider error（omp-text-tool-transcript, transient）+ error 收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurn(as, () => {
      as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSCRIPT } } });
    });
    events.length = 0;
    await adapter.prompt('继续');
    const err = events.find((e) => e.type === 'error');
    expect(err).toMatchObject({
      source: 'provider',
      code: 'omp-text-tool-transcript',
      transient: true,
      retryMaxAttempts: 1,
    });
    // 纠正提示必须点名「不要输出伪调用」——只重发「继续」会顺着已污染上下文继续编造。
    expect((err as Extract<EngineEvent, { type: 'error' }>).retryText).toContain('不要输出伪工具调用转录');
    expect(events.find((e) => e.type === 'session.contextLost')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('伪转录之后有真实 toolCall → 不改判（最后一次调用已清空判据缓冲）', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurn(as, () => {
      as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSCRIPT } } });
      as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-real-1', status: 'in_progress', rawInput: {} } });
    });
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('真实 toolCall 之后又成规模伪转录 → 只记账、不改判（重试会重做已完成的真实工作）', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurn(as, () => {
      as.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-real-2', status: 'completed', rawInput: {} } });
      as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSCRIPT } } });
    });
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });

  it('/compact 回合不参与伪转录改判（压缩回执可能复述工具文本）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.lastUsage = { used: 100, size: 1000 };
    mockTurn(as, () => {
      as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSCRIPT } } });
    });
    events.length = 0;
    await adapter.prompt('/compact');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'compact',
    });
    await adapter.dispose();
  });

  it('用户取消（cancelled）即便有伪转录也不改判', async () => {
    const { adapter, as, events } = makeAdapter();
    mockTurn(
      as,
      () => {
        as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSCRIPT } } });
      },
      'cancelled',
    );
    events.length = 0;
    await adapter.prompt('继续');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
    await adapter.dispose();
  });

  it('跨回合重置：上一回合的伪转录不泄漏进下一回合判定', async () => {
    const { adapter, as, events } = makeAdapter();
    let first = true;
    as.client = {
      prompt: async () => {
        if (first) {
          first = false;
          as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSCRIPT } } });
        } else {
          as.onSessionUpdate({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } } });
        }
        return { stopReason: 'end_turn' };
      },
    };
    await adapter.prompt('第一问'); // 命中检测的回合
    events.length = 0;
    await adapter.prompt('第二问');
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    await adapter.dispose();
  });
});
