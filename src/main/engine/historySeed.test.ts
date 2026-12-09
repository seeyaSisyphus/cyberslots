/**
 * historySeed 单测：种子序列化档位 / 预算 / 拟合快路径，以及图片附件
 * 一律回落路径文本（视觉转写子系统已移除，种子不承担图片描述）。
 */

import { describe, expect, it } from 'vitest';
import { setMainLang } from '../i18n';
import { type UnifiedMessage } from '@shared/types';
import { SEED_MAX_CHARS, SEED_OLD_TEXT_CAP, SEED_REPLAY_MAX_CHARS, SEED_TIGHT_RATIO, dropTailUser, estimateSeedTokens, handoverSeedBudget, replaySeedBudget, serializeHistoryFitted, serializeHistory, serializeHistoryWithStats , seedFittedDiagnostics, seedLadderDiagnostics, textSeedFits } from './historySeed';

function userMsg(attachments?: string[], text = '看看这张图', id = 'u1'): UnifiedMessage {
  return { kind: 'user', id, turnId: -1, text, attachments, createdAt: Date.now() };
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
    const stats = serializeHistoryWithStats(msgs, { budget: 'full' });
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

  it('★ recentTurns 不再整轮丢弃：只决定「哪几轮按全保真渲染」', () => {
    // 2026-09-27 用户口径：`{mode:'recent'}`（只带最近 N 轮）已删除 —— 它会整轮丢弃
    // 更早轮次的**正文**，与「最大可能保留信息」冲突。现在 recentTurns 只是分层档的
    // 全保真窗口参数，删掉它不会让任何一轮的正文消失（省略只由预算驱动）。
    const msgs = history(5);
    const withSmall = serializeHistoryWithStats(msgs, { budget: SEED_MAX_CHARS, recentTurns: 2 });
    expect(withSmall.turns).toBe(5);
    expect(withSmall.droppedTurns).toBe(0); // 预算充裕 ⇒ 一轮不丢（旧语义是丢掉 3 轮）
    expect(withSmall.text).not.toContain('已省略');
    // 全保真窗口内（最近 2 轮 = 第 4、5 轮）的正文原样在场。
    expect(withSmall.text).toContain('【助手】回答 4');
    expect(withSmall.text).toContain('【助手】回答 5');
    // 窗口**外**的老轮次也在场 —— 这就是与旧 recent 档的分界（旧档会把第 1..3 轮整轮丢弃）。
    // 它们的单条正文走压缩档上限（500 字）：第 2 轮那条 9000 字长文被截到 500 并如实标注。
    expect(withSmall.text).toContain('【用户】提问 1');
    expect(withSmall.text).toContain(`${'长'.repeat(SEED_OLD_TEXT_CAP)}…（截断 ${9_000 - SEED_OLD_TEXT_CAP} 字）`);
  });

  it('recentTurns ≥ 总轮数：与缺省档渲染同形（都按全保真，不省略）', () => {
    const stats = serializeHistoryWithStats(history(3), { budget: SEED_MAX_CHARS, recentTurns: 10 });
    expect(stats.droppedTurns).toBe(0);
    expect(stats.text).not.toContain('已省略');
  });

  it('recentTurns 非法值（0/NaN）不产生丢弃（只影响全保真窗口的夹取/回落）', () => {
    // 旧语义下 0 会「夹到 1」并丢掉 3 轮 —— 那条整轮丢弃路径已删除，故这里只断言
    // 「不丢轮、不抛错」。
    expect(serializeHistoryWithStats(history(4), { recentTurns: 0 }).droppedTurns).toBe(0);
    expect(serializeHistoryWithStats(history(4), { recentTurns: Number.NaN }).droppedTurns).toBe(0);
  });

  it('缺省档与既有 serializeHistory 完全同源（存量行为不变）', () => {
    const msgs = history(7);
    expect(serializeHistoryWithStats(msgs).text).toBe(serializeHistory(msgs));
    // 缺省档：7 轮历史不预先省略（更早轮次压缩保留，仅超预算才整轮省略）。
    expect(serializeHistoryWithStats(msgs).droppedTurns).toBe(0);
    // 显式 recentTurns 也**不**触发整轮省略（只在预算不足时才省）——旧实现此处会丢 1 轮。
    expect(serializeHistoryWithStats(msgs, { budget: SEED_MAX_CHARS, recentTurns: 6 }).droppedTurns).toBe(0);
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
    const stats = serializeHistoryWithStats(msgs, { budget: SEED_MAX_CHARS, recentTurns: 8 });
    expect(stats.truncated).toBe(true);
    expect(stats.droppedTurns).toBe(0); // 没有可省略的整轮 → 只靠 truncated 才披露得到
    expect(stats.text).toContain('更早内容已截断'); // 引擎可见的截断标记
    // 预算是**整段文本**的口径：信封（说明行 + 已改动文件清单）与截断前缀都被算进预算，
    // 故这里能钉住硬不变量（旧实现按正文比较，返回的 total 会比预算多出信封那一截）。
    expect(stats.text.length).toBeLessThanOrEqual(SEED_MAX_CHARS);

    // 对照：预算充裕 / 轮数在预算内时不置位。
    expect(serializeHistoryWithStats(msgs, { budget: 'full' }).truncated).toBe(false);
    expect(serializeHistoryWithStats([u(1), a(1)], {}).truncated).toBe(false);
  });

  it('★ 阶梯不再逐轮重渲：算术求省数 + 两侧真渲染验证，省数仍是最小的那个', () => {
    // 40 轮 × 每轮 15 字 body（【用户】xxx + \n + 【助手】yyy），预算远小于总量 ⇒ 必走阶梯。
    // 旧实现每丢一轮重渲整段（assemble 调 ~30 次）；新实现 = 初始 1 次 + 目标 1 次
    //（+ 反向验证 1 次）—— 用工况计数器钉住，肉眼在文本上看不出走了哪条。
    const msgs: UnifiedMessage[] = [];
    for (let i = 1; i <= 40; i++) {
      msgs.push({ kind: 'user', id: `u${i}`, turnId: i, text: `问${i}`, createdAt: i });
      msgs.push({ kind: 'text', id: `a${i}`, turnId: i, text: `答${i}`, streaming: false, createdAt: i });
    }
    const overhead = serializeHistoryWithStats([], { budget: SEED_MAX_CHARS }).text.length;
    // 每省一轮省 11 字（15 字 body − 6 字摘要增量），总量 ~800 字：取 600 让「首个可行省数」
    // 落在区间内部（既非 0 也非上界），这样最小性才有判别力。
    const budget = overhead + 600;
    /** 每省一轮省的字符数（test 侧的边际成本模型）—— 最小性复核的独立口径，见下。 */
    const MARGINAL_CHARS = 11;
    for (const key of ['assembleCalls', 'modelHits', 'modelPessimistic', 'loopFallbacks'] as const) seedLadderDiagnostics[key] = 0;

    const stats = serializeHistoryWithStats(msgs, { budget });
    expect(stats.text.length).toBeLessThanOrEqual(budget);
    expect(stats.truncated).toBe(false);
    expect(stats.droppedTurns).toBeGreaterThan(0);
    expect(seedLadderDiagnostics.modelHits).toBe(1); // 走的是算术路径
    expect(seedLadderDiagnostics.loopFallbacks).toBe(0);
    expect(seedLadderDiagnostics.modelPessimistic).toBe(0);
    expect(seedLadderDiagnostics.assembleCalls).toBeLessThanOrEqual(4); // 旧实现每省一轮渲一次（≈20+）
    // 最小性（独立口径）：省数取「装得下的**最小**值」⇔ 再少省一轮就会多 MARGINAL_CHARS 字
    // 而超预算 ⇔ 最终文本距预算的余量必然小于一省的边际成本（余量 ≥ 11 即说明白丢了一轮正文）。
    // 注：不能用 recentN 预置省数来独立量长度了 —— 2026-09-27 起 recentTurns 不再整轮丢弃。
    expect(budget - stats.text.length).toBeLessThan(MARGINAL_CHARS);
    // 边界证据（只读产出文本）：第 droppedTurns 轮已被整轮省略，紧接着那轮在场。
    // 「答 N」必须带换行收尾，否则会与「答 N0」这种更长轮号的前缀撞车。
    const droppedNow = stats.droppedTurns;
    expect(stats.text).not.toContain(`【助手】答${droppedNow}\n`);
    expect(stats.text).toContain(`【助手】答${droppedNow + 1}`);
    expect(stats.text).toContain('【助手】答40'); // 最新轮在场
  });

  it('阈值单一真源', () => {
    expect(SEED_TIGHT_RATIO).toBe(0.6);
  });
});

