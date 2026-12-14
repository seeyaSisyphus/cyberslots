/**
 * questionPin 单测 —— 吸顶提问胶囊判据的回归护栏。
 *
 * 钉住的正是判据分叉过的那两条（见 questionPin.ts 头注）：
 *  1. 纯图片（无文字）提问也算一问 —— 否则胶囊越过它钉住上一条文字提问；
 *  2. 赛马结果汇报不是提问 —— 否则桌面端会钉住它并跳错位置。
 * 另覆盖两端各自的「带图」字段（桌面 attachments / 手机 imageCount）。
 */

import { describe, expect, it } from 'vitest';

import {
  formatPinnedQuestionDocuments,
  formatPinnedQuestionSelections,
  isPinnableQuestion,
} from './questionPin';

describe('isPinnableQuestion — 提问判据（双端同源）', () => {
  it('非 user 消息一律不算：text / tool / system', () => {
    expect(isPinnableQuestion({ kind: 'text', text: '你好' })).toBe(false);
    expect(isPinnableQuestion({ kind: 'tool', text: 'ls' })).toBe(false);
    expect(isPinnableQuestion({ kind: 'system', text: '系统公告' })).toBe(false);
    expect(isPinnableQuestion({})).toBe(false);
  });

  it('有正文的 user 提问算一问（两端共有形态）', () => {
    expect(isPinnableQuestion({ kind: 'user', text: '帮我看看这个 bug' })).toBe(true);
  });

  it('纯空白正文不算：只有空格的 user 消息不得成为钉点', () => {
    expect(isPinnableQuestion({ kind: 'user', text: '   \n\t ' })).toBe(false);
    expect(isPinnableQuestion({ kind: 'user', text: '' })).toBe(false);
    expect(isPinnableQuestion({ kind: 'user' })).toBe(false);
  });

  it('手机端纯图片提问（imageCount）算一问 —— 判据分叉点 1', () => {
    expect(isPinnableQuestion({ kind: 'user', text: '', imageCount: 2 })).toBe(true);
    expect(isPinnableQuestion({ kind: 'user', imageCount: 1 })).toBe(true);
    expect(isPinnableQuestion({ kind: 'user', text: '   ', imageCount: 1 })).toBe(true);
  });

  it('桌面端纯图片提问（attachments）算一问 —— 同一分叉点的桌面形态', () => {
    expect(isPinnableQuestion({ kind: 'user', text: '', attachments: ['data:image/png;base64,x'] })).toBe(true);
    expect(isPinnableQuestion({ kind: 'user', attachments: ['a.png', 'b.png'] })).toBe(true);
    // 空 attachments 不算带图
    expect(isPinnableQuestion({ kind: 'user', text: '', attachments: [] })).toBe(false);
  });

  it('赛马结果汇报不算提问 —— 判据分叉点 2（桌面端曾钉住它并跳错位置）', () => {
    expect(
      isPinnableQuestion({ kind: 'user', text: '# 赛马最终方案', raceResult: { raceId: 'r1' } }),
    ).toBe(false);
    // 即使同时带正文/带图也不改变结论：它不是用户提问。
    expect(isPinnableQuestion({ kind: 'user', text: '汇报', imageCount: 1, raceResult: { raceId: 'r1' } })).toBe(false);
  });

  it('空正文纯批注（selections）也算提问且可提炼可读摘要', () => {
    const ann = { id: 'a1', kind: 'annotation', instruction: '把按钮改圆角', url: 'http://localhost:5173' };
    expect(isPinnableQuestion({ kind: 'user', text: '', selections: [ann] })).toBe(true);
    expect(formatPinnedQuestionSelections([ann])).toBe('🔖 把按钮改圆角');
    expect(formatPinnedQuestionSelections([ann, { ...ann, id: 'a2', instruction: '第二条' }])).toBe('🔖 把按钮改圆角 (+1)');
  });

  it('严格回传信封 <session_link_return> 不作为用户提问吸顶', () => {
    expect(
      isPinnableQuestion({
        kind: 'user',
        text: '<session_link_return link_id="sl_1" from_session="B" from_title="Worker">\nDone.\n</session_link_return>\n\n上述已委派的对话任务已完成并自动回传结果。请审阅结论并继续当前任务。',
      }),
    ).toBe(false);
    // 普通提问里仅提及标签字样时保持吸顶
    expect(
      isPinnableQuestion({
        kind: 'user',
        text: '为什么消息里之前出现了 <session_link_return>？',
      }),
    ).toBe(true);
  });

  it('纯文档提问（documentCount / documentNames）算一问并提炼胶囊摘要', () => {
    expect(isPinnableQuestion({ kind: 'user', text: '', documentCount: 1 })).toBe(true);
    expect(isPinnableQuestion({ kind: 'user', text: '   ', documentNames: ['spec.pdf'] })).toBe(true);
    expect(isPinnableQuestion({ kind: 'user', text: '', documentCount: 0, documentNames: [] })).toBe(false);

    expect(formatPinnedQuestionDocuments(['spec.pdf'], 1, '[文档]')).toBe('[文档] spec.pdf');
    expect(formatPinnedQuestionDocuments(['a.pdf', 'b.md'], 2, '[文档]')).toBe('[文档] a.pdf, b.md');
    expect(formatPinnedQuestionDocuments([], 2, '[文档]')).toBe('[文档]');
    expect(formatPinnedQuestionDocuments(['spec.pdf'])).toBe('spec.pdf');
    expect(formatPinnedQuestionDocuments([], 0, '[文档]')).toBe('');
  });
});
