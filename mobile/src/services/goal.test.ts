import { describe, expect, it } from 'vitest';
import { cleanGoalObjective, sanitizeGoalSystemMessage } from './goal';

describe('mobile cleanGoalObjective', () => {
  it('纯文本目标保持原样', () => {
    expect(cleanGoalObjective('修复首页崩溃问题')).toBe('修复首页崩溃问题');
    expect(cleanGoalObjective('优化性能并重构代码')).toBe('优化性能并重构代码');
  });

  it('剥离换行追加的 [图片] 路径', () => {
    const raw =
      '手机端首页，这里应该显示的是还是项目名称，而不是分支名。\n[图片] C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\remote-attachments\\9e2e949e-be30-4eaa-bbf9-26581b399d2b\\41ae814c-d102-4591-8532-2afa307bf982.jpg';
    expect(cleanGoalObjective(raw)).toBe('手机端首页，这里应该显示的是还是项目名称，而不是分支名。');
  });

  it('剥离同行紧随的 [图片] 路径', () => {
    const raw =
      '手机端首页，这里应该显示的是还是项目名称，而不是分支名。[图片] C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\remote-attachments\\41ae814c.jpg';
    expect(cleanGoalObjective(raw)).toBe('手机端首页，这里应该显示的是还是项目名称，而不是分支名。');
  });
});

describe('mobile sanitizeGoalSystemMessage', () => {
  it('格式化中文 Goal 完成公告', () => {
    const raw =
      '🎯 Goal「手机端首页，这里应该显示的是还是项目名称，而不是分支名。[图片] C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\remote-attachments\\9e2e949e-be30-4eaa-bbf9-26581b399d2b\\41ae814c-d102-4591-8532-2afa307bf982.jpg」执行完成 · 用时 14 分 5 秒';
    expect(sanitizeGoalSystemMessage(raw)).toBe(
      '🎯 Goal「手机端首页，这里应该显示的是还是项目名称，而不是分支名。」执行完成 · 用时 14 分 5 秒',
    );
  });

  it('非 Goal 完成公告原样保留', () => {
    expect(sanitizeGoalSystemMessage('普通系统通知')).toBe('普通系统通知');
  });
});
