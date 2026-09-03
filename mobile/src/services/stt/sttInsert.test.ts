import { describe, expect, it } from 'vitest';
import { spliceVoiceText } from './sttInsert';

describe('spliceVoiceText 光标与选区插入算法', () => {
  it('原文本为空时，直接返回语音内容，光标位于末尾', () => {
    const res = spliceVoiceText('', null, '你好世界');
    expect(res.text).toBe('你好世界');
    expect(res.cursor).toBe(4);
  });

  it('语音内容为空时，保持原文本不变', () => {
    const res = spliceVoiceText('已有文字', { start: 2, end: 2 }, '   ');
    expect(res.text).toBe('已有文字');
    expect(res.cursor).toBe(2);
  });

  it('光标在末尾追加时，若前缀非空白，自动补充空格（保持旧兼容性）', () => {
    const res1 = spliceVoiceText('已有内容', { start: 4, end: 4 }, '追加内容');
    expect(res1.text).toBe('已有内容 追加内容');
    expect(res1.cursor).toBe(9);

    const res2 = spliceVoiceText('已有内容 ', { start: 5, end: 5 }, '追加内容');
    expect(res2.text).toBe('已有内容 追加内容');
    expect(res2.cursor).toBe(9);
  });

  it('光标在开头前插中文，不应产生多余空格', () => {
    const res = spliceVoiceText('世界你好', { start: 0, end: 0 }, '美丽的');
    expect(res.text).toBe('美丽的世界你好');
    expect(res.cursor).toBe(3);
  });

  it('光标在中间插入中文，不应产生任何多余空格', () => {
    const res = spliceVoiceText('你好世界', { start: 2, end: 2 }, '美丽的');
    expect(res.text).toBe('你好美丽的世界');
    expect(res.cursor).toBe(5);
  });

  it('光标在中间插入英文单词，前后均为英文字母时自动补空格防粘连', () => {
    const res = spliceVoiceText('helloworld', { start: 5, end: 5 }, 'brave');
    expect(res.text).toBe('hello brave world');
    expect(res.cursor).toBe(11);
  });

  it('光标在英文词后已有空格时，插入英文词不重复补左空格', () => {
    const res = spliceVoiceText('hello world', { start: 6, end: 6 }, 'brave');
    // after 是 "world"，左侧是 "hello " 已经有空格，右侧是 "world" 补右空格
    expect(res.text).toBe('hello brave world');
    expect(res.cursor).toBe(11);
  });

  it('选区替换：选中文本被语音结果替换', () => {
    const res = spliceVoiceText('hello bad world', { start: 6, end: 9 }, 'good');
    expect(res.text).toBe('hello good world');
    expect(res.cursor).toBe(10);
  });

  it('多行文本中间换行处插入', () => {
    const base = '第一行\n第二行';
    const res = spliceVoiceText(base, { start: 3, end: 3 }, '插入');
    // start 3 正好在第一行后面、\n 前面
    expect(res.text).toBe('第一行插入\n第二行');
    expect(res.cursor).toBe(5);
  });

    // 选区 2~4 为 '丙丁'，替换为中文 '一二三'，不加空格
    const res1 = spliceVoiceText('甲乙丙丁戊', { start: 4, end: 2 }, '一二三');
    expect(res1.text).toBe('甲乙一二三戊');
    expect(res1.cursor).toBe(5);

    // 全选替换
    const res2 = spliceVoiceText('abc', { start: -10, end: 999 }, 'xyz');
    expect(res2.text).toBe('xyz');
    expect(res2.cursor).toBe(3);
});
