import { describe, expect, it } from 'vitest';

import {
  antigravityBackgroundTaskId,
  extractAntigravityManageTaskKill,
  parseAntigravityTaskCompletion,
  parseAntigravityTaskWaitInput,
  taskCompletionOutcome,
} from './antigravityBackgroundTask';

describe('antigravityBackgroundTask', () => {
  it('只从真实后台回执头提取 task id，前台命令输出或源码引用绝不误判', () => {
    expect(antigravityBackgroundTaskId('Tool is running as a background task with task id: bf2fce03-86e3-4710-ae68-00662d07724a/task-143\nTask Description: npm run typecheck')).toBe('bf2fce03-86e3-4710-ae68-00662d07724a/task-143');
    expect(antigravityBackgroundTaskId('Created At: 2026-11-14T21:39:47+08:00\nTool is running as a background task with task id: 58c62f9c-21f2-4aeb-a8e4-dc6713a8f9bd/task-32\nTask Description: rg -n foo')).toBe('58c62f9c-21f2-4aeb-a8e4-dc6713a8f9bd/task-32');
    expect(antigravityBackgroundTaskId('Command exited with code 0.')).toBeUndefined();
    // 真机回归（AGY自动切号续跑）：前台 rg 命中测试源码字符串或原样打印回执文本时不得提取幽灵 taskId
    expect(antigravityBackgroundTaskId(
      'Created At: 2026-11-14T21:50:50+08:00\nCompleted At: 2026-11-14T21:50:57+08:00\nCommand exited with code 0.\n\nCommand output:\n954: text: \'Tool is running as a background task with task id: \' + state.sessionId + \'/task-1\'\nTool is running as a background task with task id: 58c62f9c-21f2-4aeb-a8e4-dc6713a8f9bd/task-1',
    )).toBeUndefined();
    expect(antigravityBackgroundTaskId(
      'The tool\'s output was truncated due to being too long.\n\nTool is running as a background task with task id: session-1/task-9',
    )).toBeUndefined();
    expect(antigravityBackgroundTaskId(
      'Showing lines 1-10 of 10\n1: Tool is running as a background task with task id: session-1/task-9',
    )).toBeUndefined();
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

  it('识别 manage_task(kill) 取消通知（was canceled with result）并标记 canceled', () => {
    const taskId = '70ac1ae1-decc-46ee-962d-08f526cd232f/task-331';
    const text = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-14T02:28:56Z sender=${taskId} priority=MESSAGE_PRIORITY_LOW content=Task id "${taskId}" was canceled with result:\nTool execution was canceled\nLog: file:///tmp/task-331.log\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravityTaskCompletion(text)).toEqual({
      taskId,
      canceled: true,
      text: `Task id "${taskId}" was canceled with result:\nTool execution was canceled\nLog: file:///tmp/task-331.log`,
      output: 'Tool execution was canceled\nLog: file:///tmp/task-331.log',
    });
    const ukText = `<SYSTEM_MESSAGE>\n[Message] sender=${taskId} content=Task id "${taskId}" was cancelled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`;
    expect(parseAntigravityTaskCompletion(ukText)).toMatchObject({
      taskId,
      canceled: true,
      output: 'Tool execution was canceled',
    });
    expect(parseAntigravityTaskWaitInput(text)).toBeUndefined();
  });

  it('识别后台任务失败通知（failed with result）并标记 failed 与失败结局', () => {
    const taskId = 'c1421cf6-db51-495c-b2ab-5db0bf1c3fa7/task-191';
    const text = [
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-11-25T05:59:52Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" failed with result:`,
      'Encountered error in tool execution: workflow execution failed (line 243): WorkflowError: quota reached',
      `Log: file:///tmp/${taskId.split('/')[1]}.log`,
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    const parsed = parseAntigravityTaskCompletion(text);
    expect(parsed).toEqual({
      taskId,
      failed: true,
      text: `Task id "${taskId}" failed with result:\nEncountered error in tool execution: workflow execution failed (line 243): WorkflowError: quota reached\nLog: file:///tmp/task-191.log`,
      output:
        'Encountered error in tool execution: workflow execution failed (line 243): WorkflowError: quota reached\nLog: file:///tmp/task-191.log',
    });
    expect(taskCompletionOutcome(parsed!)).toBe('failed');
    expect(parseAntigravityTaskWaitInput(text)).toBeUndefined();
    expect(
      parseAntigravityTaskCompletion(text.replace(`sender=${taskId}`, 'sender=other/task-2')),
    ).toBeUndefined();
  });

  it('非完成任务、子代理消息和普通用户回声不命中', () => {
    expect(parseAntigravityTaskCompletion('<SYSTEM_MESSAGE>\n[Message] sender=session/task-1 content=Task: session/task-1\nStatus: RUNNING')).toBeUndefined();
    expect(parseAntigravityTaskCompletion('<SYSTEM_MESSAGE>\n[Message] sender=session/task-2 content=Task id "session/task-1" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>')).toBeUndefined();
    expect(parseAntigravityTaskCompletion('用户消息：继续')).toBeUndefined();
    expect(parseAntigravityTaskCompletion('<SYSTEM_MESSAGE>\n[Message] sender=41f7a528-f383-4340-bd5f-cab108c14233 content=done')).toBeUndefined();
  });

  describe('extractAntigravityManageTaskKill', () => {
    const taskId = 'session/task-19';

    it('只认 completed 的 manage_task，并兼容 Action 大小写与三种工具身份字段', () => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        rawInput: { Action: 'KILL', TaskId: taskId },
        status: 'completed',
      })).toBe(taskId);
      expect(extractAntigravityManageTaskKill({
        title: '  Run Manage_Task  ',
        rawInput: { action: ' kill ', task_id: taskId },
        status: 'completed',
      })).toBe(taskId);
      expect(extractAntigravityManageTaskKill({
        rawInput: { name: 'manage_task', Action: 'Kill', taskId },
        status: 'completed',
      })).toBe(taskId);
    });

    it('rawInput 未给 Action 时只凭精确取消回执兜底', () => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'run manage_task',
        status: 'completed',
        outputText: `Task "${taskId}" cancelled.`,
      })).toBe(taskId);
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        rawInput: { Action: ' ' },
        status: 'completed',
        outputText: `Task "${taskId}" canceled.`,
      })).toBe(taskId);
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        status: 'completed',
        outputText: `Task id "${taskId}" was canceled with result:`,
      })).toBeUndefined();
    });

    it.each(['status', 'list', 'send_input'])('显式 Action=%s 不借取消文本误杀', (action) => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        rawInput: { Action: action, TaskId: taskId },
        status: 'completed',
        outputText: `Task "${taskId}" cancelled.`,
      })).toBeUndefined();
    });

    it.each(['in_progress', 'failed'])('工具状态为 %s 时放行', (status) => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        rawInput: { Action: 'kill', TaskId: taskId },
        status,
      })).toBeUndefined();
    });

    it.each([
      'manage_task error: execution failed',
      'Task not found: session/task-19',
      'invalid TaskId',
      'Error: task could not be cancelled',
      'Failed: task was not canceled',
    ])('明确失败输出不误杀：%s', (outputText) => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        rawInput: { Action: 'kill', TaskId: taskId },
        status: 'completed',
        outputText,
      })).toBeUndefined();
    });

    it('非 manage_task 或模糊子串工具名一律放行', () => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'run_manage_task',
        title: 'Run manage_task_now',
        rawInput: { name: 'manage_task_status', Action: 'kill', TaskId: taskId },
        status: 'completed',
      })).toBeUndefined();
    });

    it.each(['task-19', 'session/task-', 'session/task-19 extra', 'session/other-19'])('非法 taskId 放行：%s', (TaskId) => {
      expect(extractAntigravityManageTaskKill({
        toolName: 'manage_task',
        rawInput: { Action: 'kill', TaskId },
        status: 'completed',
      })).toBeUndefined();
    });
  });
});
