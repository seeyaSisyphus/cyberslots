/**
 * cumulativeUsageRepair 单测：判据边界（只认 claude + 只认 byModel 行）、
 * 逐回合增量还原、进程重启（计数器归零）识别、幂等与「无命中返回原引用」。
 *
 * 判据形状取自 2026-09-24 本机实测（f47c3a47 / 26b6e60a / efd856bf 的真实序列）。
 */

import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { baselineSnapshots, cumulativeRowView, diffLedgerRows, repairCumulativeClaudeUsage } from './cumulativeUsageRepair';

let seq = 0;

/** 造一条 claude 累计 turn_end 行（`byModel` 存在 = 累计口径）。 */
function claudeRow(
  turnId: number,
  createdAt: number,
  segs: Array<{ model: string; input: number; output: number; cached?: number; calls?: number }>,
): UnifiedMessage {
  const input = segs.reduce((a, s) => a + s.input, 0);
  const output = segs.reduce((a, s) => a + s.output, 0);
  return {
    kind: 'turn_end',
    id: `m${++seq}`,
    turnId,
    stopReason: 'end_turn',
    createdAt,
    engine: 'claude',
    usage: {
      inputTokens: input,
      outputTokens: output,
      totalTokens: input + output,
      byModel: segs.map((s) => ({
        model: s.model,
        inputTokens: s.input,
        outputTokens: s.output,
        ...(s.cached ? { cachedInputTokens: s.cached } : {}),
        ...(s.calls ? { calls: s.calls } : {}),
      })),
    },
  };
}

/** 造一条**逐回合**口径的 claude 行（无 byModel：byModel 引入前的历史形态）。 */
function claudeLegacyRow(turnId: number, createdAt: number, input: number, output: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `m${++seq}`,
    turnId,
    stopReason: 'end_turn',
    createdAt,
    engine: 'claude',
    usage: { inputTokens: input, outputTokens: output, totalTokens: input + output, apiCalls: 3 },
  };
}

/** 造一条 omp 行（也带 byModel，但口径是**逐回合**，绝不可差分）。 */
function ompRow(turnId: number, createdAt: number, input: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `m${++seq}`,
    turnId,
    stopReason: 'end_turn',
    createdAt,
    engine: 'omp-rpc',
    usage: { inputTokens: input, outputTokens: 10, byModel: [{ model: 'gemini-3.8-flash', inputTokens: input, outputTokens: 10 }] },
  };
}

const usageOf = (m: UnifiedMessage) => (m.kind === 'turn_end' ? m.usage : undefined);

