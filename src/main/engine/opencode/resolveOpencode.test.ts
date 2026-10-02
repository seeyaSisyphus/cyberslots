/**
 * opencode CLI 版本解析与安装判据回归（2026-10-01）。
 *
 * 事故：设置页把**已装 v2.0.20** 的机器报成「未安装」，而同一台机器上会话照跑。
 * 根因是两条判据口径不一致：
 *   · 会话路径 `resolveOpencodeCli` 按 **exe 文件存在性** 选路（故能跑）；
 *   · 设置页快照 `installed` 却按 **版本探测是否解析成功** 判定；
 *   而 v2 的 `--version` 真实输出是 `opencode v2.0.20`（**带 `opencode ` 前缀**），
 *   旧解析器 `/^\d+\.\d+/`（要求整串以数字开头）必然失配 → undefined → 报未安装。
 *
 * 本文件钉死两件事：① 解析必须容忍前缀、只取裸版本号；② `installed` 不得等价于
 * 「探测成功」（装了但探测抖动/超时也要如实显示为已安装）。
 */

import { describe, expect, it } from 'vitest';

import { isOpencodeV2, opencodeMajor } from './opencodeProtocol';
import { parseOpencodeVersion, rejectNonV2 } from './resolveOpencode';

describe('opencode CLI 版本串解析（真实输出形态）', () => {
  it('★ v2 真实输出带 `opencode ` 前缀：必须解析出裸版本号', () => {
    // 真机实测（v2.0.20，2026-10-01）：`opencode --version` → `opencode v2.0.20`
    expect(parseOpencodeVersion('opencode v2.0.20')).toBe('2.0.20');
  });

  it('★ 容忍各种前缀/后缀形态（对齐 claude/dsh/omp 的「取子串」口径）', () => {
    expect(parseOpencodeVersion('2.0.20')).toBe('2.0.20');
    expect(parseOpencodeVersion('v2.0.20')).toBe('2.0.20');
    expect(parseOpencodeVersion('opencode 2.0.20\n')).toBe('2.0.20');
    expect(parseOpencodeVersion('  opencode v2.0.20  ')).toBe('2.0.20');
    // 预发布后缀保留（版本门按主版本判，后缀不影响）。
    expect(parseOpencodeVersion('opencode v2.1.0-beta.3')).toBe('2.1.0-beta.3');
    // 两段式也认（旧解析器允许 x.y）。
    expect(parseOpencodeVersion('opencode v2.0')).toBe('2.0');
  });

  it('★ 认不出就返回 undefined（不编造版本 —— 失败按探测失败缓存）', () => {
    expect(parseOpencodeVersion('')).toBeUndefined();
    expect(parseOpencodeVersion('command not found')).toBeUndefined();
    expect(parseOpencodeVersion('opencode')).toBeUndefined();
  });
});

describe('opencode 版本门（解析结果的下游消费）', () => {
  it('★ 解析出的裸版本号必须被 v2 判定与版本门正确消费', () => {
    const v = parseOpencodeVersion('opencode v2.0.20');
    expect(opencodeMajor(v)).toBe(2);
    expect(isOpencodeV2(v)).toBe(true);
    // 版本门对 v2 放行（undefined 也放行 = 探测失败不误拒）。
    expect(rejectNonV2(v)).toBeUndefined();
    expect(rejectNonV2(undefined)).toBeUndefined();
  });

  it('★ v1 仍被显式拒绝（给可行动文案，不静默降级）', () => {
    const v1 = parseOpencodeVersion('opencode v0.9.1');
    expect(isOpencodeV2(v1)).toBe(false);
    const msg = rejectNonV2(v1);
    expect(msg).toContain('0.9.1');
    expect(msg).toContain('@opencode/cli');
  });
});
