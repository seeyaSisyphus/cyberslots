import { describe, expect, it } from 'vitest';
import { cleanGoalObjective, sanitizeGoalSystemMessage } from './goal';

describe('cleanGoalObjective', () => {
  it('纯文本目标保持原样', () => {
    expect(cleanGoalObjective('修复首页崩溃问题')).toBe('修复首页崩溃问题');
    expect(cleanGoalObjective('优化性能并重构代码')).toBe('优化性能并重构代码');
    expect(cleanGoalObjective('修复 [Bug] 按钮在 (Windows) 下点击无效的问题')).toBe(
      '修复 [Bug] 按钮在 (Windows) 下点击无效的问题',
    );
  });

  it('剥离换行追加的 [图片] 路径', () => {
    const raw =
      '手机端首页，这里应该显示的是还是项目名称，而不是分支名。\n[图片] C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\remote-attachments\\9e2e949e-be30-4eaa-bbf9-26581b399d2b\\41ae814c-d102-4591-8532-2afa307bf982.jpg';
    expect(cleanGoalObjective(raw)).toBe('手机端首页，这里应该显示的是还是项目名称，而不是分支名。');
  });

  it('剥离同行末尾紧随的 [图片] 路径', () => {
    const raw =
      '手机端首页，这里应该显示的是还是项目名称，而不是分支名。[图片] C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\remote-attachments\\41ae814c.jpg';
    expect(cleanGoalObjective(raw)).toBe('手机端首页，这里应该显示的是还是项目名称，而不是分支名。');
  });

  it('剥离多张图片与附件路径', () => {
    const raw = '优化登录页面\n[图片] D:\\test\\a.png\n[图片] D:\\test\\b.png\n[附件] D:\\test\\c.docx';
    expect(cleanGoalObjective(raw)).toBe('优化登录页面');
  });

  it('剥离英文 [image] 与 [attachment] 标记', () => {
    const raw = 'Fix login bug\n[image] /tmp/screenshot.png\n[attachment] /tmp/log.txt';
    expect(cleanGoalObjective(raw)).toBe('Fix login bug');
  });

  it('剥离视觉转写内容与失败提示', () => {
    const raw =
      '实现根据设计图布局\n\n【图片 1（design.png，已由视觉模型转写）】\n这是一个蓝色的登录框...\n\n[提示：0 张图片转写失败]';
    expect(cleanGoalObjective(raw)).toBe('实现根据设计图布局');
  });

  it('剥离文档自动提取文本正文', () => {
    const raw = '阅读需求文档并重构\n\n【附件 1（spec.docx，已自动提取文本）】\n需求规格说明书全文...';
    expect(cleanGoalObjective(raw)).toBe('阅读需求文档并重构');
  });

  it('剥离超时降级提示', () => {
    const raw = '检查附件内容\n\n[提示：图片 photo.png 视觉转写等待超时，已降级移除]';
    expect(cleanGoalObjective(raw)).toBe('检查附件内容');
  });

  it('空串与保底处理', () => {
    expect(cleanGoalObjective('')).toBe('');
    // 若完全由图片路径构成，保底不返回空串
    const onlyImg = '[图片] C:\\foo.png';
    expect(cleanGoalObjective(onlyImg)).toBe(onlyImg);
  });
});

describe('sanitizeGoalSystemMessage', () => {
  it('格式化中文 Goal 完成公告', () => {
    const raw =
      '🎯 Goal「手机端首页，这里应该显示的是还是项目名称，而不是分支名。[图片] C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\remote-attachments\\9e2e949e-be30-4eaa-bbf9-26581b399d2b\\41ae814c-d102-4591-8532-2afa307bf982.jpg」执行完成 · 用时 14 分 5 秒';
    expect(sanitizeGoalSystemMessage(raw)).toBe(
      '🎯 Goal「手机端首页，这里应该显示的是还是项目名称，而不是分支名。」执行完成 · 用时 14 分 5 秒',
    );
  });

  it('格式化英文 Goal 完成公告', () => {
    const raw = '🎯 Goal "Fix UI layout\n[image] /tmp/test.png" completed · took 2m 30s';
    expect(sanitizeGoalSystemMessage(raw)).toBe('🎯 Goal "Fix UI layout" completed · took 2m 30s');
  });

  it('非 Goal 完成公告的原样保留', () => {
    expect(sanitizeGoalSystemMessage('⇄ 切换引擎为 kimi')).toBe('⇄ 切换引擎为 kimi');
    expect(sanitizeGoalSystemMessage('普通系统通知')).toBe('普通系统通知');
  });
});