describe('repairCumulativeClaudeUsage', () => {
  it('累计快照 → 逐回合增量（首行整份、后续逐代差分）', () => {
    const msgs = [
      claudeRow(1, 1000, [{ model: 'a', input: 1000, output: 100, calls: 2 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 1500, output: 160, calls: 1 }]),
      claudeRow(3, 3000, [{ model: 'a', input: 2600, output: 300, calls: 4 }]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(out).not.toBe(msgs);
    expect(usageOf(out[0]!)?.inputTokens).toBe(1000); // 链起点整份
    expect(usageOf(out[1]!)?.inputTokens).toBe(500); // 1500 − 1000
    expect(usageOf(out[1]!)?.outputTokens).toBe(60);
    expect(usageOf(out[2]!)?.inputTokens).toBe(1100); // 2600 − 1500
    expect(usageOf(out[2]!)?.outputTokens).toBe(140);
    // Σ段 ≡ 总量（结构性）
    for (const m of out) {
      const u = usageOf(m)!;
      const segSum = (u.byModel ?? []).reduce((a, s) => a + s.inputTokens, 0);
      expect(segSum).toBe(u.inputTokens);
    }
  });

  it('多模型：token 逐模型差分；段级 calls 原样沿用（逐回合口径，见 P2 用例）', () => {
    const msgs = [
      claudeRow(1, 1000, [
        { model: 'main', input: 1000, output: 100, calls: 3 },
        { model: 'sub', input: 500, output: 50, calls: 2 },
      ]),
      claudeRow(2, 2000, [
        { model: 'main', input: 1800, output: 180, calls: 5 },
        { model: 'sub', input: 900, output: 90, calls: 4 },
      ]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    const second = usageOf(out[1]!)!;
    expect(second.byModel).toEqual([
      { model: 'main', inputTokens: 800, outputTokens: 80, calls: 5 },
      { model: 'sub', inputTokens: 400, outputTokens: 40, calls: 4 },
    ]);
    expect(second.inputTokens).toBe(1200);
  });

  it('★ 进程重启（计数器归零）按**行总量**判定：每个模型整份重计，绝不漏判', () => {
    // 实测形态（26b6e60a turn 7 → turn 9）：重启后主模型回退（被识别），
    // 但子模型从 0 起跑（值**变大**）—— 逐模型判定会把它误判成「没重启」而只记差值。
    const msgs = [
      claudeRow(7, 1000, [
        { model: 'main', input: 400_000, output: 500, calls: 10 },
        { model: 'sub', input: 0, output: 0, calls: 0 },
      ]),
      claudeRow(9, 2000, [
        { model: 'main', input: 7_000, output: 20, calls: 1 },
        { model: 'sub', input: 6_000, output: 30, calls: 1 },
      ]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    const second = usageOf(out[1]!)!;
    // 整代重计：两个模型都取本代值（若按逐模型判定，sub 会被算成 6000−0 之外的差值）
    expect(second.byModel).toEqual([
      { model: 'main', inputTokens: 7_000, outputTokens: 20, calls: 1 },
      { model: 'sub', inputTokens: 6_000, outputTokens: 30, calls: 1 },
    ]);
  });

  it('只有 input 回退（输出仍在涨）= 非重启：逐模型差分并下限 0', () => {
    const msgs = [
      claudeRow(1, 1000, [{ model: 'a', input: 10_000, output: 100 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 5_000, output: 300 }]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    // 未判为重启 → 差分下限 0（不是整份重计）
    expect(usageOf(out[1]!)?.inputTokens).toBe(0);
    expect(usageOf(out[1]!)?.outputTokens).toBe(200);
  });

  it('新模型在本代首次出现：整份计入（它的累计从本代起跑）', () => {
    const msgs = [
      claudeRow(1, 1000, [{ model: 'main', input: 1000, output: 10 }]),
      claudeRow(2, 2000, [
        { model: 'main', input: 1200, output: 20 },
        { model: 'k3', input: 4000, output: 40 },
      ]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(usageOf(out[1]!)?.byModel).toEqual([
      { model: 'k3', inputTokens: 4000, outputTokens: 40 },
      { model: 'main', inputTokens: 200, outputTokens: 10 },
    ]);
  });

  it('非 claude 引擎（omp 的 byModel 是逐回合口径）绝不被改写', () => {
    const msgs = [ompRow(1, 1000, 1000), ompRow(2, 2000, 1500), ompRow(3, 3000, 900)];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(out).toBe(msgs); // 原引用：零改动
  });

  it('无 byModel 的 claude 行（byModel 引入前的逐回合口径）不参与差分', () => {
    const msgs = [claudeLegacyRow(1, 1000, 20_000, 500), claudeLegacyRow(2, 2000, 30_000, 700)];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(out).toBe(msgs);
  });

  it('混合序列：链起点之前有非累计行时仍能正确还原（旧数据过渡形态）', () => {
    const msgs = [
      claudeLegacyRow(1, 1000, 26_124_354, 500), // 逐回合口径
      claudeRow(2, 2000, [{ model: 'a', input: 30_000_000, output: 600 }]),
      claudeRow(3, 3000, [{ model: 'a', input: 40_000_000, output: 900 }]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(usageOf(out[0]!)?.inputTokens).toBe(26_124_354); // 原样
    expect(usageOf(out[1]!)?.inputTokens).toBe(30_000_000); // 链起点整份
    expect(usageOf(out[2]!)?.inputTokens).toBe(10_000_000); // 40M − 30M
  });

  it('★ 幂等：落盘后再加载（已修复行带标记）不再改动 —— 与数值形态无关', () => {
    // 修复后行是**增量**，增量序列本身可能继续回退（10M → 3M → 5M）：若只靠数值
    // 判据，重跑会把它当累计再差一次并逐次削值。标记是唯一自证。
    const msgs = [
      claudeRow(1, 1000, [{ model: 'a', input: 10_000_000, output: 100 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 13_000_000, output: 300 }]),
      claudeRow(3, 3000, [{ model: 'a', input: 18_000_000, output: 500 }]),
    ];
    const once = repairCumulativeClaudeUsage(msgs);
    expect(usageOf(once[1]!)?.inputTokens).toBe(3_000_000);
    // 模拟落盘 → 重新加载：标记随行持久化，重跑必须原样返回（原引用）。
    const persisted = JSON.parse(JSON.stringify(once)) as UnifiedMessage[];
    const twice = repairCumulativeClaudeUsage(persisted);
    expect(twice).toBe(persisted);
    expect(usageOf(twice[1]!)?.inputTokens).toBe(3_000_000);
    expect(usageOf(twice[2]!)?.inputTokens).toBe(5_000_000);
  });

  it('新增的累计行（未标记）与已修复行共存：只对未标记行差分，历史值不被二次处理', () => {
    const repairedHistory = repairCumulativeClaudeUsage([
      claudeRow(1, 1000, [{ model: 'a', input: 1000, output: 100 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 1500, output: 160 }]),
    ]);
    // 新回合（仍是累计口径，直到写路径修复上线为止）：累计到 2600
    const mixed = [...repairedHistory, claudeRow(3, 3000, [{ model: 'a', input: 2600, output: 300 }])];
    const out = repairCumulativeClaudeUsage(mixed);
    expect(usageOf(out[1]!)?.inputTokens).toBe(500); // 历史值原样（未被二次差分）
    expect(usageOf(out[2]!)?.inputTokens).toBe(2600); // 新行是链起点 → 整份
  });

  it('乱序输入按 createdAt 排序差分（fork / 切引擎复制后不保证顺序）', () => {
    const msgs = [
      claudeRow(3, 3000, [{ model: 'a', input: 2600, output: 300 }]),
      claudeRow(1, 1000, [{ model: 'a', input: 1000, output: 100 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 1500, output: 160 }]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(usageOf(out[0]!)?.inputTokens).toBe(1100); // 原下标 0 = turn 3
    expect(usageOf(out[1]!)?.inputTokens).toBe(1000); // 原下标 1 = turn 1
    expect(usageOf(out[2]!)?.inputTokens).toBe(500); // 原下标 2 = turn 2
  });

  it('零值段与零值键的编码纪律：不产出空段、不建 0 值键', () => {
    const msgs = [
      claudeRow(1, 1000, [
        { model: 'a', input: 1000, output: 100, cached: 800 },
        { model: 'b', input: 500, output: 50 },
      ]),
      claudeRow(2, 2000, [
        { model: 'a', input: 1000, output: 150, cached: 800 },
        { model: 'b', input: 500, output: 50 },
      ]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    const second = usageOf(out[1]!)!;
    // b 段差分为全零 → 整段丢弃；a 段保留 output 增量、cached 增量为 0 → 不建键
    expect(second.byModel).toEqual([{ model: 'a', inputTokens: 0, outputTokens: 50 }]);
    expect(second.cachedInputTokens).toBeUndefined();
  });
});

describe('diffLedgerRows / baselineSnapshots（台账行）', () => {
  it('台账行以**前驱消息行的累计快照**为基线差分（不是增量之和）', () => {
    const msgs = [
      claudeRow(19, 1000, [{ model: 'a', input: 90_000_000, output: 500 }]),
      claudeRow(20, 2000, [{ model: 'a', input: 95_000_000, output: 600 }]),
    ];
    const fixed = repairCumulativeClaudeUsage(msgs);
    const baselines = baselineSnapshots(fixed);
    // 前驱是 turn 19（累计 90M）：台账 turn 20 行（累计 95M）→ 增量 5M
    const rows = diffLedgerRows(
      [{ turnId: 20, input: 95_000_000, output: 600, cached: 0, calls: 3, byModel: [{ model: 'a', inputTokens: 95_000_000, outputTokens: 600 }] }],
      baselines,
    );
    expect(rows[0]!.input).toBe(5_000_000);
    expect(rows[0]!.output).toBe(100);
  });

  it('★ 台账行已带修复标记时原样放行（重放不再差分）', () => {
    const baselines = [cumulativeRowView(19, 90_000_000, 500, [{ model: 'a', inputTokens: 90_000_000, outputTokens: 500 }])];
    const marked = [{ turnId: 20, input: 5_000_000, output: 100, cached: 0, calls: 3, byModel: [{ model: 'a', inputTokens: 5_000_000, outputTokens: 100 }], usageRepaired: true as const }];
    const out = diffLedgerRows(marked, baselines);
    expect(out[0]!.input).toBe(5_000_000); // 原样
  });

  it('值回退（引擎换进程）→ 台账行整份计入', () => {
    const baselines = [cumulativeRowView(9, 500_000_000, 900, [{ model: 'a', inputTokens: 500_000_000, outputTokens: 900 }])];
    const rows = diffLedgerRows(
      [{ turnId: 10, input: 258_000_000, output: 300, cached: 0, calls: 2, byModel: [{ model: 'a', inputTokens: 258_000_000, outputTokens: 300 }] }],
      baselines,
    );
    expect(rows[0]!.input).toBe(258_000_000);
  });

  it('无前驱（回合早于全部消息行）→ 整份计入', () => {
    const baselines = [cumulativeRowView(30, 1_000, 10, [{ model: 'a', inputTokens: 1_000, outputTokens: 10 }])];
    const rows = diffLedgerRows(
      [{ turnId: 3, input: 700, output: 7, cached: 0, calls: 1, byModel: [{ model: 'a', inputTokens: 700, outputTokens: 7 }] }],
      baselines,
    );
    expect(rows[0]!.input).toBe(700);
  });

  it('无 byModel 的台账行原样保留（本就不是累计口径）', () => {
    const rows = diffLedgerRows([{ turnId: 5, input: 123, output: 4, cached: 0, calls: 1 }], []);
    expect(rows[0]!.input).toBe(123);
  });

  it('baselineSnapshots 取修复留档的原始累计值（不是修复后的增量）', () => {
    const msgs = [
      claudeRow(1, 1000, [{ model: 'a', input: 1_000, output: 10 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 1_500, output: 20 }]),
    ];
    const fixed = repairCumulativeClaudeUsage(msgs);
    const baselines = baselineSnapshots(fixed);
    expect(baselines.map((b) => b.total.input)).toEqual([1_000, 1_500]); // 累计原值
    // 未修复的输入（纯累计数据）同样可用
    expect(baselineSnapshots(msgs).map((b) => b.total.input)).toEqual([1_000, 1_500]);
  });

  it('非 claude 引擎的消息不构成基线', () => {
    expect(baselineSnapshots([ompRow(1, 1000, 5_000)])).toEqual([]);
  });
});

describe('fork 复制（继承行）', () => {
  it('★ 继承行（早于会话创建）不参与差分：fork 自带的是**新进程**计数器', () => {
    // 实测形态（29731cf9 ← f47c3a47）：fork 复制父的 28 条行，自有回合从
    // 独立的新进程计数起跑（300,388）。若继承行仍参与差分，自有行会被
    // 减去父的最后一代值（1.6 亿）而夹成 0（少计整笔）。
    const parentCreated = 1_000;
    const childCreated = 10_000;
    const msgs = [
      claudeRow(1, 1_500, [{ model: 'a', input: 900_000, output: 900 }]), // 继承
      claudeRow(2, 2_000, [{ model: 'a', input: 1_600_000, output: 1_600 }]), // 继承
      claudeRow(3, 10_500, [{ model: 'a', input: 300_388, output: 9_505 }]), // 自有（新进程）
    ];
    const out = repairCumulativeClaudeUsage(msgs, childCreated);
    // 继承行自成一条独立链（父会话的累计流）→ 同样被还原成逐回合增量：
    // 渲染层的逐回合统计行要读它，留着累计值会让 fork 里那些回合显示虚高。
    expect(usageOf(out[0]!)?.inputTokens).toBe(900_000); // 继承链起点 → 整份
    expect(usageOf(out[1]!)?.inputTokens).toBe(700_000); // 1,600,000 − 900,000
    // 自有行是**另一条**链的起点 → 整份计入（未被父的最后一代值削平）。
    expect(usageOf(out[2]!)?.inputTokens).toBe(300_388);
  });

  it('缺省会话创建时刻 = 全量参与差分（老数据退回旧行为）', () => {
    const msgs = [
      claudeRow(1, 1_000, [{ model: 'a', input: 1_000, output: 10 }]),
      claudeRow(2, 2_000, [{ model: 'a', input: 1_500, output: 20 }]),
    ];
    expect(usageOf(repairCumulativeClaudeUsage(msgs)[1]!)?.inputTokens).toBe(500);
  });

  it('继承行的原始快照仍进基线（台账行的前驱）', () => {
    const childCreated = 10_000;
    const msgs = [
      claudeRow(1, 1_500, [{ model: 'a', input: 900_000, output: 900 }]),
      claudeRow(3, 10_500, [{ model: 'a', input: 300_388, output: 9_505 }]),
    ];
    const fixed = repairCumulativeClaudeUsage(msgs, childCreated);
    // 两条链各自的原始累计快照都留档（turn 1 继承 → 900,000；turn 3 自有 → 300,388）
    expect(baselineSnapshots(fixed).map((b) => b.total.input)).toEqual([900_000, 300_388]);
  });
});

describe('★ 幂等契约：读写两端闭合（审核发现 P0）', () => {
  it('★ 写路径产出的行带标记 → 读侧重跑零损失（模拟：修复后落盘 → 重启再加载）', () => {
    // 真实缺陷复现（f47c3a47）：写路径（ClaudeAdapter 逐帧 diffCumulative）产出的
    // 行是**逐回合增量**却不带标记 → 下次加载的读侧修复把它当累计快照再差一遍，
    // 实测 8.4% 损失、13/33 行受损，且受损行随即被打标、损失冻结进文件。
    // 修法 = 写路径（messageFold 的 turn_end 折叠）对 claude 行同样打标。
    const msgs = [
      claudeRow(1, 1000, [{ model: 'a', input: 10_000_000, output: 100 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 13_000_000, output: 300 }]),
      claudeRow(3, 3000, [{ model: 'a', input: 18_000_000, output: 500 }]),
    ];
    const once = repairCumulativeClaudeUsage(msgs);
    // 写路径重落盘：值不变、标记保留（messageFold 对 claude 行打 usageRepaired）
    const relanded = once.map((m) => (m.kind === 'turn_end' ? { ...m, usageRepaired: true as const } : m));
    const twice = repairCumulativeClaudeUsage(relanded);
    expect(twice).toBe(relanded); // 原引用：零改动
    expect(usageOf(twice[1]!)?.inputTokens).toBe(3_000_000); // 增量原样
  });

  it('无标记的旧数据（修复前落盘）仍被正确差分 —— 历史兼容不被标记契约破坏', () => {
    const legacy = [
      claudeRow(1, 1000, [{ model: 'a', input: 1_000, output: 10 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 1_500, output: 20 }]),
    ];
    expect(usageOf(repairCumulativeClaudeUsage(legacy)[1]!)?.inputTokens).toBe(500);
  });
});

describe('★ 段级 calls 是逐回合口径（审核发现 P2）', () => {
  it('★ 段级 calls 原样沿用本代值，绝不逐代相减', () => {
    // 真实形态（1c68aa51）：段 calls 33 → 18 **递减**，而同段 input 递增 ——
    // 说明同一条目里 token 是累计、calls 是逐回合。相减会把请求数少计（实测 −18%）。
    const msgs = [
      claudeRow(1, 1000, [{ model: 'a', input: 2_324_885, output: 100, calls: 33 }]),
      claudeRow(2, 2000, [{ model: 'a', input: 4_720_304, output: 200, calls: 18 }]),
    ];
    const out = repairCumulativeClaudeUsage(msgs);
    expect(usageOf(out[0]!)?.byModel?.[0]?.calls).toBe(33);
    expect(usageOf(out[1]!)?.byModel?.[0]?.calls).toBe(18); // 原样，不是 max(0, 18-33)=0
    // token 仍照常差分
    expect(usageOf(out[1]!)?.inputTokens).toBe(2_395_419);
  });

  it('★ 台账行级 calls 不被 Σ段 覆盖（残差-only 行不被归零）', () => {
    // 实测 f47c3a47 turn20/34、efd856bf turn31、26b6e60a turn8：段全无 calls、
    // 行级有 1 —— Σ段 覆盖会让请求数整笔归零。
    const baselines = [cumulativeRowView(19, 90_000_000, 500, [{ model: 'a', inputTokens: 90_000_000, outputTokens: 500 }])];
    const rows = diffLedgerRows(
      [{ turnId: 20, input: 95_000_000, output: 600, cached: 0, calls: 1, byModel: [{ model: 'a', inputTokens: 95_000_000, outputTokens: 600 }] }],
      baselines,
    );
    expect(rows[0]!.calls).toBe(1); // 保留行级值
    expect(rows[0]!.input).toBe(5_000_000);
  });
});

describe('★ 台账链的「继承↔自有」边界（审核发现 P2）', () => {
  it('★ fork 子自有回合的台账行不被父会话累计值夹平', () => {
    // 实测 efd856bf：继承 turns 1–20 / 自有 turns 21–32。继承段末行的累计值
    // 是父会话的量级（1.6e8），自有回合的独立计数（1e5 量级）拿它当基线会
    // 被逐字段夹成 0 —— 整笔少计。
    const baselines = [
      cumulativeRowView(19, 150_000_000, 900_000, [{ model: 'a', inputTokens: 150_000_000, outputTokens: 900_000 }], true),
      cumulativeRowView(20, 160_000_000, 950_000, [{ model: 'a', inputTokens: 160_000_000, outputTokens: 950_000 }], true),
      cumulativeRowView(21, 100_000, 2_000, [{ model: 'a', inputTokens: 100_000, outputTokens: 2_000 }], false),
    ];
    const rows = diffLedgerRows(
      // **只回退一桶**（input 小、output 大）：不走 `diffSnapshot` 的 reset 分支，
      // 正是缺陷唯一可达的形态 —— 两桶同时回退时 reset 会侥幸整份计入，掩盖问题。
      // 形态必须是「**只回退一桶**」：output 大于前驱（不满足 reset 的
      // `input 与 output 同时回退`），input 远小于前驱 → 差分必把 input 夹成 0
      // 且 output 错算成负值夹 0。两桶同时回退会走 reset 侥幸整份计入，掩盖缺陷。
      [{ turnId: 21, input: 100_000, output: 999_999, cached: 0, calls: 1, byModel: [{ model: 'a', inputTokens: 100_000, outputTokens: 999_999 }] }],
      baselines,
    );
    // 边界重置 → 整份计入（差分的话 input/output 双桶都被夹成 0）
    expect(rows[0]!.input).toBe(100_000);
    expect(rows[0]!.output).toBe(999_999);
  });

  it('继承段内的台账行仍照常差分（边界只重置跨段处）', () => {
    const baselines = [
      cumulativeRowView(10, 90_000_000, 400_000, [{ model: 'a', inputTokens: 90_000_000, outputTokens: 400_000 }], true),
      cumulativeRowView(11, 95_000_000, 500_000, [{ model: 'a', inputTokens: 95_000_000, outputTokens: 500_000 }], true),
      cumulativeRowView(12, 99_000_000, 600_000, [{ model: 'a', inputTokens: 99_000_000, outputTokens: 600_000 }], true),
    ];
    const rows = diffLedgerRows(
      [{ turnId: 11, input: 95_000_000, output: 500_000, cached: 0, calls: 1, byModel: [{ model: 'a', inputTokens: 95_000_000, outputTokens: 500_000 }] }],
      baselines,
    );
    expect(rows[0]!.input).toBe(5_000_000); // 95e6 − 90e6
  });
});

describe('★ 台账写路径打标（P0 同病，审核发现）', () => {
  it('★ 修复后写路径产出的台账行（增量+标记）不再被差分', () => {
    // checkpointRow 现在对 claude 打 usageRepaired —— 与消息行同一个 P0：
    // 修复后写路径的台账行已是**逐回合增量**，无标记时读侧会当累计快照再差一遍
    // （合成序列实测 −42.9%，且立刻固化）。
    const postFixRows = [
      { turnId: 11, input: 90_000, output: 2_000_000, cached: 0, calls: 4, usageRepaired: true as const, byModel: [{ model: 'a', inputTokens: 90_000, outputTokens: 2_000_000, calls: 4 }] },
    ];
    const baselines = [
      cumulativeRowView(9, 50_000_000, 900_000, [{ model: 'a', inputTokens: 50_000_000, outputTokens: 900_000 }], false),
    ];
    const fixed = diffLedgerRows(postFixRows, baselines);
    expect(fixed[0]!.input).toBe(90_000); // 原样
    expect(fixed[0]!.output).toBe(2_000_000);
  });

  it('无标记的旧台账行（累计口径）仍照常差分 —— 历史兼容', () => {
    const legacy = [
      { turnId: 10, input: 50_500_000, output: 950_000, cached: 0, calls: 5, byModel: [{ model: 'a', inputTokens: 50_500_000, outputTokens: 950_000 }] },
    ];
    const baselines = [
      cumulativeRowView(9, 50_000_000, 900_000, [{ model: 'a', inputTokens: 50_000_000, outputTokens: 900_000 }], false),
    ];
    expect(diffLedgerRows(legacy, baselines)[0]!.input).toBe(500_000);
  });
});
