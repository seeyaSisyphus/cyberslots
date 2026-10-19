/**
 * @vitest-environment jsdom
 *
 * 桌面端技能提案卡（ProposeSkills 审核 UI）契约：
 *  ① MessageItem 按 toolKind='skill_proposal' 在 fallback ToolLine 之前分派；
 *  ② 结构化提案渲染 name/kind/description/证据计数，无结构化数据不伪造内容；
 *  ③ 只有 tool_result 成功终态（completed）才允许保存；在途/失败/取消一律禁用；
 *  ④ 保存只向主进程传定位（sessionId/messageId/index/targets），不传 name/skillMd；
 *  ⑤ improvement 覆盖既有技能必须两击确认（第一次只进入待确认态）；
 *  ⑥ 详情 Preview/Source 双视图，Source 保留完整 SKILL.md（不截断）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeSkillProposals } from '../../../shared/skillProposal';
import type { ToolCallStatus, UnifiedMessage } from '../../../shared/types';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';

const RAW_SKILL_MD = [
  '---',
  'name: review-loop',
  'description: wire description that will be replaced',
  'allowed-tools: Read',
  '---',
  '',
  '# Review loop',
  '',
  'Run every check before shipping.',
].join('\n');

function skillMsg(
  status: ToolCallStatus,
  options: { preview?: boolean; improvement?: boolean; raw?: unknown } = {},
): UnifiedMessage {
  const proposals = options.preview
    ? undefined
    : normalizeSkillProposals({
        proposals: [
          {
            name: options.improvement ? 'review-loop' : 'review-loop',
            kind: options.improvement ? 'improvement' : 'new',
            ...(options.improvement ? { target: 'review-loop' } : {}),
            description: 'Iterate until clean',
            evidence: ['/notes/a.md', '/notes/b.md'],
            skillMd: RAW_SKILL_MD,
          },
        ],
      });
  return {
    kind: 'tool_call',
    id: 'msg-skill-1',
    turnId: 1,
    toolCallId: 'call-skill-1',
    title: 'propose_skills',
    toolName: 'propose_skills',
    toolKind: 'skill_proposal',
    status,
    createdAt: 1,
    content: {
      text: options.preview ? 'Shown 1 skill proposal(s)' : '',
      ...(proposals ? { skillProposals: proposals } : {}),
    },
  } as UnifiedMessage;
}

let host: HTMLDivElement;
let root: Root;
let saveFn: ReturnType<typeof vi.fn>;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-test" />);
  });
  return host;
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(el.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(text)) as
    | HTMLButtonElement
    | undefined;
}

async function click(el: HTMLElement | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  saveFn = vi.fn(async () => ({ ok: true, entry: {}, targets: [{ target: 'claude', status: 'projected' }], alreadySaved: false }));
  (window as unknown as { cyberslots?: unknown }).cyberslots = {
    skillProposalSave: saveFn,
  };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as unknown as { cyberslots?: unknown }).cyberslots;
});

describe('MessageItem — 技能提案卡分派', () => {
  it('按 toolKind 分派到技能提案卡，不落到 fallback 工具行', async () => {
    const el = await render(skillMsg('completed'));
    expect(el.textContent).toContain('技能提案');
    expect(el.textContent).toContain('review-loop');
    expect(el.textContent).toContain('Iterate until clean');
    expect(el.textContent).toContain('2 条证据');
    // 原始工具名不应作为 fallback 工具行标题重复出现。
    expect(el.textContent).not.toContain('propose_skills');
  });

  it('无结构化提案（历史消息 / 上游未解析）不伪造内容，只给说明', async () => {
    const el = await render(skillMsg('completed', { preview: true }));
    expect(el.textContent).toContain('技能提案');
    expect(el.textContent).toContain('没有可展示的技能提案');
    expect(el.textContent).not.toContain('review-loop');
  });
});

describe('保存准入与请求形态', () => {
  it('completed 且结构化提案在场：保存按钮可用，请求只带定位（不含 name/skillMd）', async () => {
    const el = await render(skillMsg('completed'));
    const save = buttonByText(el, '保存');
    expect(save?.disabled).toBe(false);

    await click(save);
    expect(saveFn).toHaveBeenCalledTimes(1);
    expect(saveFn).toHaveBeenCalledWith({
      sessionId: 's-test',
      messageId: 'msg-skill-1',
      index: 0,
      targets: ['claude'],
    });
    // 成功后按钮进入“已保存”，不再可重复点击。
    expect(el.textContent).toContain('已保存');
  });

  it.each(['pending', 'in_progress', 'failed', 'canceled'] as ToolCallStatus[])(
    '%s 状态禁用保存（内容尚不可信 / 尚未成功完成）',
    async (status) => {
      const el = await render(skillMsg(status));
      const save = buttonByText(el, '保存');
      expect(save?.disabled).toBe(true);
      await click(save);
      expect(saveFn).not.toHaveBeenCalled();
    },
  );

  it('主进程返回结构化失败（同名冲突）时如实展示，不显示成功', async () => {
    saveFn.mockResolvedValueOnce({ ok: false, code: 'conflict-name', error: '同名' });
    const el = await render(skillMsg('completed'));
    await click(buttonByText(el, '保存'));
    expect(el.textContent).toContain('同名技能已存在');
    expect(el.textContent).not.toContain('已保存');
  });

  it('improvement 两击确认：第一次只进入待确认态，第二次才调用保存', async () => {
    const el = await render(skillMsg('completed', { improvement: true }));
    expect(el.textContent).toContain('改进');
    const first = buttonByText(el, '覆盖 review-loop');
    expect(first).toBeTruthy();

    await click(first);
    expect(saveFn).not.toHaveBeenCalled();
    expect(el.textContent).toContain('确认覆盖 review-loop');

    await click(buttonByText(el, '确认覆盖 review-loop'));
    expect(saveFn).toHaveBeenCalledTimes(1);
    expect(saveFn).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'msg-skill-1', index: 0 }));
  });
});

describe('详情 Preview / Source', () => {
  it('预览打开详情，Source 显示完整 canonical SKILL.md（正文不截断）', async () => {
    const el = await render(skillMsg('completed'));
    await click(buttonByText(el, '预览'));

    // Preview 默认：Markdown 渲染正文。
    expect(el.textContent).toContain('Review loop');
    expect(el.textContent).toContain('Run every check before shipping.');

    await click(buttonByText(el, '源码'));
    const pre = el.querySelector('pre');
    expect(pre).toBeTruthy();
    const source = pre?.textContent ?? '';
    expect(source).toContain('name: review-loop');
    expect(source).toContain('description: "Iterate until clean"');
    expect(source).toContain('Run every check before shipping.');
    // canonical 只保留 name/description；其它 frontmatter 键不保留。
    expect(source).not.toContain('allowed-tools');
  });
});
