import { describe, expect, it } from 'vitest';
import { buildConditionedPrompt, detectVisionQuery } from './visionQuery';

describe('detectVisionQuery', () => {
  it('中文关键词命中', () => {
    expect(detectVisionQuery('这个按钮什么颜色').classes).toContain('color');
    expect(detectVisionQuery('两个元素间距多少').classes).toContain('distance');
    expect(detectVisionQuery('文字是否居中').classes).toContain('alignment');
    expect(detectVisionQuery('页面布局怎么样').classes).toContain('layout');
  });

  it('英文关键词命中（大小写不敏感）', () => {
    expect(detectVisionQuery('what is the RGB').classes).toContain('color');
    expect(detectVisionQuery('the gap between items').classes).toContain('distance');
    expect(detectVisionQuery('Align the text').classes).toContain('alignment');
  });

  it('多类命中按稳定序去重', () => {
    const hint = detectVisionQuery('这个按钮的颜色和间距');
    expect(hint.classes).toEqual(['color', 'distance']);
  });

  it('空/非串/无命中返回空', () => {
    expect(detectVisionQuery('').classes).toEqual([]);
    expect(detectVisionQuery('你好，请总结这段文字').classes).toEqual([]);
  });

  it('永不抛错（非串输入）', () => {
    expect(() => detectVisionQuery(undefined as unknown as string)).not.toThrow();
    expect(() => detectVisionQuery(123 as unknown as string)).not.toThrow();
  });
});

describe('buildConditionedPrompt', () => {
  it('命中时含量化指令 + 用户问题 + 原 prompt', () => {
    const base = '请描述这张图片。';
    const out = buildConditionedPrompt(base, '这个按钮什么颜色');
    expect(out).toContain('【量化转写指令】');
    expect(out).toContain('HEX');
    expect(out).toContain('【用户问题】这个按钮什么颜色');
    expect(out).toContain(base);
  });

  it('含「只转写不解答」角色约束（用户问题仅作上下文）', () => {
    const base = '请描述这张图片。';
    const out = buildConditionedPrompt(base, '这个按钮什么颜色');
    expect(out).toContain('你是图片转写器，不是问答助手');
    expect(out).toContain('禁止回答、解释或尝试解决它');
  });

  it('未命中时返回原样', () => {
    const base = '请描述这张图片。';
    expect(buildConditionedPrompt(base, '你好')).toBe(base);
  });
});
