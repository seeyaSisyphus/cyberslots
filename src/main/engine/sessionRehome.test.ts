import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import { serializeHistory } from './historySeed';
import {
  applyRehomeToMergeNote,
  buildStandaloneRehomeNote,
  buildUnexpectedSeedDowngradeNote,
  formatNativeStatsSummary,
  hasConversationalHistory,
  shouldWarnMergeReturnTrimsContext,
  stripPriorHistorySeed,
} from './sessionRehome';

const userMsg = (n: number): UnifiedMessage => ({
  kind: 'user',
  id: `u${n}`,
  turnId: n,
  text: `提问 ${n}`,
  createdAt: n * 10,
});
const textMsg = (n: number, text = `回答 ${n}`): UnifiedMessage => ({
  kind: 'text',
  id: `a${n}`,
  turnId: n,
  text,
  streaming: false,
  createdAt: n * 10 + 1,
});
const toolMsg = (n: number, text: string): UnifiedMessage => ({
  kind: 'tool_call',
  id: `t${n}`,
  turnId: n,
  toolCallId: `tc${n}`,
  title: `命令 ${n}`,
  toolKind: 'bash',
  status: 'completed',
  content: { text },
  createdAt: n * 10 + 2,
});

describe('sessionRehome 纯函数契约', () => {
  it('hasConversationalHistory：仅 system/turn_end 判空，含 user/text/tool_call 判真', () => {
    expect(hasConversationalHistory([])).toBe(false);
    expect(
      hasConversationalHistory([
        { kind: 'system', id: 's1', turnId: -1, text: '公告', createdAt: 1 },
        { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end_turn', createdAt: 2 },
      ]),
    ).toBe(false);
    expect(hasConversationalHistory([userMsg(1)])).toBe(true);
  });

  it('stripPriorHistorySeed：剥除旧历史重播种子前缀，保留尾部工作区注记；纯注记原样保留', () => {
    const seed = serializeHistory([userMsg(1), textMsg(1)]);
    expect(stripPriorHistorySeed(`${seed}\n\n本会话已回到源目录：/repo`)).toBe('本会话已回到源目录：/repo');
    expect(stripPriorHistorySeed(seed)).toBeUndefined();
    expect(stripPriorHistorySeed('本会话已迁移到隔离 worktree')).toBe('本会话已迁移到隔离 worktree');
    expect(stripPriorHistorySeed(undefined)).toBeUndefined();
  });

  it('formatNativeStatsSummary：按 capability.images 分流图片子句', () => {
    expect(formatNativeStatsSummary(true, { toolCalls: 53, images: 2, imagesSkipped: 1 }).zh).toBe(
      '53 次工具调用、2 张图片、1 张未内联',
    );
    expect(formatNativeStatsSummary(false, { toolCalls: 4, images: 0, imagesSkipped: 2 }).zh).toBe(
      '4 次工具调用、2 张图片未内联（退化为路径）',
    );
    expect(formatNativeStatsSummary(true, { toolCalls: 2, images: 1, imagesSkipped: 1 }).en).toBe(
      '2 tool calls, 1 images, 1 not inlined',
    );
    expect(formatNativeStatsSummary(false, { toolCalls: 4, images: 0, imagesSkipped: 2 }).en).toBe(
      '4 tool calls, 2 images not inlined (fell back to paths)',
    );
  });

  it('applyRehomeToMergeNote 三档：原生不改主行只补 detail；无损文本标完整同步；裁剪标早期精简且保留多行尾注', () => {
    const base = '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。\nℹ 源目录 1 个未提交改动已临时收起，合流后已自动恢复。';

    const tierA = applyRehomeToMergeNote(base, 'omp', {
      kind: 'native',
      turns: 2,
      capImages: true,
      stats: { toolCalls: 53, images: 0, imagesSkipped: 0 },
    });
    expect(tierA.text).toBe(base);
    expect(tierA.detail).toContain('Oh My Pi');
    expect(tierA.detail).toContain('完整迁移 2 轮（53 次工具调用、0 张图片）');

    const tierB = applyRehomeToMergeNote(base, 'pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 2,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 53,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
      },
    });
    expect(tierB.text).toBe(
      '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理 · 上下文已完整同步。\nℹ 源目录 1 个未提交改动已临时收起，合流后已自动恢复。',
    );
    expect(tierB.text).not.toContain('⚠');
    expect(tierB.detail).not.toContain('失忆');
    expect(tierB.detail).toContain('全部 2/2 轮');

    const tierC = applyRehomeToMergeNote(base, 'pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 10,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 12,
        droppedToolOutputs: 40,
        keptSubagentOutputs: 1,
      },
    });
    expect(tierC.text).toContain('· 早期工具输出已精简。');
    expect(tierC.detail).toContain('较早 40 条工具输出仅保留标题行');
    expect(tierC.detail).toContain('磁盘上的文件是当前真实状态');
  });

  it('buildStandaloneRehomeNote：原生/待注入静默；文本种子输出中性 ℹ 单行 + detail，绝不含「未能恢复」', () => {
    expect(
      buildStandaloneRehomeNote('omp', {
        kind: 'native',
        turns: 2,
        capImages: true,
        stats: { toolCalls: 1, images: 0, imagesSkipped: 0 },
      }),
    ).toBeUndefined();
    expect(buildStandaloneRehomeNote('opencode', { kind: 'pending-inject' })).toBeUndefined();

    const note = buildStandaloneRehomeNote('pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 3,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 5,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
      },
    });
    expect(note?.text).toMatch(/^ℹ 工作目录已切换/);
    expect(note?.text).not.toContain('未能恢复');
    expect(note?.detail).toContain('3/3 轮');
  });

  it('buildUnexpectedSeedDowngradeNote：保留单行 ⚠ 前缀（legacyNotes 守护）并将预算真账放入 detail', () => {
    expect(buildUnexpectedSeedDowngradeNote('omp', undefined, 40_000)).toBeUndefined();
    const note = buildUnexpectedSeedDowngradeNote(
      'omp',
      {
        text: 'x',
        turns: 2,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 53,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
      },
      524_288,
    )!;
    expect(note.text).toBe('⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（2/2 轮历史已重播）');
    expect(note.text).not.toContain('524288');
    expect(note.detail).toContain('最近 53 条工具输出原文');
    expect(note.detail).toContain('524288');
  });

  it('shouldWarnMergeReturnTrimsContext：仅无 NativeCodec 的 cwd 绑死引擎且超重播预算时告警', () => {
    const bigMsgs = [userMsg(1), textMsg(1), toolMsg(1, 'A'.repeat(25_000)), userMsg(2), textMsg(2), toolMsg(2, 'B'.repeat(25_000))];
    // 有原生 codec（如 omp）→ false
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'omp', engineSessionId: 'sid' },
        nativeCapable: true,
        messages: bigMsgs,
        budget: 40_000,
      }),
    ).toBe(false);
    // 非 cwd 绑死引擎（如 claude）→ false
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'claude', engineSessionId: 'sid' },
        nativeCapable: false,
        messages: bigMsgs,
        budget: 40_000,
      }),
    ).toBe(false);
    // 无 codec（如 pi）但装得下预算 → false
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'pi', engineSessionId: 'sid' },
        nativeCapable: false,
        messages: [userMsg(1), textMsg(1), toolMsg(1, 'ok')],
        budget: 40_000,
      }),
    ).toBe(false);
    // 无 codec（如 pi）且工具输出超出预算 → true
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'pi', engineSessionId: 'sid' },
        nativeCapable: false,
        messages: bigMsgs,
        budget: 40_000,
      }),
    ).toBe(true);
  });

  it('truncated-only 种子不得误报成工具输出裁剪，unverifiedNative 必须保留重复上下文警示', () => {
    const truncated = {
      text: 'x',
      turns: 2,
      droppedTurns: 0,
      truncated: true,
      keptToolOutputs: 4,
      droppedToolOutputs: 0,
      keptSubagentOutputs: 0,
    };
    const merged = applyRehomeToMergeNote('✅ 已合并。', 'pi', { kind: 'text-seed', stats: truncated });
    expect(merged.text).toContain('· 上下文尾部已截断。');
    const standalone = buildStandaloneRehomeNote('pi', { kind: 'text-seed', stats: truncated })!;
    expect(standalone.text).toContain('上下文尾部已截断');
    const unexpected = buildUnexpectedSeedDowngradeNote('pi', truncated, 40_000)!;
    expect(unexpected.text).toContain('上下文尾部已截断');

    const unverified = applyRehomeToMergeNote('✅ 已合并。', 'opencode', {
      kind: 'text-seed',
      stats: { ...truncated, truncated: false },
      unverifiedNative: true,
    });
    expect(unverified.detail).toContain('原生导入未能核实');
    expect(unverified.detail).toContain('可能已收到部分历史');
  });

  it('shouldWarnMergeReturnTrimsContext：无引擎会话或无对话历史直接短路', () => {
    expect(shouldWarnMergeReturnTrimsContext({
      meta: { engine: 'pi', engineSessionId: undefined },
      nativeCapable: false,
      messages: [userMsg(1)],
      budget: 40_000,
    })).toBe(false);
    expect(shouldWarnMergeReturnTrimsContext({
      meta: { engine: 'pi', engineSessionId: 'sid' },
      nativeCapable: false,
      messages: [{ kind: 'system', id: 's', turnId: -1, text: '公告', createdAt: 1 }],
      budget: 40_000,
    })).toBe(false);
  });
});
