/**
 * Goal 目标文本/展示标题清洗纯函数测试（桌面 + 移动端唯一真源）。
 *
 * 迁移取证（梯队 1）：本模块此前在移动端有字节级同构副本 mobile/src/services/goal.ts，
 * 收敛前先以「特征化边界表」在两侧实现上跑出完全一致的输出（含 3000 组模糊对拍），
 * 再删除副本 —— 因此下表既是行为锁，也是双端等价的历史证据。
 * 边界覆盖：中英、空串/空白、CRLF、未闭合标记、保底分支、超长输入、null/undefined。
 */
import { describe, expect, it } from 'vitest';

import { cleanGoalObjective, formatGoalDuration, sanitizeGoalSystemMessage } from './goal';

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

const LONG_A = 'A'.repeat(10_000);
const LONG_B = 'B'.repeat(5_000);
const LONG_C = 'C'.repeat(5_000);

/** 特征化边界表：输入 → 逐字节期望输出（两侧实现实测一致后固化）。 */
const CLEAN_CASES: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
  ['纯英文目标', 'Fix the login bug', 'Fix the login bug'],
  ['emoji 目标', '🎯 目标 🚀 完成 ✅', '🎯 目标 🚀 完成 ✅'],
  ['空白串退化为空串', '   ', ''],
  ['目标前后多余换行被 trim', '\n\n目标文本\n\n', '目标文本'],
  ['CRLF 追加 [图片]', '目标文本\r\n[图片] C:\\a\\b.png', '目标文本'],
  ['换行追加 [附件]', '目标文本\n[附件] C:\\a\\b.docx', '目标文本'],
  ['英文 image/attachment 混合标记', 'Fix bug\n[image] /tmp/a.png\n[attachment] /tmp/b.txt', 'Fix bug'],
  ['英文转写块（Image）', 'Read spec\n\n【Image 1（shot.png）】\nvisual text', 'Read spec'],
  ['纯附件标记（保底不返空）', '[附件]', '[附件]'],
  ['未闭合视觉块整段剥离', '目标文本\n【附件 1（未闭合', '目标文本'],
  ['畸形标记原样保留', '目标文本 【图片abc】 保留', '目标文本 【图片abc】 保留'],
  ['同行标记后文本一并截断（既有行为）', '修复 [图片] 上传按钮', '修复'],
  ['英文同形文本 (Image) 不受影响', 'Fix bug (Image) now', 'Fix bug (Image) now'],
  ['超长文本 + 尾随图片路径', `${LONG_A}\n[图片] C:\\x.png`, LONG_A],
  ['超长文本 + 转写块', `${LONG_B}\n【附件 1（f.pdf，已自动提取文本）】\n${LONG_C}`, LONG_B],
];

for (const [name, input, expected] of CLEAN_CASES) {
  it(`cleanGoalObjective 特征化：${name}`, () => {
    expect(cleanGoalObjective(input)).toBe(expected);
  });
}

it('cleanGoalObjective 特征化：null / undefined / 非字符串入参退化为空串', () => {
  expect(cleanGoalObjective(null as unknown as string)).toBe('');
  expect(cleanGoalObjective(undefined as unknown as string)).toBe('');
  expect(cleanGoalObjective(0 as unknown as string)).toBe('');
  expect(cleanGoalObjective(false as unknown as string)).toBe('');
});

const SANITIZE_CASES: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
  ['中文弯引号公告', '🎯 Goal“目标[图片] C:\\a.png”执行完成 · 用时 1 分', '🎯 Goal“目标”执行完成 · 用时 1 分'],
  ['中文方引号公告（无附件）', '🎯 Goal「目标」执行完成 · 用时 1 分', '🎯 Goal「目标」执行完成 · 用时 1 分'],
  ['空串原样返回', '', ''],
  ['有 🎯 无 Goal 原样返回', '🎯 完成', '🎯 完成'],
  ['有 Goal 无 🎯 原样返回', 'Goal completed', 'Goal completed'],
  ['未带引号的普通公告原样返回', 'Goal "x" completed · took 1s', 'Goal "x" completed · took 1s'],
  // 既有行为：标题内出现 [图片] 标记时按「标记���截断」清洗（两端一致，本次迁移不改）
  ['标题内含图片标记（既有截断行为）', '🎯 Goal「看图 [图片] C:\\x.png 再说」执行完成 · 用时 2 分', '🎯 Goal「看图」执行完成 · 用时 2 分'],
];

for (const [name, input, expected] of SANITIZE_CASES) {
  it(`sanitizeGoalSystemMessage 特征化：${name}`, () => {
    expect(sanitizeGoalSystemMessage(input)).toBe(expected);
  });
}

it('sanitizeGoalSystemMessage 特征化：null / undefined 原样返回', () => {
  expect(sanitizeGoalSystemMessage(null as unknown as string)).toBe(null);
  expect(sanitizeGoalSystemMessage(undefined as unknown as string)).toBe(undefined);
});

describe('formatGoalDuration / sanitizeGoalSystemMessage 边界', () => {
  it('用时格式化中英双口径：<1 分钟 / 整分 / 分+秒 / 负值归零', () => {
    expect(formatGoalDuration(5, 'zh')).toBe('5 秒');
    expect(formatGoalDuration(60, 'zh')).toBe('1 分钟');
    expect(formatGoalDuration(65, 'en')).toBe('1m 5s');
    expect(formatGoalDuration(120, 'en')).toBe('2m');
    expect(formatGoalDuration(-3, 'zh')).toBe('0 秒');
  });

  it('不含完成公告特征的系统文案原样返回', () => {
    expect(sanitizeGoalSystemMessage('普通系统公告：已切换引擎')).toBe('普通系统公告：已切换引擎');
  });
});