describe('serializeHistory 图片附件（视觉转写已移除）', () => {
  it('图片附件只渲染路径文本，绝不出现转写描述（把转写分支加回 → 红）', () => {
    const png = 'C:\\shots\\demo.png';
    const seed = serializeHistory([userMsg([png])]);
    expect(seed).toContain(`附件: ${png}`);
    expect(seed).not.toContain('已由视觉模型转写');
    expect(seed).not.toContain('【图片 1');
  });

  it('多附件按原顺序渲染为附件清单（图片与非图片同列）', () => {
    const a = 'C:\\shots\\a.png';
    const b = 'C:\\notes\\readme.txt';
    const seed = serializeHistory([userMsg([a, b])]);
    expect(seed).toContain(`附件: ${a}, ${b}`);
  });

  it('图片附件不改变非 user 消息渲染（助手正文/工具轨迹照旧）', () => {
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
    const seed = serializeHistory(messages);
    expect(seed).toContain('【助手】我来看一下');
    expect(seed).toContain('· [read] 读取 demo.png');
    expect(seed).toContain(`附件: ${png}`);
  });

  it('无历史（空数组）→ 仍输出标准种子骨架', () => {
    const seed = serializeHistory([]);
    expect(seed).toContain('<history>');
    expect(seed).toContain('请基于以上上下文回答用户接下来的消息。');
  });
});


