/**
 * ClaudeAdapter 代码评审结论（`ReportFindings`）回归锚点。
 *
 * 覆盖：
 *  ① 工具名必须归 `review`，**不得**被 `includes('find')` 误判成 search；
 *  ② 入参 snake_case → 归一化 camelCase（shortSummary / failureScenario / verdict / outcome）；
 *  ③ 数据层不截断（40 条全收）；
 *  ④ 畸形条目丢弃、别名 `report_findings` 同认；
 *  ⑤ 只有 level、无 findings 时仍建卡（空清单如实呈现）。
 *
 * 直调 `handleLine`，不 spawn 子进程。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';

type Json = Record<string, unknown>;
type AdapterInternals = { handleLine(line: string): void; dispose(): Promise<void> };
type ToolUpsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const adapters: ClaudeAdapter[] = [];

function makeAdapter(): { as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  adapters.push(adapter);
  return { as: adapter as unknown as AdapterInternals, events };
}

const line = (ev: Json): string => JSON.stringify(ev);
const upserts = (events: EngineEvent[]): ToolUpsert[] =>
  events.filter((e): e is ToolUpsert => e.type === 'tool.upsert');

function toolUse(id: string, name: string, input: Json): string {
  return line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
}

function finding(overrides: Json = {}): Json {
  return {
    file: 'src/main/foo.ts',
    line: 42,
    summary: '并发 flush 时 map 未加锁',
    short_summary: '并发竞态',
    failure_scenario: '两个会话同时 flush → 后者覆盖前者',
    category: 'correctness',
    verdict: 'CONFIRMED',
    ...overrides,
  };
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('ClaudeAdapter ReportFindings', () => {
  it('toolKind=review（不被 find 子串误判成 search），入参归一化为结构化 findings', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('rev-1', 'ReportFindings', { level: 'high', findings: [finding()] }));

    const card = upserts(events).find((e) => e.toolCallId === 'rev-1');
    expect(card).toMatchObject({
      toolKind: 'review',
      toolName: 'ReportFindings',
      title: '1 findings',
      status: 'in_progress',
      content: {
        findings: {
          level: 'high',
          items: [
            {
              file: 'src/main/foo.ts',
              line: 42,
              summary: '并发 flush 时 map 未加锁',
              shortSummary: '并发竞态',
              failureScenario: '两个会话同时 flush → 后者覆盖前者',
              category: 'correctness',
              verdict: 'CONFIRMED',
            },
          ],
        },
      },
    });
  });

  it('修复后重报的 outcome 与 PLAUSIBLE 验证态原样保留', () => {
    const { as, events } = makeAdapter();
    as.handleLine(
      toolUse('rev-2', 'ReportFindings', {
        findings: [
          finding({ verdict: 'PLAUSIBLE', outcome: 'fixed' }),
          finding({ line: undefined, verdict: undefined, outcome: 'no_change_needed' }),
        ],
      }),
    );

    const items = upserts(events).find((e) => e.toolCallId === 'rev-2')?.content?.findings?.items;
    expect(items?.[0]).toMatchObject({ verdict: 'PLAUSIBLE', outcome: 'fixed' });
    expect(items?.[1]).toMatchObject({ outcome: 'no_change_needed' });
    expect(items?.[1] && 'verdict' in items[1]).toBe(false);
    expect(items?.[1]?.line).toBeUndefined();
  });

  it('数据层不截断：40 条全部进入 content.findings', () => {
    const { as, events } = makeAdapter();
    const findings = Array.from({ length: 40 }, (_, i) => finding({ file: `src/f${i}.ts`, line: i + 1 }));
    as.handleLine(toolUse('rev-3', 'ReportFindings', { findings }));

    expect(upserts(events).find((e) => e.toolCallId === 'rev-3')?.content?.findings?.items).toHaveLength(40);
  });

  it('畸形条目（缺 file/summary/failure_scenario）被丢弃，不产生半截行', () => {
    const { as, events } = makeAdapter();
    as.handleLine(
      toolUse('rev-4', 'ReportFindings', {
        findings: [finding(), { file: 'src/x.ts', summary: '只有摘要' }, { summary: '缺 file', failure_scenario: 'x' }, null],
      }),
    );

    expect(upserts(events).find((e) => e.toolCallId === 'rev-4')?.content?.findings?.items).toHaveLength(1);
  });

  it('别名 report_findings 同认', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('rev-5', 'report_findings', { findings: [finding()] }));

    expect(upserts(events).find((e) => e.toolCallId === 'rev-5')?.toolKind).toBe('review');
  });

  it('只有 level、无 findings：仍建卡并如实给空清单', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('rev-6', 'ReportFindings', { level: 'low' }));

    expect(upserts(events).find((e) => e.toolCallId === 'rev-6')).toMatchObject({
      toolKind: 'review',
      content: { findings: { level: 'low', items: [] } },
    });
  });
});
