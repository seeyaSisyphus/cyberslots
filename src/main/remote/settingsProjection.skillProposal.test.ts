/**
 * 技能提案（Claude ProposeSkills）远程投影契约：
 *   · 元数据（name/kind/target/description/evidence）**恒内联** —— 手机端列表行不依赖正文；
 *   · `skillMd` 是完整 SKILL.md：终端态且超阈值才按需下发（只带 skillMdDeferred 标记），
 *     内容永不截断（契约 225）；
 *   · 在途状态一律内联（流式卡片靠随帧正文直播）；
 *   · `session.messageBody` 恒回全文（含被 defer 的 skillMd）。
 */
import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { normalizeSkillProposals } from '@shared/skillProposal';
import { REMOTE_BODY_INLINE_MAX, toRemoteMessageBody, toRemoteMessages } from './settingsProjection';

function md(body: string): string {
  return `---\nname: demo\ndescription: "demo skill"\n---\n\n${body}\n`;
}

function toolMessage(overrides: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage {
  const base: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
    kind: 'tool_call',
    id: 'msg-1',
    turnId: 1,
    toolCallId: 'call-1',
    title: 'propose_skills',
    toolKind: 'skill_proposal',
    status: 'completed',
    createdAt: 1,
    content: {
      text: 'Shown 1 skill proposal(s)',
      skillProposals: normalizeSkillProposals({
        proposals: [
          {
            name: 'review-loop',
            kind: 'new',
            description: 'Iterate until clean',
            evidence: ['/notes/a.md', '/notes/b.md'],
            skillMd: md('BODY'),
          },
        ],
      }),
    },
  };
  return { ...base, ...overrides } as UnifiedMessage;
}

describe('settingsProjection — 技能提案', () => {
  it('小正文：元数据与 skillMd 全部内联', () => {
    const [msg] = toRemoteMessages([toolMessage()]);
    expect(msg?.kind).toBe('tool_call');
    if (msg?.kind !== 'tool_call') return;
    const items = msg.skillProposals?.items ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      name: 'review-loop',
      kind: 'new',
      description: 'Iterate until clean',
      evidence: ['/notes/a.md', '/notes/b.md'],
    });
    expect(items[0]!.skillMd).toContain('BODY');
    expect(items[0]!.skillMdDeferred).toBeUndefined();
  });

  it('终端态超阈值：元数据仍内联，只有 skillMd 按需下发（标记 ≠ 截断）', () => {
    const big = md('x'.repeat(REMOTE_BODY_INLINE_MAX + 100));
    const [msg] = toRemoteMessages([
      toolMessage({
        content: {
          text: 'Shown 1 skill proposal(s)',
          skillProposals: normalizeSkillProposals({
            proposals: [{ name: 'review-loop', kind: 'new', description: 'Iterate until clean', skillMd: big }],
          }),
        },
      }),
    ]);
    if (msg?.kind !== 'tool_call') throw new Error('expected tool_call');
    const item = msg.skillProposals?.items[0];
    expect(item?.name).toBe('review-loop');
    expect(item?.description).toBe('Iterate until clean');
    expect(item?.skillMd).toBeUndefined();
    expect(item?.skillMdDeferred).toBe(true);
    // 全文仍在主进程数据层：messageBody 取回是完整的（不是 4096 字的截断片段）。
    const body = toRemoteMessageBody(
      toolMessage({
        content: {
          text: '',
          skillProposals: normalizeSkillProposals({
            proposals: [{ name: 'review-loop', kind: 'new', description: 'Iterate until clean', skillMd: big }],
          }),
        },
      }),
    );
    expect(body.skillProposals?.items[0]?.skillMd).toBe(big);
  });

  it('在途状态不 defer（随帧直播），messageBody 恒回全文', () => {
    const big = md('y'.repeat(REMOTE_BODY_INLINE_MAX + 100));
    const msg = toolMessage({
      status: 'in_progress',
      content: {
        text: '',
        skillProposals: normalizeSkillProposals({
          proposals: [{ name: 'review-loop', kind: 'new', description: 'Iterate until clean', skillMd: big }],
        }),
      },
    });
    const [remote] = toRemoteMessages([msg]);
    if (remote?.kind !== 'tool_call') throw new Error('expected tool_call');
    expect(remote.skillProposals?.items[0]?.skillMd).toBe(big);
    expect(remote.skillProposals?.items[0]?.skillMdDeferred).toBeUndefined();
    expect(toRemoteMessageBody(msg).skillProposals?.items[0]?.skillMd).toBe(big);
  });

  it('improvement 的 target 与证据计数随投影下发', () => {
    const [msg] = toRemoteMessages([
      toolMessage({
        content: {
          text: '',
          skillProposals: normalizeSkillProposals({
            proposals: [
              { name: 'review-loop', kind: 'improvement', target: 'review-loop', description: 'Better', evidence: ['/notes/a.md'], skillMd: md('BODY') },
            ],
          }),
        },
      }),
    ]);
    if (msg?.kind !== 'tool_call') throw new Error('expected tool_call');
    expect(msg.skillProposals?.items[0]).toMatchObject({
      kind: 'improvement',
      target: 'review-loop',
      evidence: ['/notes/a.md'],
    });
  });

  it('非 tool_call 的 messageBody 不含提案；无提案的 tool_call 不建键', () => {
    expect(toRemoteMessageBody({ kind: 'text', id: 't', turnId: 1, text: 'hi', streaming: false, createdAt: 1 })).toEqual({});
    const [msg] = toRemoteMessages([toolMessage({ content: { text: 'plain' } })]);
    if (msg?.kind !== 'tool_call') throw new Error('expected tool_call');
    expect(msg.skillProposals).toBeUndefined();
  });
});