describe('serializeHistoryFitted（正文全留、工具输出按预算从新往旧回填）', () => {
  const u = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
  const a = (n: number): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text: `回答 ${n}`, streaming: false, createdAt: n });
  /** 第 n 轮的一条工具调用：标题可辨，输出正文恰 1000 字（末位带轮号，便于断言哪几条被保留）。 */
  const tool = (n: number): UnifiedMessage => ({
    kind: 'tool_call',
    id: `t${n}`,
    turnId: n,
    toolCallId: `tc${n}`,
    title: `跑命令 ${n}`,
    toolKind: 'bash',
    status: 'completed',
    content: { text: `${'出'.repeat(999)}${n}` },
    createdAt: n,
  });
  /** 4 轮，每轮 1 问 1 答 + 1 条 1000 字输出的工具调用（正文很小，成本全在工具输出上）。 */
  const msgs: UnifiedMessage[] = [];
  for (let i = 1; i <= 4; i++) msgs.push(u(i), a(i), tool(i));
  /** 「正文 + 工具标题行」的地板成本：全量档、一条输出都不带（= 该档丢弃量的基准线）。 */
  const floorLen = (): number =>
    serializeHistoryWithStats(msgs, { budget: 'full', toolOutputFromIndex: msgs.length }).text.length;
  const outOf = (n: number): string => `${'出'.repeat(999)}${n}`;

  it('正文一条不丢：最早轮次的提问与回答照常在场（与 recentN 档的本质区别）', () => {
    const stats = serializeHistoryFitted(msgs, floorLen() + 1_000 * 2 + 50);
    expect(stats.droppedTurns).toBe(0);
    expect(stats.text).not.toContain('已省略');
    for (const n of [1, 2, 3, 4]) {
      expect(stats.text).toContain(`【用户】提问 ${n}`);
      expect(stats.text).toContain(`【助手】回答 ${n}`);
    }
  });

  it('工具输出从最新往回保留：预算只够两条时，恰好保留最后两条的输出', () => {
    const stats = serializeHistoryFitted(msgs, floorLen() + 1_000 * 2 + 50);
    expect(stats.keptToolOutputs).toBe(2);
    expect(stats.droppedToolOutputs).toBe(2);
    expect(stats.text).toContain(outOf(4));
    expect(stats.text).toContain(outOf(3));
    expect(stats.text).not.toContain(outOf(2));
    expect(stats.text).not.toContain(outOf(1));
  });

  it('被丢输出的工具调用仍留一行（工具名 + 标题）——「做过什么」不丢', () => {
    const stats = serializeHistoryFitted(msgs, floorLen() + 1_000 * 2 + 50);
    for (const n of [1, 2, 3, 4]) expect(stats.text).toContain(`· [bash] 跑命令 ${n}`);
  });

  it('★ 快路径真的在跑：一次拟合只量一次地板、走贪心，且不退化成兜底二分', () => {
    // 兜底二分**正确但慢**（log2(N) 次全量序列化）—— 只看返回文本分辨不出走了哪条，
    // 所以这里钉住路径本身：地板量尺恰好 1 次、贪心命中 1 次、兜底 0 次。
    for (const key of ['greedyHits', 'binaryFallbacks', 'floorMeasurements'] as const) seedFittedDiagnostics[key] = 0;
    const stats = serializeHistoryFitted(msgs, floorLen() + 1_000 * 2 + 50);
    expect(seedFittedDiagnostics.floorMeasurements).toBe(1);
    expect(seedFittedDiagnostics.greedyHits).toBe(1);
    expect(seedFittedDiagnostics.binaryFallbacks).toBe(0);
    // 连正文都装不下的那档同样走贪心（起点 = 一条输出都不带），不因阶梯触发而兜底。
    const tight = serializeHistoryFitted(msgs, floorLen() - 40);
    expect(seedFittedDiagnostics.greedyHits).toBe(2);
    expect(seedFittedDiagnostics.binaryFallbacks).toBe(0);
    expect(tight.truncated).toBe(true);
    expect(stats.keptToolOutputs).toBe(2);
  });

  it('切点自动：预算单调放宽时保留条数单调不减，且文本恒不超预算', () => {
    let prev = -1;
    for (const k of [0, 1, 2, 3, 4]) {
      const budget = floorLen() + 1_000 * k + 50;
      const stats = serializeHistoryFitted(msgs, budget);
      expect(stats.text.length).toBeLessThanOrEqual(budget);
      expect(stats.keptToolOutputs + stats.droppedToolOutputs).toBe(4); // 每条都被计数一次
      expect(stats.keptToolOutputs).toBeGreaterThanOrEqual(prev);
      prev = stats.keptToolOutputs;
    }
    expect(prev).toBe(4); // 预算够 4 条时全保留（正文全留 + 输出全留 = 该档的满配）
  });

  it('连正文都装不下才回落既有阶梯（整轮省略 / 尾部硬截断）—— 信封也在预算之内', () => {
    // 预算 ≥ 信封 + 截断前缀（此 fixture 下 ≈141）时，**整段返回文本**严格 ≤ 预算：
    // SEED_MAX_CHARS 的语义是「总预算」，信封不该游离在预算比较之外（否则超窗种子恰好
    // 卡在可用窗口边界时，吃掉的正·是给系统提示留的那点预留）。
    const budget = floorLen() - 40; // ≈224：低于地板（必走阶梯）且高于信封开销
    const stats = serializeHistoryFitted(msgs, budget);
    expect(stats.truncated).toBe(true);
    expect(stats.text.length).toBeLessThanOrEqual(budget);
    expect(stats.text).toContain('更早内容已截断');
    expect(stats.keptToolOutputs + stats.droppedToolOutputs).toBeLessThanOrEqual(4);
    // 预算连信封都装不下时，只剩不可再压的底（信封 + 截断前缀 ≈141）—— 正文整段丢弃，
    // 如实返回这个底而不假装合规（旧实现的 `slice(-keep)` 在 keep=0 时会 slice(-0)，
    // 反而把最长的整段正文原样留下）。
    const tiny = serializeHistoryFitted(msgs, 50);
    expect(tiny.truncated).toBe(true);
    expect(tiny.text).toContain('更早内容已截断');
    expect(tiny.text).not.toContain('提问 1');
    expect(tiny.text.length).toBeLessThan(200); // 信封 + 前缀，不含正文
  });
});

