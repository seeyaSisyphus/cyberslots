/**
 * ClaudeAdapter 子代理「模型漂移」审计（只进兼容性审计，不打断会话）：
 *  ① 本应用为某角色钉过模型，但引擎回报的模型与该意图（经别名映射后）不一致 → 记 model-drift；
 *  ② 别名映射后一致（用户配 sonnet、env 映射成 deepseek-flash 属正常）→ 不记；
 *  ③ 不在本应用角色表里的**引擎内置代理**（Explore 等）→ 不记：其固定槽位是引擎语义，
 *     不是本应用配置被改写（这条正是 2026-09-22 用户困惑的源头，已在卡片与设置页如实展示）；
 *  ④ 角色选「跟随主模型」（inherit）→ 不记；
 *  ⑤ 同一模型值只判一次；终态报告给出另一个模型时会再判一次（不放过真漂移）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const audit = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('../compatAudit', () => ({
  compatAudit: { record: audit.record, snapshot: () => ({ engines: {}, logFile: '' }) },
}));
/** 别名 → 实际模型映射做成可控桩：真值读本机 ~/.claude/settings.json，不能进单测。 */
vi.mock('./resolveClaude', async (importActual) => ({
  ...(await importActual<typeof import('./resolveClaude')>()),
  resolveClaudeActualModelId: (alias: string) => (alias === 'haiku' ? 'mapped-haiku' : alias),
}));

import type { EngineEvent, ResolvedSubagentDef } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';

type FakeChild = { stdin: { write(s: string): boolean } };
type Priv = { handleLine(line: string): void };

function make(defs: ResolvedSubagentDef[], takeovers?: string[]): { adapter: ClaudeAdapter; events: EngineEvent[]; priv: Priv } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', subagentRoles: defs, builtinAgentTakeovers: takeovers }, (e) => events.push(e));
  (adapter as unknown as { child: FakeChild }).child = { stdin: { write: () => true } };
  return { adapter, events, priv: adapter as unknown as Priv };
}

const role = (model: string): ResolvedSubagentDef => ({ slug: 'explorer', description: '只读探索', prompt: 'p', model });

/** 开卡：Task/Agent 的 tool_use（subagent_type 即引擎侧 agent 名）。 */
const openCard = (priv: Priv, type: string): void =>
  priv.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探针', subagent_type: type } }] } }));

/** 子代理转发帧自带的实时模型（早于终态报告）。 */
const upserts = (events: EngineEvent[]): Extract<EngineEvent, { type: 'tool.upsert' }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-1');

const forwardedModel = (priv: Priv, model: string): void =>
  priv.handleLine(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'agent-1', message: { model, content: [{ type: 'text', text: 'x' }] } }));

/** 终态结构化报告（resolvedModel）。 */
const lateReport = (priv: Priv, resolvedModel: string): void =>
  priv.handleLine(JSON.stringify({
    type: 'user',
    tool_use_result: { status: 'completed', agentType: 'explorer', resolvedModel, content: [{ type: 'text', text: 'ok' }] },
    message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'ok' }] },
  }));

beforeEach(() => audit.record.mockClear());

describe('ClaudeAdapter 子代理模型漂移审计', () => {
  it('同名接管下：任务卡 agentType 是原生名 Explore，对账仍取来源角色模型', () => {
    const { adapter, priv } = make([role('haiku')], ['claude:Explore']);
    openCard(priv, 'Explore');
    forwardedModel(priv, 'other-model');
    expect(audit.record).toHaveBeenCalledWith(
      'claude',
      'model-drift',
      expect.stringContaining('Explore'),
      expect.objectContaining({ intent: 'haiku', expected: 'mapped-haiku', actual: 'other-model' }),
    );
    void adapter.dispose();
  });


  it('配置值被改写 → 记一条 model-drift（带角色/意图/期望/实际）', () => {
    const { adapter, events, priv } = make([role('haiku')]);
    openCard(priv, 'explorer');
    forwardedModel(priv, 'other-model');
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      'claude',
      'model-drift',
      expect.stringContaining('explorer'),
      expect.objectContaining({ slug: 'explorer', intent: 'haiku', expected: 'mapped-haiku', actual: 'other-model' }),
    );
    // 卡面同屏对账：漂移帧必须带 configured + drift（用户第一眼看到「配的 X → 实际 Y」）。
    const meta = upserts(events).filter((e) => e.content?.subagent?.drift === true).at(-1)?.content?.subagent;
    expect(meta).toMatchObject({ model: 'other-model', configured: 'haiku', drift: true });
    void adapter.dispose();
  });

  it('别名映射后一致（含窗口后缀）→ 不记：这是正常重定向，不是漂移', () => {
    const { adapter, priv } = make([role('haiku')]);
    openCard(priv, 'explorer');
    forwardedModel(priv, 'mapped-haiku');
    expect(audit.record).not.toHaveBeenCalled();
    void adapter.dispose();

    const second = make([role('k3-256k')]);
    openCard(second.priv, 'explorer');
    forwardedModel(second.priv, 'k3-256k[1M]'); // 基名相同（窗口变体后缀不算漂移）
    expect(audit.record).not.toHaveBeenCalled();
    void second.adapter.dispose();
  });

  it('引擎内置代理（不在本应用角色表）→ 不记：固定槽位是引擎语义', () => {
    const { adapter, priv } = make([role('haiku')]);
    openCard(priv, 'Explore');
    forwardedModel(priv, 'k3-256k[1M]');
    expect(audit.record).not.toHaveBeenCalled();
    void adapter.dispose();
  });

  it('角色选「跟随主模型」→ 不记（inherit 本就随会话变化）', () => {
    const { adapter, priv } = make([role('inherit')]);
    openCard(priv, 'explorer');
    forwardedModel(priv, 'whatever-model');
    expect(audit.record).not.toHaveBeenCalled();
    void adapter.dispose();
  });

  it('幂等与迟到复判：同一模型只判一次；终态给出另一个模型时再判一次', () => {
    const { adapter, priv } = make([role('haiku')]);
    openCard(priv, 'explorer');
    forwardedModel(priv, 'other-model');
    forwardedModel(priv, 'other-model');
    expect(audit.record).toHaveBeenCalledTimes(1);
    lateReport(priv, 'third-model');
    expect(audit.record).toHaveBeenCalledTimes(2);
    expect(audit.record).toHaveBeenLastCalledWith(
      'claude',
      'model-drift',
      expect.stringContaining('引擎回报 third-model'),
      expect.objectContaining({ actual: 'third-model' }),
    );
    void adapter.dispose();
  });
});
