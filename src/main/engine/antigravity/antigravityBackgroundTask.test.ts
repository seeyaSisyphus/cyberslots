import { describe, expect, it } from 'vitest';

import { antigravityBackgroundTaskId, parseAntigravityTaskCompletion, parseAntigravityTaskWaitInput } from './antigravityBackgroundTask';

describe('antigravityBackgroundTask', () => {
  it('只从真实后台回执提取 task id，不从 WaitMsBeforeAsync 猜测', () => {
    expect(antigravityBackgroundTaskId('Tool is running as a background task with task id: bf2fce03-86e3-4710-ae68-00662d07724a/task-143\nTask Description: npm run typecheck')).toBe('bf2fce03-86e3-4710-ae68-00662d07724a/task-143');
    expect(antigravityBackgroundTaskId('Command exited with code 0.')).toBeUndefined();
  });

  it('识别真实 task finished 通知并读出失败退出码', () => {
    const taskId = 'd3102918-5cae-46a1-924b-15db540689ad/task-782';
    const text = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-13T01:49:39Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\nCommand exited with code 1.\n\nCommand output:\n...\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravityTaskCompletion(text)).toEqual({
      taskId,
      text: `Task id "${taskId}" finished with result:\nCommand exited with code 1.\n\nCommand output:\n...`,
      output: 'Command exited with code 1.\n\nCommand output:\n...',
      exitCode: 1,
    });
  });

  it('明确等待输入通知只认同一 task 发送者，完成通知不误判为 waiting', () => {
    const taskId = 'session/task-9';
    const waiting = `<SYSTEM_MESSAGE>\n[Message] sender=${taskId} content=Task id "${taskId}" is waiting for user input:\nContinue? [y/N]</SYSTEM_MESSAGE>`;
    expect(parseAntigravityTaskWaitInput(waiting)).toEqual({
      taskId,
      text: `Task id "${taskId}" is waiting for user input:\nContinue? [y/N]`,
    });
    expect(parseAntigravityTaskWaitInput(waiting.replace(taskId, 'session/other-task'))).toBeUndefined();
    expect(parseAntigravityTaskWaitInput('用户命令：read -p "Continue? [y/N] " answer')).toBeUndefined();
    expect(parseAntigravityTaskWaitInput(`<SYSTEM_MESSAGE>\n[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\nCommand exited with code 0.</SYSTEM_MESSAGE>`)).toBeUndefined();
  });

  it('非完成任务、子代理消息和普通用户回声不命中', () => {
    expect(parseAntigravityTaskCompletion('<SYSTEM_MESSAGE>\n[Message] sender=session/task-1 content=Task: session/task-1\nStatus: RUNNING')).toBeUndefined();
    expect(parseAntigravityTaskCompletion('用户消息：继续')).toBeUndefined();
    expect(parseAntigravityTaskCompletion('<SYSTEM_MESSAGE>\n[Message] sender=41f7a528-f383-4340-bd5f-cab108c14233 content=done')).toBeUndefined();
  });
});