describe('handoverSeedBudget（「正文全留」档的预算真源）', () => {
  it('取目标可用窗口：扣掉引擎自身开销预留（系统提示 / 工具定义 / 输出）', () => {
    expect(handoverSeedBudget(1_000_000)).toBe(750_000);
    expect(handoverSeedBudget(200_000)).toBe(150_000);
  });

  it('窗口未知 / 过小 → 回落缺省预算（宁可少带，不可发不出去）', () => {
    expect(handoverSeedBudget(undefined)).toBe(SEED_MAX_CHARS);
    expect(handoverSeedBudget(0)).toBe(SEED_MAX_CHARS);
    expect(handoverSeedBudget(1_000)).toBe(SEED_MAX_CHARS);
  });
});

describe('Antigravity 单条投递预算（独立于模型上下文窗口）', () => {
  it('全量与 keep-prose 共用 57.6k 上限（实测 96k 通过 ×0.6），其他引擎不受新参数影响', () => {
    expect(handoverSeedBudget(1_000_000, 'antigravity')).toBe(57_600);
    // 窗口未知时仍回落 40k 缺省预算：57.6k 是协议上限，不该把「宁可少带」的缺省抬高。
    expect(handoverSeedBudget(undefined, 'antigravity')).toBe(SEED_MAX_CHARS);
    expect(textSeedFits(1_000_000, 57_600, 'antigravity')).toBe(true);
    expect(textSeedFits(1_000_000, 57_601, 'antigravity')).toBe(false);
    expect(textSeedFits(undefined, 57_600, 'antigravity')).toBe(true);
    expect(textSeedFits(undefined, 57_601, 'antigravity')).toBe(false);
    expect(handoverSeedBudget(1_000_000)).toBe(750_000);
    expect(textSeedFits(undefined, 40_000)).toBe(true);
  });
});

