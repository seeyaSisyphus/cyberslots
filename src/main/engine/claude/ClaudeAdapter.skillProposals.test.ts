/**
 * ClaudeAdapter 技能提案（`ProposeSkills` / `propose_skills`）回归锚点。
 *
 * 覆盖：
 *  ① 两种工具名都归 `skill_proposal`，入参归一化为结构化 proposals（skillMd 全文保留）；
 *  ② 标题兜底：单条取技能名、多条取条数；
 *  ③ 畸形条目丢弃、正文字段不截断（契约 225）；
 *  ④ CLI 自产 tool_result 正常收卡（text 保留，不覆盖提案数据面）；
 *  ⑤ 若某版本走 can_use_tool，也直接 allow、不 park 成审批卡（compat audit 留痕）。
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

function toolResult(id: string, text: string, isError = false): string {
  return line({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
  });
}

const md = '---\nname: alpha-skill\ndescription: old\n---\n\n# Alpha\n\nDo the thing.\n';

function proposal(overrides: Json = {}): Json {
  return {
    name: 'alpha-skill',
    kind: 'new',
    description: 'Use when alpha work is needed',
    evidence: ['memory/alpha.md'],
    skillMd: md,
    ...overrides,
  };
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('ClaudeAdapter ProposeSkills', () => {
  it('线网工具名 propose_skills → toolKind=skill_proposal，结构化提案入卡', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('ps-1', 'propose_skills', { proposals: [proposal()] }));

    expect(upserts(events).find((e) => e.toolCallId === 'ps-1')).toMatchObject({
      toolKind: 'skill_proposal',
      toolName: 'propose_skills',
      title: 'alpha-skill',
      status: 'in_progress',
      content: {
        skillProposals: {
          items: [
            {
              name: 'alpha-skill',
              kind: 'new',
              description: 'Use when alpha work is needed',
              evidence: ['memory/alpha.md'],
              skillMd: md,
            },
          ],
        },
      },
    });
  });

  it('SDK 类型名 ProposeSkills 同样识别；多条标题取条数', () => {
    const { as, events } = makeAdapter();
    as.handleLine(
      toolUse('ps-2', 'ProposeSkills', {
        proposals: [proposal({ name: 'alpha' }), proposal({ name: 'beta' })],
      }),
    );

    const card = upserts(events).find((e) => e.toolCallId === 'ps-2');
    expect(card).toMatchObject({ toolKind: 'skill_proposal', title: '2 skill proposals' });
    expect(card?.content?.skillProposals?.items.map((i) => i.name)).toEqual(['alpha', 'beta']);
  });

  it('improvement 的 target 原样保留；非法条目丢弃', () => {
    const { as, events } = makeAdapter();
    as.handleLine(
      toolUse('ps-3', 'propose_skills', {
        proposals: [
          proposal({ name: 'alpha-skill', kind: 'improvement', target: 'alpha-skill' }),
          { name: 'Bad Name', kind: 'new', description: 'x', skillMd: md },
        ],
      }),
    );

    const items = upserts(events).find((e) => e.toolCallId === 'ps-3')?.content?.skillProposals?.items;
    expect(items).toHaveLength(1);
    expect(items?.[0]).toMatchObject({ kind: 'improvement', target: 'alpha-skill' });
  });

  it('skillMd 全文保留，不做截断（契约 225）', () => {
    const { as, events } = makeAdapter();
    const big = `---\nname: big\n---\n\n${'line\n'.repeat(20_000)}`;
    as.handleLine(toolUse('ps-4', 'propose_skills', { proposals: [proposal({ name: 'big', skillMd: big })] }));

    const stored = upserts(events).find((e) => e.toolCallId === 'ps-4')?.content?.skillProposals?.items[0]?.skillMd;
    expect(stored).toBe(big);
  });

  it('CLI 自产 tool_result 收卡：text 落地、卡片 completed', () => {
    const { as, events } = makeAdapter();
    as.handleLine(toolUse('ps-5', 'propose_skills', { proposals: [proposal()] }));
    const receipt = 'Shown 1 skill proposal(s) on the review card. Do not wait for the user.';
    as.handleLine(toolResult('ps-5', receipt));

    expect(upserts(events).find((e) => e.toolCallId === 'ps-5' && e.status === 'completed')).toMatchObject({
      status: 'completed',
      content: { text: receipt },
    });
  });

  it('can_use_tool 防御性 allow：不 park 成审批卡，且真的回 control_response（防回合挂起）', () => {
    const { as, events } = makeAdapter();
    const writes: string[] = [];
    // 注入可观察 stdin：respondPermission 内部经 this.send → child.stdin.write。
    // 没有 child 时 send 静默返回 false，删掉回包逻辑的回归仍会绿（这条用例的缺口）。
    const internals = as as unknown as { child: unknown };
    internals.child = { stdin: { write: (s: string) => writes.push(s) } };
    try {
      as.handleLine(
        line({
          type: 'control_request',
          request_id: 'req-1',
          request: { subtype: 'can_use_tool', tool_name: 'ProposeSkills', input: { proposals: [proposal()] } },
        }),
      );
    } finally {
      internals.child = undefined;
    }

    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    const responses = writes
      .map((w) => JSON.parse(w) as { type?: string; response?: { request_id?: string; response?: { behavior?: string } } })
      .filter((w) => w.type === 'control_response');
    expect(responses).toHaveLength(1);
    expect(responses[0]?.response?.request_id).toBe('req-1');
    expect(responses[0]?.response?.response?.behavior).toBe('allow');
  });

  it('improvement 的展示名可与 target 不同（name 不是保存身份）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(
      toolUse('ps-6', 'propose_skills', {
        proposals: [proposal({ name: 'Review Loop v2', kind: 'improvement', target: 'alpha-skill' })],
      }),
    );
    const item = upserts(events).find((e) => e.toolCallId === 'ps-6')?.content?.skillProposals?.items[0];
    expect(item).toMatchObject({ name: 'Review Loop v2', kind: 'improvement', target: 'alpha-skill' });
  });
});
