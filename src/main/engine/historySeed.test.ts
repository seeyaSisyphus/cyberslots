/**
 * historySeed 单测：serializeHistory 的历史图片转写描述注入（成功/失败/
 * 未转写三种形态），以及无图片时与旧行为一致。
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_SWITCH_RECENT_TURNS, type UnifiedMessage } from '@shared/types';
import { SEED_AUTO_RECENT_TURNS, SEED_IMAGE_DESC_CAP, SEED_MAX_CHARS, SEED_REPLAY_MAX_CHARS, SEED_TIGHT_RATIO, estimateSeedTokens, replaySeedBudget, serializeHistory, serializeHistoryWithStats } from './historySeed';
import type { HistoryImageOutcome } from './visionBridge';

function userMsg(attachments?: string[], text = '看看这张图', id = 'u1'): UnifiedMessage {
  return { kind: 'user', id, turnId: -1, text, attachments, createdAt: Date.now() };
}

function okOutcome(text: string): HistoryImageOutcome {
  return { ok: true, text };
}

function failOutcome(error: string): HistoryImageOutcome {
  return { ok: false, error };
}

describe('replaySeedBudget（引擎丢上下文 → 重播的种子预算）', () => {
  it('取已知窗口的一半：另一半留给系统提示/工具定义/本轮消息/输出', () => {
    expect(replaySeedBudget(200_000)).toBe(100_000);
    expect(replaySeedBudget(1_000_000)).toBe(500_000);
    expect(replaySeedBudget(2_000_000)).toBe(SEED_REPLAY_MAX_CHARS); // 半窗超硬上限 → 夹住
  });

  it('窗口未知 / 过小 → 回落缺省预算（宁可少带，不可发不出去）', () => {
    expect(replaySeedBudget(undefined)).toBe(SEED_MAX_CHARS);
    expect(replaySeedBudget(0)).toBe(SEED_MAX_CHARS);
    expect(replaySeedBudget(1_000)).toBe(SEED_MAX_CHARS); // 半窗 500 < 缺省 40k → 抬到缺省
  });

  it('硬上限保证种子可投递：实测大会话全量种子可达 7,000 万字符', () => {
    expect(replaySeedBudget(10_000_000)).toBeLessThanOrEqual(SEED_REPLAY_MAX_CHARS);
    expect(SEED_REPLAY_MAX_CHARS).toBeLessThan(2_000_000);
  });
});

describe('serializeHistoryWithStats 档位（全量 / recentN）', () => {
  const u = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
  const a = (n: number, text = `回答 ${n}`): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text, streaming: false, createdAt: n });
  const tool = (n: number, text: string): UnifiedMessage => ({
    kind: 'tool_call',
    id: `t${n}`,
    turnId: n,
    toolCallId: `tc${n}`,
    title: '跑命令',
    toolKind: 'bash',
    status: 'completed',
    content: { text },
    createdAt: n,
  });
  /** n 轮：每轮 1 问 1 答（第 2 轮正文超长，第 3 轮带超长工具输出）。 */
  const history = (n: number): UnifiedMessage[] => {
    const out: UnifiedMessage[] = [];
    for (let i = 1; i <= n; i++) {
      out.push(u(i));
      out.push(a(i, i === 2 ? '长'.repeat(9_000) : `回答 ${i}`));
      if (i === 3) out.push(tool(i, '出'.repeat(2_000)));
    }
    return out;
  };

  it('全量档：不丢轮次、正文/工具输出均不截断', () => {
    const msgs = history(8); // ≈7.3 万字，远超 SEED_MAX_CHARS
    const stats = serializeHistoryWithStats(msgs, undefined, { budget: 'full' });
    expect(stats.turns).toBe(8);
    expect(stats.droppedTurns).toBe(0);
    // 最早轮次照样在场（不省略），且无任何「省略/截断」字样。
    expect(stats.text).toContain('【用户】提问 1');
    expect(stats.text).toContain('【助手】回答 1');
    expect(stats.text).not.toContain('已省略');
    expect(stats.text).not.toContain('（截断');
    // 单条全保真：超长正文与超长工具输出原样入种子。
    expect(stats.text).toContain('长'.repeat(9_000));
    expect(stats.text).toContain('出'.repeat(2_000));
  });

  it('对照：同一历史在缺省档（40k 预算）下压缩单条正文与工具输出（有损）', () => {
    const msgs = history(8);
    const stats = serializeHistoryWithStats(msgs);
    expect(stats.turns).toBe(8);
    expect(stats.text).toContain('（截断');
    expect(stats.text).not.toContain('长'.repeat(9_000));
    expect(stats.text).not.toContain('出'.repeat(2_000)); // 压缩轮次不带工具输出
  });

  it('对照：缺省档超预算 → 从最早轮次起整轮省略（今天的口径）', () => {
    const msgs: UnifiedMessage[] = [];
    for (let i = 1; i <= 120; i++) {
      msgs.push(u(i));
      msgs.push(a(i, '答'.repeat(500)));
    }
    const stats = serializeHistoryWithStats(msgs);
    expect(stats.turns).toBe(120);
    expect(stats.droppedTurns).toBeGreaterThan(0);
    expect(stats.text).toContain('已省略');
  });

  it('recentN 档：只带最近 N 轮，更早轮次整轮省略（留提问摘要行）', () => {
    const msgs = history(5);
    const stats = serializeHistoryWithStats(msgs, undefined, { budget: SEED_MAX_CHARS, recentTurns: 2 });
    expect(stats.turns).toBe(5);
    expect(stats.droppedTurns).toBe(3);
    expect(stats.text).toContain('最早 3 轮已省略');
    expect(stats.text).toContain('【助手】回答 5');
    expect(stats.text).toContain('【助手】回答 4');
    expect(stats.text).not.toContain('【助手】回答 3'); // 被省略轮次的正文不在场
    // 提问摘要行保留线索（知道聊过什么，但正文已丢）——「有损档」的如实口径。
    expect(stats.text).toContain('提问 1');
  });

  it('recentN 档：N ≥ 总轮数时等价全保真（不省略）', () => {
    const stats = serializeHistoryWithStats(history(3), undefined, { budget: SEED_MAX_CHARS, recentTurns: 10 });
    expect(stats.droppedTurns).toBe(0);
    expect(stats.text).not.toContain('已省略');
  });

  it('recentTurns 非法值（0/NaN）→ 夹到 1 / 回落缺省，不会整篇丢光', () => {
    expect(serializeHistoryWithStats(history(4), undefined, { recentTurns: 0 }).droppedTurns).toBe(3);
    expect(serializeHistoryWithStats(history(4), undefined, { recentTurns: Number.NaN }).droppedTurns).toBe(0);
  });

  it('缺省档与既有 serializeHistory 完全同源（存量行为不变）', () => {
    const msgs = history(7);
    expect(serializeHistoryWithStats(msgs).text).toBe(serializeHistory(msgs));
    // 缺省档：7 轮历史不预先省略（更早轮次压缩保留，仅超预算才整轮省略）。
    expect(serializeHistoryWithStats(msgs).droppedTurns).toBe(0);
    // 显式 recentN 档是新语义：N=6 且历史 7 轮 → 明确省略最早 1 轮。
    expect(serializeHistoryWithStats(msgs, undefined, { budget: SEED_MAX_CHARS, recentTurns: 6 }).droppedTurns).toBe(1);
  });

  it('空历史：turns 0 / droppedTurns 0，仍输出标准骨架', () => {
    const stats = serializeHistoryWithStats([]);
    expect(stats.turns).toBe(0);
    expect(stats.droppedTurns).toBe(0);
    expect(stats.text).toContain('<history>');
  });

  it('estimateSeedTokens 是粗略估计（1 token/字符：英文偏高、极端中文可能偏低）', () => {
    expect(estimateSeedTokens(12_345)).toBe(12_345);
    expect(estimateSeedTokens(0)).toBe(0);
    expect(estimateSeedTokens(10_000)).toBeGreaterThanOrEqual(10_000 * 0.5);
  });

  it('recentN 档：保底轮次仍超预算 → truncated 如实置位（droppedTurns 不反映它）', () => {
    // 8 轮 × 每轮单条正文截断上限（6k）= 48k > 40k 预算；recentTurns = 8 ⇒
    // recentStart = 0，while 循环无处可丢，只能走尾部硬截断。
    const msgs: UnifiedMessage[] = [];
    for (let i = 1; i <= 8; i++) msgs.push(u(i), a(i, '长'.repeat(6_000)));
    const stats = serializeHistoryWithStats(msgs, undefined, { budget: SEED_MAX_CHARS, recentTurns: 8 });
    expect(stats.truncated).toBe(true);
    expect(stats.droppedTurns).toBe(0); // 没有可省略的整轮 → 只靠 truncated 才披露得到
    expect(stats.text).toContain('更早内容已截断'); // 引擎可见的截断标记
    // 预算是**正文**口径：信封（说明行 + 已改动文件清单）不计入，故 total 略超 40k。

    // 对照：预算充裕 / 轮数在预算内时不置位。
    expect(serializeHistoryWithStats(msgs, undefined, { budget: 'full' }).truncated).toBe(false);
    expect(serializeHistoryWithStats([u(1), a(1)], undefined, {}).truncated).toBe(false);
  });

  it('阈值与缺省轮数的单一真源（re-export @shared/types）', () => {
    expect(SEED_TIGHT_RATIO).toBe(0.6);
    expect(SEED_AUTO_RECENT_TURNS).toBe(DEFAULT_ENGINE_SWITCH_RECENT_TURNS);
    expect(SEED_AUTO_RECENT_TURNS).toBe(6);
  });
});