describe('textSeedFits（全量文本种子可投递性唯一判据）', () => {
  it('窗口已知：按可用窗口（0.75W）判，边界含等号', () => {
    expect(textSeedFits(200_000, 150_000)).toBe(true);
    expect(textSeedFits(200_000, 150_001)).toBe(false);
  });

  it('窗口未知 / 0：按绝对可投递上限判', () => {
    expect(textSeedFits(undefined, 1_200_000)).toBe(true);
    expect(textSeedFits(undefined, 1_200_001)).toBe(false);
    expect(textSeedFits(0, 1_200_001)).toBe(false);
  });
});

describe('serializeHistoryFitted：子代理/任务卡的结果永远保留', () => {
  const u = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
  const a = (n: number): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text: `回答 ${n}`, streaming: false, createdAt: n });
  /** 1001 字输出（> SEED_TOOL_OUT_CAP 700）：在场即证明该档未按单条上限砍。 */
  const out = (prefix: string, n: number): string => `${prefix}${'文'.repeat(999)}${n}`;
  const tool = (n: number): UnifiedMessage => ({
    kind: 'tool_call',
    id: `t${n}`,
    turnId: n,
    toolCallId: `tc${n}`,
    title: `跑命令 ${n}`,
    toolKind: 'bash',
    status: 'completed',
    content: { text: out('普', n) },
    createdAt: n,
  });
  /** 子代理卡：`toolKind:'task'` 即 isSubagentCard 的判据 1（五 codec 同一真源）。 */
  const subagent = (n: number): UnifiedMessage => ({
    kind: 'tool_call',
    id: `s${n}`,
    turnId: n,
    toolCallId: `sc${n}`,
    title: `子代理 ${n}`,
    toolKind: 'task',
    status: 'completed',
    content: { text: out('代', n), taskPrompt: `去查第 ${n} 件事` },
    createdAt: n,
  });
  /** 4 轮：第 1 轮多一张子代理卡 —— 它的输出落在最早处，正是切点最先裁掉的位置。 */
  const msgs: UnifiedMessage[] = [];
  for (let i = 1; i <= 4; i++) {
    msgs.push(u(i), a(i));
    if (i === 1) msgs.push(subagent(1));
    msgs.push(tool(i));
  }
  /** 地板 = 正文 + 全部工具标题行 + **子代理输出**（豁免项恒在，量尺与产出同开关）。 */
  const floorLen = (): number =>
    serializeHistoryWithStats(msgs, { budget: 'full', toolOutputFromIndex: msgs.length, keepSubagentOutputs: true }).text.length;

  it('不受切点裁剪：预算只够普通输出两条时，最早那张子代理卡仍带全文', () => {
    const stats = serializeHistoryFitted(msgs, floorLen() + 1_000 * 2 + 50);
    expect(stats.keptToolOutputs).toBe(3); // 2 条普通（第 4、3 轮）+ 1 条子代理
    expect(stats.droppedToolOutputs).toBe(2); // 第 1、2 轮的普通输出被裁
    expect(stats.keptSubagentOutputs).toBe(1);
    expect(stats.text).toContain(out('代', 1)); // 1001 字全文（未按单条上限砍、未按切点裁）
    expect(stats.text).not.toContain(out('普', 1));
    expect(stats.text).not.toContain(out('普', 2));
  });

  it('豁免不越预算：量尺与产出同开关 → 文本恒不超预算', () => {
    const budget = floorLen() + 1_000 * 2 + 50;
    expect(serializeHistoryFitted(msgs, budget).text.length).toBeLessThanOrEqual(budget);
    // 收紧到地板 +1：普通输出条数为 0 才装得下，子代理输出仍在（豁免项不是预算之外的私货）。
    const tight = serializeHistoryFitted(msgs, floorLen() + 1);
    expect(tight.text.length).toBeLessThanOrEqual(floorLen() + 1);
    expect(tight.keptToolOutputs).toBe(1);
    expect(tight.droppedToolOutputs).toBe(4);
    expect(tight.keptSubagentOutputs).toBe(1);
    expect(tight.text).toContain(out('代', 1));
  });

  it('★ 无文案的派发回执卡也进候选面（渲染它会加一行，漏筛会让预测偏低）', () => {
    // 真实形状：AntigravityAdapter 的 detached 回执卡 = { progress, receipt: true, bgTracking }，
    // **整卡没有 text** —— 渲染侧照样加一行「（派发回执：结果未回传）」，所以它参与切点。
    const withReceipt: UnifiedMessage[] = [
      u(1),
      a(1),
      {
        kind: 'tool_call',
        id: 'r1',
        turnId: 1,
        toolCallId: 'rc1',
        title: '后台任务',
        toolKind: 'bash',
        status: 'completed',
        content: { receipt: true },
        createdAt: 1,
      },
      tool(1),
      u(2),
      a(2),
      tool(2),
    ];
    // 预算取「两条有文案的卡都留下、回执卡被切点裁掉」的那个长度 **+5 字**：
    //  · 候选面对齐（回执卡在册）：贪心先丢最早的回执卡 → 恰好装下 → 真渲染与预测相符；
    //  · 候选面漏掉回执卡：贪心以为 lo=0 就装得下（它没把回执那一行算进总量），
    //    真渲染多出 ~25 字 → 溢出 → 无法再丢轮 → 尾部截断 → 自校退回二分。
    // 故「零兜底」这条断言正是候选面是否对齐的判据。
    const tool1Idx = withReceipt.findIndex((m) => m.id === 't1');
    const bothToolsNoReceipt = serializeHistoryWithStats(withReceipt, {
      budget: 'full',
      toolOutputFromIndex: tool1Idx, // 只留 tool1/tool2 的输出，回执卡（更早）被裁
      keepSubagentOutputs: true,
    }).text.length;
    const budget = bothToolsNoReceipt + 5;
    for (const key of ['greedyHits', 'binaryFallbacks', 'floorMeasurements'] as const) seedFittedDiagnostics[key] = 0;
    const stats = serializeHistoryFitted(withReceipt, budget);
    expect(stats.text.length).toBeLessThanOrEqual(budget);
    expect(stats.truncated).toBe(false);
    expect(seedFittedDiagnostics.binaryFallbacks).toBe(0); // 候选面对齐 ⇒ 不必兜底
    expect(seedFittedDiagnostics.greedyHits).toBe(1);
  });

  it('未打开该档（存量口径）→ 子代理输出与普通输出一视同仁，计数如实为 0', () => {
    const stats = serializeHistoryWithStats(msgs, { budget: 'full', toolOutputFromIndex: msgs.length });
    expect(stats.text).not.toContain(out('代', 1));
    expect(stats.keptSubagentOutputs).toBe(0);
    expect(stats.keptToolOutputs).toBe(0);
    expect(stats.droppedToolOutputs).toBe(5); // 4 条普通 + 1 条子代理，全部只剩标题行
  });

  it('豁免的是输出正文，不是「这张卡存在过」：标题行照旧逐张在场', () => {
    const stats = serializeHistoryFitted(msgs, floorLen() + 50);
    expect(stats.text).toContain('· [task] 子代理 1');
    expect(stats.droppedToolOutputs).toBe(4); // 普通输出全裁，只剩标题行
  });

  it('★ 阶梯触发时计数不随 assemble 重跑累加（豁免计数必须与文本逐条对得上）', () => {
    // 8 轮（> recentTurns=6 → 整轮省略阶梯真的会跑）+ 第 8 轮一张子代理卡（最靠后，
    // 每次 assemble 都渲染）+ 预算压到地板以下（省略阶梯 + 尾部硬截断都会走）。
    // assemble 每重跑一次就 把同一张卡再数一遍 —— 计数漏重置时这里报 3，文本里只有 1 张。
    const many: UnifiedMessage[] = [];
    for (let i = 1; i <= 8; i++) {
      many.push(u(i), a(i));
      if (i === 8) many.push(subagent(8));
      many.push(tool(i));
    }
    const floor = serializeHistoryWithStats(many, {
      budget: 'full',
      toolOutputFromIndex: many.length,
      keepSubagentOutputs: true,
    }).text.length;
    const stats = serializeHistoryFitted(many, floor - 200);
    expect(stats.droppedTurns).toBeGreaterThan(0); // 确认真走到整轮省略阶梯
    expect(stats.truncated).toBe(true);
    // 文本里那张卡的输出出现几次，计数就必须是几次（逐条对得上，不是「大概」）。
    expect(stats.keptSubagentOutputs).toBe(stats.text.split(out('代', 8)).length - 1);
    expect(stats.keptSubagentOutputs).toBe(1);
  });

  it('未完成/失败子代理卡在 contextSeed 中携带目标与中断前进度，且贪心快路径零兜底', () => {
    const failedSubagent: UnifiedMessage = {
      kind: 'tool_call',
      id: 'sub-fail-1',
      turnId: 1,
      toolCallId: 'sc-fail-1',
      title: 'Codebase Researcher',
      toolKind: 'task',
      status: 'failed',
      createdAt: 1,
      content: {
        taskPrompt: 'Verify Antigravity failover handoff',
        progress: {
          transcript: [
            { seq: 1, ts: 1, kind: 'tool_call', toolCallId: 'r1', toolName: 'read_file', toolKind: 'read', text: 'src/a.ts' },
            { seq: 2, ts: 2, kind: 'text', text: 'Checked 2 of 3 modules before quota hit' },
          ],
        },
      },
    };
    const seqMsgs: UnifiedMessage[] = [u(1), a(1), failedSubagent, tool(1), u(2), a(2), tool(2)];
    const full = serializeHistory(seqMsgs);
    expect(full).toContain('子代理目标：Verify Antigravity failover handoff');
    expect(full).toContain('[read_file] src/a.ts');
    expect(full).toContain('Checked 2 of 3 modules before quota hit');

    // 已完成子代理卡不附加「子代理目标/中断前进度」块
    expect(serializeHistory([u(1), subagent(1)])).not.toContain('子代理目标：');

    // 无 content.text 的未完成子代理卡在 serializeHistoryFitted 中与候选面完全对齐（binaryFallbacks === 0）
    const floor = serializeHistoryWithStats(seqMsgs, {
      budget: 'full',
      toolOutputFromIndex: seqMsgs.length,
      keepSubagentOutputs: true,
    }).text.length;
    for (const key of ['greedyHits', 'binaryFallbacks', 'floorMeasurements'] as const) seedFittedDiagnostics[key] = 0;
    const fitted = serializeHistoryFitted(seqMsgs, floor + 1_050);
    expect(fitted.text).toContain('子代理目标：Verify Antigravity failover handoff');
    expect(fitted.text).toContain('Checked 2 of 3 modules before quota hit');
    expect(fitted.text.length).toBeLessThanOrEqual(floor + 1_050);
    expect(seedFittedDiagnostics.binaryFallbacks).toBe(0);
    expect(seedFittedDiagnostics.greedyHits).toBe(1);
  });
});

