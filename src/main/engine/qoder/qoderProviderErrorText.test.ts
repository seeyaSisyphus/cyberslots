/**
 * qodercli provider 错误正文的识别与剥离（见 `qoderProviderErrorText.ts` 文件头）。
 *
 * 反例自检：
 *  · 把 `stripLeadingProviderErrorBlocks` 的循环去掉（只剥一次）→ 「多段错误块」必红；
 *  · 把 `isQoderProviderErrorText` 的 `p.startsWith(t)`（分片前缀）去掉
 *    → 「错误块被切成几片时每片都认得出」必红（适配器就不会缓冲，错误正文漏进 transcript）。
 */
import { describe, expect, it } from 'vitest';

import { isQoderProviderErrorText, stripLeadingProviderErrorBlocks } from './qoderProviderErrorText';

const USAGE_LIMIT =
  "[Error] You've reached your usage limit for this period. [Upgrade Now](https://qoder.example/upgrade)";

describe('isQoderProviderErrorText · 完整形态与分片', () => {
  it('完整错误正文：认得出来', () => {
    expect(isQoderProviderErrorText(USAGE_LIMIT)).toBe(true);
  });

  it('★ 分片（错误块被流切碎）：每一片都要认得出来，否则适配器不会缓冲', () => {
    expect(isQoderProviderErrorText('[Error] You')).toBe(true);
    expect(isQoderProviderErrorText("[Error] You've reached your")).toBe(true);
    expect(isQoderProviderErrorText('Chat Completions 流内')).toBe(true);
  });

  it('普通正文：不认（不能把正常回答也缓冲起来）', () => {
    expect(isQoderProviderErrorText('这是正常回答')).toBe(false);
    expect(isQoderProviderErrorText('The quick brown fox')).toBe(false);
    expect(isQoderProviderErrorText('')).toBe(false);
    expect(isQoderProviderErrorText('   ')).toBe(false);
  });

  it('带前导空白/换行也算（chunk 常带缩进）', () => {
    expect(isQoderProviderErrorText('  \n  [Error] Internal server error')).toBe(true);
  });
});

describe('stripLeadingProviderErrorBlocks · 只剥开头、不吞正文', () => {
  it('纯错误块 → 空串（错误回合据此判定「没有真实正文」）', () => {
    expect(stripLeadingProviderErrorBlocks(USAGE_LIMIT)).toBe('');
  });

  it('★ 错误块 + 真实正文同帧：只留正文（这是最容易写错的一条）', () => {
    expect(stripLeadingProviderErrorBlocks(`${USAGE_LIMIT}\n这是真实回答第一行`)).toBe('这是真实回答第一行');
  });

  it('★ 多段错误块叠加：全部剥掉（只剥一次的实现在这里会红）', () => {
    const two = `[Error] Internal server error. Report Issue (input /feedback)\n[Error] Sorry, something went wrong. Please try again.\n真答案`;
    expect(stripLeadingProviderErrorBlocks(two)).toBe('真答案');
  });

  it('hub 排队错误（Chat Completions 流内错误）：整行剥掉', () => {
    expect(
      stripLeadingProviderErrorBlocks('[Error] Chat Completions 流内错误: upstream queue busy for this model; retry in 300s'),
    ).toBe('');
  });

  it('★ 以 [Error] 开头但不是已知块：原样保留（不误吞）', () => {
    const unknown = '[Error] something we have never seen before';
    expect(stripLeadingProviderErrorBlocks(unknown)).toBe(unknown);
  });

  it('正文中间的 [Error] 块不动（只剥开头）', () => {
    const text = `第一行正常\n${USAGE_LIMIT}`;
    expect(stripLeadingProviderErrorBlocks(text)).toBe(text);
  });

  it('★ 已知取舍：真实回答恰好以错误句式开头会被吞掉（当前行为，改动须同步文件头）', () => {
    // 用户在问这句话时，整段会被当成错误块 → 适配器缓冲后在收尾丢弃。
    // 这是「宁可吞掉极个别正常回答，也不把错误正文写进 transcript」的取舍，不是疏漏。
    expect(stripLeadingProviderErrorBlocks('Chat Completions 流内错误是什么意思？')).toBe('');
  });
});
