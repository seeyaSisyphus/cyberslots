/**
 * @vitest-environment jsdom
 *
 * 桌面端技能提案卡（ProposeSkills 审核 UI）契约：
 *  ① MessageItem 按 toolKind='skill_proposal' 在 fallback ToolLine 之前分派；
 *  ② 结构化提案渲染 name/kind/description/证据计数，无结构化数据不伪造内容；
 *  ③ 只有 tool_result 成功终态（completed）才允许保存；在途/失败/取消一律禁用；
 *  ④ 保存只向主进程传定位（sessionId/messageId/index/targets），不传 name/skillMd；
 *  ⑤ improvement 覆盖既有技能必须两击确认（第一次只进入待确认态）；
 *  ⑥ 详情 Preview/Source 双视图，Source 保留完整 SKILL.md（不截断）；
 *  ⑦ 详情页脚：投影目标 chips 独占一行，关闭/保存固定收在右下角动作行。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeSkillProposals } from '../../../shared/skillProposal';
import type { ToolCallStatus, UnifiedMessage } from '../../../shared/types';

// 本文件只验证技能提案卡；SubagentTranscript 是并行会话正在编辑的无关组件，
// 用空替身隔离其语法/渲染，避免技能卡测试被外部文件阻断。
vi.mock('./SubagentTranscript', () => ({
  SubagentSection: () => null,
  SubagentStats: () => null,
  SubagentTranscript: () => null,
}));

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
let statusFn: ReturnType<typeof vi.fn>;

const READY_HASH = 'a'.repeat(64);

function statusResult(
  state: 'ready' | 'saved' | 'drifted' | 'conflict' | 'unsupported' | 'unknown',
  extra: Record<string, unknown> = {},
): { ok: true; items: unknown[] } {
  const target = { kind: 'managed', name: 'review-loop' };
  if (state === 'saved') {
    return { ok: true, items: [{ index: 0, state, target, currentHash: READY_HASH, savedAt: 1, ...extra }] };
  }
  if (state === 'drifted') {
    return {
      ok: true,
      items: [{ index: 0, state, target, currentHash: READY_HASH, savedAt: 1, reason: 'content-changed', ...extra }],
    };
  }
  if (state === 'conflict') {
    return { ok: true, items: [{ index: 0, state, code: 'conflict-name', message: '同名技能已存在', ...extra }] };
  }
  if (state === 'unsupported') {
    return { ok: true, items: [{ index: 0, state, reason: 'manager-off', message: '技能管理器已关闭', ...extra }] };
  }
  if (state === 'unknown') {
    return { ok: true, items: [{ index: 0, state, message: '无法确认保存状态', ...extra }] };
  }
  return { ok: true, items: [{ index: 0, state, target, currentHash: READY_HASH, ...extra }] };
}

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-test" />);
  });
  // 状态查询在 effect 中异步发起；再 flush 一次微任务让 ready/saved 落地。
  await act(async () => {
    await Promise.resolve();
  });
  // 详情 DialogFrame 在 App 根无父 scope → window，portal 到 body；查询用 document.body。
  return document.body;
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  // 卡头折叠按钮的 textContent 也包含状态 chip（如「待保存」「已保存」），
  // 这里排除 aria-expanded 的卡头按钮，只找行内/详情里的动作按钮。
  return Array.from(el.querySelectorAll('button')).find(
    (b) => !b.hasAttribute('aria-expanded') && (b.textContent ?? '').includes(text),
  ) as HTMLButtonElement | undefined;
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
  useChatStore.setState({ settings: { language: 'zh' }, sessions: [] } as never);
  saveFn = vi.fn(async () => ({ ok: true, entry: {}, targets: [{ target: 'claude', status: 'projected' }], alreadySaved: false }));
  statusFn = vi.fn(async () => statusResult('ready'));
  (window as unknown as { cyberslots?: unknown }).cyberslots = {
    skillProposalSave: saveFn,
    skillProposalStatus: statusFn,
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

describe('状态水合与状态机', () => {
  it('查询返回前按钮禁用并显示检查中', async () => {
    statusFn.mockImplementation(() => new Promise(() => {}));
    const el = await render(skillMsg('completed'));
    expect(buttonByText(el, '保存')?.disabled).toBe(true);
    expect(el.textContent).toContain('正在确认保存状态');
  });

  it('挂载即 saved：显示已保存且禁用，点击不发保存请求', async () => {
    statusFn.mockResolvedValue(statusResult('saved'));
    const el = await render(skillMsg('completed', { improvement: true }));
    const saved = buttonByText(el, '已保存');
    expect(saved?.disabled).toBe(true);
    await click(saved);
    expect(saveFn).not.toHaveBeenCalled();
    expect(el.textContent).toContain('已写入');
  });

  it('卸载后重挂载仍 saved（主进程状态查询，不靠组件内集合）', async () => {
    statusFn.mockResolvedValue(statusResult('saved'));
    const first = await render(skillMsg('completed', { improvement: true }));
    expect(buttonByText(first, '已保存')?.disabled).toBe(true);

    await act(async () => root.unmount());
    host.remove();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const second = await render(skillMsg('completed', { improvement: true }));
    expect(buttonByText(second, '已保存')?.disabled).toBe(true);
    expect(statusFn).toHaveBeenCalledTimes(2);
  });

  it('drifted：两击重新覆盖并带 expectedHash', async () => {
    statusFn.mockResolvedValue(statusResult('drifted'));
    const el = await render(skillMsg('completed', { improvement: true }));
    expect(el.textContent).toContain('保存后目标已被修改');
    const first = buttonByText(el, '重新覆盖 review-loop');
    expect(first).toBeTruthy();
    await click(first);
    expect(saveFn).not.toHaveBeenCalled();
    expect(el.textContent).toContain('确认覆盖 review-loop');
    await click(buttonByText(el, '确认覆盖 review-loop'));
    expect(saveFn).toHaveBeenCalledWith(
      expect.objectContaining({ index: 0, expectedHash: READY_HASH }),
    );
    expect(el.textContent).toContain('已保存');
  });

  it('状态查询失败 → 禁用 + 无法确认，绝不默认可覆盖', async () => {
    statusFn.mockRejectedValue(new Error('rpc down'));
    const el = await render(skillMsg('completed', { improvement: true }));
    expect(el.textContent).toContain('无法确认保存状态');
    expect(buttonByText(el, '保存')?.disabled).toBe(true);
  });

  it('旧构建缺状态通道 → 禁用 + 明确说明', async () => {
    (window as unknown as { cyberslots?: unknown }).cyberslots = { skillProposalSave: saveFn };
    const el = await render(skillMsg('completed'));
    expect(el.textContent).toContain('当前版本不支持状态查询');
    expect(buttonByText(el, '保存')?.disabled).toBe(true);
  });

  it('工具完成时自动重查（msg.status 翻转，不重挂载）', async () => {
    const el = await render(skillMsg('in_progress'));
    expect(statusFn).not.toHaveBeenCalled();
    await act(async () => {
      root.render(<MessageItem msg={skillMsg('completed')} sessionId="s-test" />);
      await Promise.resolve();
    });
    expect(statusFn).toHaveBeenCalledTimes(1);
    expect(buttonByText(el, '保存')?.disabled).toBe(false);
  });

  it('failed/canceled 不显示「待保存」', async () => {
    const failed = await render(skillMsg('failed'));
    expect(failed.textContent).toContain('提案工具执行失败');
    expect(failed.textContent).not.toContain('待保存');

    const canceled = await render(skillMsg('canceled'));
    expect(canceled.textContent).toContain('提案已取消');
    expect(canceled.textContent).not.toContain('待保存');
  });

  it('race lane 不查询状态、不显示「待保存」', async () => {
    useChatStore.setState({
      settings: { language: 'zh' },
      sessions: [{ id: 's-test', raceId: 'race-1' }],
    } as never);
    const el = await render(skillMsg('completed'));
    expect(el.textContent).toContain('赛马泳道只读');
    expect(el.textContent).not.toContain('待保存');
    expect(statusFn).not.toHaveBeenCalled();
  });

  it('manager-off 显示「不可保存」而不是「待保存」', async () => {
    statusFn.mockResolvedValue(statusResult('unsupported'));
    const el = await render(skillMsg('completed'));
    expect(el.textContent).toContain('技能管理器已关闭');
    expect(el.textContent).toContain('不可保存');
    expect(el.textContent).not.toContain('待保存');
  });

  it('查询失败显示「状态未知」而不是「待保存」', async () => {
    statusFn.mockRejectedValue(new Error('rpc down'));
    const el = await render(skillMsg('completed'));
    expect(el.textContent).toContain('状态未知');
    expect(el.textContent).not.toContain('待保存');
  });

  it('手动重新检查会再次查询主进程', async () => {
    statusFn.mockResolvedValue(statusResult('ready'));
    const el = await render(skillMsg('completed'));
    expect(statusFn).toHaveBeenCalledTimes(1);
    const recheck = el.querySelector('[aria-label="重新检查"]') as HTMLButtonElement | null;
    expect(recheck).toBeTruthy();
    await click(recheck ?? undefined);
    expect(statusFn).toHaveBeenCalledTimes(2);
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

  it('详情页脚：关闭/保存收在同一动作行并右对齐，目标 chips 不参与该行', async () => {
    const el = await render(skillMsg('completed'));
    await click(buttonByText(el, '预览'));

    const actions = el.querySelector('[data-skill-detail-actions]') as HTMLElement | null;
    expect(actions).toBeTruthy();
    // 动作行必须显式右对齐（flex-wrap 单行会让按钮被 chips 挤到下一行左缘）。
    expect(actions?.className).toContain('justify-end');
    const labels = Array.from(actions?.querySelectorAll('button') ?? []).map((b) => b.textContent ?? '');
    expect(labels.some((label) => label.includes('关闭'))).toBe(true);
    expect(labels.some((label) => label.includes('保存'))).toBe(true);
    // 投影目标 chips 属于上一行，不能和动作按钮同容器。
    expect(actions?.textContent).not.toContain('投影目标');
    expect(actions?.querySelectorAll('[aria-pressed]').length).toBe(0);
  });
});