describe('dropTailUser（原文安全重放）', () => {
  it('去掉失败提问与错误尾帧，但保留此前历史；无提问时内容不变', () => {
    const first = userMsg(undefined, 'original', 'u1');
    const answer = { kind: 'text', id: 'a1', turnId: 1, text: 'answer', streaming: false, createdAt: 2 } as const;
    const failed = userMsg(undefined, 'retry me', 'u2');
    const error = { kind: 'error', id: 'e1', turnId: 2, message: 'quota', createdAt: 3 } as const;
    expect(dropTailUser([first, answer, failed, error])).toEqual([first, answer]);
    expect(dropTailUser([answer])).toEqual([answer]);
  });
});



describe('historySeed (English localization)', () => {
  it('serializes envelope and role headers in English when mainLang is en', () => {
    setMainLang('en');
    try {
      const text = serializeHistory([
        userMsg(['/tmp/shot.png'], 'inspect this'),
        { kind: 'text', id: 'a1', turnId: -1, text: 'done', streaming: false, createdAt: Date.now() },
      ]);
      expect(text).toContain('The following is the prior conversation and execution history of this session');
      expect(text).toContain('[User] inspect this');
      expect(text).toContain('(Attachment: /tmp/shot.png)');
      expect(text).toContain('[Assistant] done');
      expect(text).toContain('All tool calls and file changes in this history have already been executed');
      expect(text).not.toContain('【用户】');
      expect(text).not.toContain('【助手】');
    } finally {
      setMainLang('zh');
    }
  });

  it('展开历史种子里的 ⟦SL:id⟧ 胶囊并在孤立标记与纯元信息场景不泄露裸标记', () => {
    const text = serializeHistory([
      {
        kind: 'user',
        id: 'u-sl-1',
        turnId: 1,
        text: 'Compare ⟦SL:l1⟧ and ⟦SL:orphan⟧',
        sessionLinks: [{ id: 'l1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' }],
        createdAt: 100,
      },
      {
        kind: 'user',
        id: 'u-sl-2',
        turnId: 2,
        text: 'Meta only ask',
        sessionLinks: [{ id: 'l2', targetSessionId: 's-pay', targetTitle: 'Payments', mode: 'read', readScope: 'recent_3' }],
        createdAt: 200,
      },
    ]);
    expect(text).toContain('【用户】Compare [📖 Auth] and');
    expect(text).toContain('引用对话: 📖 Payments');
    expect(text).not.toContain('⟦SL:');

    // 紧预算触发 omissionLine 时，被省略轮次的提问摘要同样展开 ⟦SL:id⟧ 与 standalone sessionLinks，不泄露裸标记
    const tightStats = serializeHistoryWithStats(
      [
        {
          kind: 'user',
          id: 'u-omit-1',
          turnId: 1,
          text: 'Compare ⟦SL:l1⟧ and ⟦SL:orphan⟧',
          sessionLinks: [{ id: 'l1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' }],
          createdAt: 100,
        },
        { kind: 'text', id: 'a-omit-1', turnId: 1, text: 'Long answer '.repeat(25), streaming: false, createdAt: 110 },
        {
          kind: 'user',
          id: 'u-omit-2',
          turnId: 2,
          text: 'Check standalone',
          sessionLinks: [{ id: 'l2', targetSessionId: 's-pay', targetTitle: 'Payments', mode: 'read', readScope: 'recent_3' }],
          createdAt: 200,
        },
        { kind: 'text', id: 'a-omit-2', turnId: 2, text: 'Second answer '.repeat(25), streaming: false, createdAt: 210 },
        { kind: 'user', id: 'u-keep-3', turnId: 3, text: 'Latest question', createdAt: 300 },
        { kind: 'text', id: 'a-keep-3', turnId: 3, text: 'Latest answer', streaming: false, createdAt: 310 },
      ],
      { budget: 500, recentTurns: 1 },
    );
    expect(tightStats.droppedTurns).toBe(2);
    expect(tightStats.text).toContain('已省略');
    expect(tightStats.text).toContain('Compare [📖 Auth] and');
    expect(tightStats.text).toContain('📖 Payments Check standalone');
    expect(tightStats.text).not.toContain('⟦SL:');

    // 自动回传信封 <session_link_return> 在历史种子中转成人类可读纯文本（不泄漏 XML 外壳）
    const returnSeed = serializeHistory([
      {
        kind: 'user',
        id: 'u-ret-seed',
        turnId: 1,
        text: '<session_link_return link_id="sl_s1" from_session="B" from_title="Worker B">\n修复已完成。\n</session_link_return>',
        createdAt: 100,
      },
    ]);
    expect(returnSeed).toContain('[跨对话回传:  Worker B]');
    expect(returnSeed).toContain('修复已完成。');
    expect(returnSeed).not.toContain('<session_link_return');
  });
});