describe('serializeHistory 图片转写注入', () => {
  it('命中转写成功的图片 → 描述块注入 user 行（含文件名与转写标记）', () => {
    const png = 'C:\\shots\\demo.png';
    const seed = serializeHistory(
      [userMsg([png])],
      new Map([[png, okOutcome('截图显示：报错弹窗 \'Unhandled Rejection\'')]]),
    );
    expect(seed).toContain('【图片 1（demo.png，已由视觉模型转写）】');
    expect(seed).toContain("报错弹窗 'Unhandled Rejection'");
    // 图片描述出现后不再重复渲染路径文本
    expect(seed).not.toContain(`附件: ${png}`);
  });

  it('多图：按附件顺序编号渲染', () => {
    const a = 'C:\\shots\\a.png';
    const b = 'C:\\shots\\b.png';
    const seed = serializeHistory(
      [userMsg([a, b])],
      new Map([
        [a, okOutcome('图A内容')],
        [b, okOutcome('图B内容')],
      ]),
    );
    expect(seed).toContain('【图片 1（a.png，已由视觉模型转写）】');
    expect(seed).toContain('图A内容');
    expect(seed).toContain('【图片 2（b.png，已由视觉模型转写）】');
    expect(seed).toContain('图B内容');
  });

  it('转写失败 → 失败注记 + 原因，不丢图片信息', () => {
    const png = 'C:\\shots\\bad.png';
    const seed = serializeHistory(
      [userMsg([png])],
      new Map([[png, failOutcome('API 超时')]]),
    );
    expect(seed).toContain('【图片 1（bad.png，转写失败）】');
    expect(seed).toContain('API 超时');
  });

  it('混合：成功与失败同轮并存，编号连续', () => {
    const a = 'C:\\shots\\a.png';
    const b = 'C:\\shots\\b.png';
    const seed = serializeHistory(
      [userMsg([a, b])],
      new Map([
        [a, okOutcome('好的描述')],
        [b, failOutcome('401')],
      ]),
    );
    expect(seed).toContain('【图片 1（a.png，已由视觉模型转写）】');
    expect(seed).toContain('【图片 2（b.png，转写失败）】401');
  });

  it('未提供转写结果（未命中/开关关）→ 维持旧行为：只渲染路径文本', () => {
    const png = 'C:\\shots\\raw.png';
    const seed = serializeHistory([userMsg([png])]);
    expect(seed).toContain(`附件: ${png}`);
    expect(seed).not.toContain('已由视觉模型转写');
  });

  it('部分图片有转写、部分没有 → 描述块与路径文本并存互不干扰', () => {
    const png = 'C:\\shots\\a.png';
    const txt = 'C:\\notes\\readme.txt';
    const seed = serializeHistory(
      [userMsg([png, txt])],
      new Map([[png, okOutcome('图A')]]),
    );
    expect(seed).toContain('【图片 1（a.png，已由视觉模型转写）】');
    expect(seed).toContain(`附件: ${txt}`);
  });

  it('超长转写描述按 SEED_IMAGE_DESC_CAP 截断（防单张长描述撑爆种子预算）', () => {
    const png = 'C:\\shots\\big.png';
    const longDesc = '図'.repeat(SEED_IMAGE_DESC_CAP + 500); // 罕见汉字，种子样板里不会出现
    const seed = serializeHistory([userMsg([png])], new Map([[png, okOutcome(longDesc)]]));
    expect(seed).toContain('（截断 500 字）');
    // 截断后的描述正文恰好 SEED_IMAGE_DESC_CAP 个字符
    const bodyChars = (seed.match(/図/g) ?? []).length;
    expect(bodyChars).toBe(SEED_IMAGE_DESC_CAP);
  });

  it('图片转写不改变非 user 消息渲染（助手正文/工具轨迹照旧）', () => {
    const png = 'C:\\shots\\a.png';
    const messages: UnifiedMessage[] = [
      userMsg([png]),
      { kind: 'text', id: 't1', turnId: 1, text: '我来看一下', streaming: false, createdAt: Date.now() },
      {
        kind: 'tool_call',
        id: 'tc1',
        turnId: 1,
        toolCallId: 'x',
        title: '读取 demo.png',
        toolKind: 'read',
        status: 'completed',
        createdAt: Date.now(),
      },
    ];
    const seed = serializeHistory(messages, new Map([[png, okOutcome('图A')]]));
    expect(seed).toContain('【助手】我来看一下');
    expect(seed).toContain('· [read] 读取 demo.png');
    expect(seed).toContain('已由视觉模型转写');
  });

  it('无历史（空数组）→ 仍输出标准种子骨架', () => {
    const seed = serializeHistory([]);
    expect(seed).toContain('<history>');
    expect(seed).toContain('请基于以上上下文回答用户接下来的消息。');
  });
});
