import { describe, expect, it } from 'vitest';

import { parseShellBackgroundReceipt, resolveShellBackgroundState } from './shellBackground';

describe('parseShellBackgroundReceipt', () => {
  it('提取 Antigravity 后台回执的短任务号并剥离 Created At / UUID / Task Description 复读', () => {
    const raw = [
      'Created At: 2026-11-14T23:25:33+08:00',
      'Tool is running as a background task with task id: 476f1918-7ff2-408a-95e7-8f9f285282c6/task-221',
      'Task Description: echo "=== tsc',
      'node/web/mobile/tests ==="',
      'npx tsc --noEmit -p tsconfig.node.json && \\',
      'npm run typecheck:tests',
    ].join('\n');

    const parsed = parseShellBackgroundReceipt(raw);
    expect(parsed.isReceipt).toBe(true);
    expect(parsed.taskId).toBe('476f1918-7ff2-408a-95e7-8f9f285282c6/task-221');
    expect(parsed.shortTaskId).toBe('task-221');
    expect(parsed.descriptionCommand).toContain('npx tsc --noEmit -p tsconfig.node.json');
    expect(parsed.outputText).toBeUndefined();
  });

  it('同时携带 Task logs are available at 时提取并剥离 file:// 前缀（含首行与尾行形态）', () => {
    const posix = parseShellBackgroundReceipt(
      'Tool is running as a background task with task id: session-new/task-143\nTask logs are available at: file:///tmp/task-143.log',
    );
    expect(posix).toEqual({
      isReceipt: true,
      taskId: 'session-new/task-143',
      shortTaskId: 'task-143',
      logPath: '/tmp/task-143.log',
    });

    const winTrailing = parseShellBackgroundReceipt(
      'Created At: 2026-11-14T23:25:33+08:00\nTool is running as a background task with task id: s1/task-9\nTask Description: npm test\necho done\nTask logs are available at: file:///D:/logs/task-9.log',
    );
    expect(winTrailing).toEqual({
      isReceipt: true,
      taskId: 's1/task-9',
      shortTaskId: 'task-9',
      logPath: 'D:/logs/task-9.log',
      descriptionCommand: 'npm test\necho done',
    });
  });

  it('识别 Claude 原始后台回执与已归一化提示文案', () => {
    expect(
      parseShellBackgroundReceipt(
        'Command running in background with ID: b1. Output is being written to: /tmp/b1.log',
      ),
    ).toEqual({
      isReceipt: true,
      taskId: 'b1',
      shortTaskId: 'b1',
      logPath: '/tmp/b1.log',
    });

    expect(parseShellBackgroundReceipt('Command running in background')).toEqual({
      isReceipt: true,
    });

    expect(parseShellBackgroundReceipt('已在后台运行，完成后自动汇报…')).toEqual({
      isReceipt: true,
    });
  });

  it('普通命令输出与已完成输出（含正文偶发命中关键字）绝不误判为回执', () => {
    const finished =
      'Created At: 2026-11-14T21:50:50+08:00\nCompleted At: 2026-11-14T21:50:57+08:00\nCommand exited with code 0.\n\nCommand output:\n954: Tool is running as a background task with task id: sess/task-1';
    expect(parseShellBackgroundReceipt(finished)).toEqual({
      isReceipt: false,
      outputText: finished,
    });

    expect(parseShellBackgroundReceipt(undefined)).toEqual({ isReceipt: false });
    expect(parseShellBackgroundReceipt('   ')).toEqual({ isReceipt: false });
  });
});

describe('resolveShellBackgroundState', () => {
  it('进行中带 background 标启用后台任务卡；结束后清标不留痕；receipt 终态保留已派发标识', () => {
    expect(resolveShellBackgroundState({ active: true, background: true })).toEqual({
      isBgRunning: true,
      isDispatched: false,
      isBgCard: true,
    });
    expect(resolveShellBackgroundState({ active: false, background: true })).toEqual({
      isBgRunning: false,
      isDispatched: false,
      isBgCard: false,
    });
    expect(resolveShellBackgroundState({ active: false, background: false, receipt: true })).toEqual({
      isBgRunning: false,
      isDispatched: true,
      isBgCard: true,
    });
    expect(resolveShellBackgroundState({ active: true, background: false, receipt: false })).toEqual({
      isBgRunning: false,
      isDispatched: false,
      isBgCard: false,
    });
  });

  it('重启兜底收尾保留后台卡形态，但不再标为运行中', () => {
    expect(resolveShellBackgroundState({ active: true, background: true, fallbackSettled: true })).toEqual({
      isBgRunning: false,
      isDispatched: false,
      isBgCard: true,
    });
  });
});
