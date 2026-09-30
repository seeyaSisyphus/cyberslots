import { describe, expect, it } from 'vitest';

import { contextOverflowSignature, isContextOverflow, isLegacyContextOverflowNote } from './contextWindowNotice';

describe('isContextOverflow（状态判据）', () => {
  it('严格超出才为真（恰好贴满不算）', () => {
    expect(isContextOverflow(571_000, 200_000)).toBe(true);
    expect(isContextOverflow(200_001, 200_000)).toBe(true);
    expect(isContextOverflow(200_000, 200_000)).toBe(false); // 贴满仍可发送
    expect(isContextOverflow(100_000, 200_000)).toBe(false);
  });

  it('窗口未知/非法一律 false（不猜）', () => {
    expect(isContextOverflow(100_000, 0)).toBe(false);
    expect(isContextOverflow(100_000, undefined)).toBe(false);
    expect(isContextOverflow(undefined, 200_000)).toBe(false);
    expect(isContextOverflow(100_000, null)).toBe(false);
    expect(isContextOverflow(Number.NaN, 200_000)).toBe(false);
    expect(isContextOverflow(100_000, Number.NaN)).toBe(false);
  });

  it('★ 切回大窗口即不再超窗（换回大模型后行条必须消失 —— 本重构的核心动机）', () => {
    // 同一份占用：小窗口超窗、大窗口不超 —— 状态随模型切换即时翻转。
    const used = 571_000;
    expect(isContextOverflow(used, 200_000)).toBe(true);
    expect(isContextOverflow(used, 1_000_000)).toBe(false);
  });
});

describe('contextOverflowSignature（关闭记忆键）', () => {
  // 形态断言（钉死两个契约常量：桶宽 10k 与窗口取精确值）—— 只写相对断言时，
  // 把桶改成 20k、或把窗口也分桶（丢掉「换窗即新状态」），相对断言仍会全绿。
  it('★ 签名形态钉死：窗口取精确值 + 占用按 10k 桶', () => {
    expect(contextOverflowSignature(571_000, 200_000)).toBe('200000:57');
    expect(contextOverflowSignature(579_999, 200_000)).toBe('200000:57'); // 桶内不跨
    expect(contextOverflowSignature(580_000, 200_000)).toBe('200000:58'); // 跨桶
    // 窗口精确值：同窗口值域内换窗（200k → 205k）必须产生不同签名。
    expect(contextOverflowSignature(571_000, 205_000)).not.toBe(contextOverflowSignature(571_000, 200_000));
  });

  it('同窗口同占用桶 → 签名稳定（流式期小幅增长不复活已关闭行条）', () => {
    expect(contextOverflowSignature(571_000, 200_000)).toBe(contextOverflowSignature(579_999, 200_000));
  });

  it('占用跨 10k 桶 → 签名变化（情况明显变糟时重新提示）', () => {
    expect(contextOverflowSignature(571_000, 200_000)).not.toBe(contextOverflowSignature(581_000, 200_000));
  });

  it('窗口变化（换模型）→ 签名变化', () => {
    expect(contextOverflowSignature(571_000, 200_000)).not.toBe(contextOverflowSignature(571_000, 128_000));
  });
});

describe('isLegacyContextOverflowNote（加载期剥离判据）', () => {
  it('命中中英两种历史公告前缀（含前导空白）', () => {
    expect(isLegacyContextOverflowNote('⚠ 当前上下文占用 571k 已超过新模型窗口 200k，继续使用可能报错，建议先压缩。')).toBe(true);
    expect(isLegacyContextOverflowNote('\n  ⚠ 当前上下文占用 195k 已超过新模型窗口 128k')).toBe(true);
    expect(isLegacyContextOverflowNote('⚠ Current context (300k) exceeds the new model window (200k) — compact before continuing.')).toBe(true);
  });

  it('不误伤正常系统公告与本程序其它文案', () => {
    expect(isLegacyContextOverflowNote('后台任务已完成：跑测试')).toBe(false);
    expect(isLegacyContextOverflowNote('🔀 上下文已用 92%，已自动切换模型：k3-256k → k3（能力一致，任务继续）')).toBe(false);
    expect(isLegacyContextOverflowNote('⚠️ 影子 git（改动回退底座）已对本工作区停用：x')).toBe(false);
    expect(isLegacyContextOverflowNote('')).toBe(false);
  });

  it('只匹配**开头**：正文里引用过这段话的普通消息不被剥离', () => {
    expect(isLegacyContextOverflowNote('问题排查：为什么会出现 ⚠ 当前上下文占用 571k 已超过新模型窗口 这条？')).toBe(false);
  });
});
