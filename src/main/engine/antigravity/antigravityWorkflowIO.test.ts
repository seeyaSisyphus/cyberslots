import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  parseAntigravityWorkflowChildTranscript,
  parseAntigravityWorkflowTaskLog,
} from './antigravityWorkflowLog';
import {
  antigravityWorkflowChildTranscriptPath,
  antigravityWorkflowTaskLogPath,
  readAntigravityWorkflowChildTranscript,
  readAntigravityWorkflowTaskLog,
} from './antigravityWorkflowIO';

const SESSION_ID = '21306894-cc15-4b61-b9ec-e81d8d4ba426';
const OTHER_SESSION_ID = '846466e5-df7b-4e41-aca4-8d8f475ae6b4';
const FAST_ID = '28ac66ae-8915-4b31-92b6-6aff9b963309';
const SLOW_ID = '256a2713-f54e-449b-82ef-1fdeef32c298';
const MISSING_ID = '11111111-1111-1111-1111-111111111111';

const TASK_LOG = [
  '- [phase] Background Probe',
  `- [agent:self] Fast Agent: running (${FAST_ID})`,
  `- [agent:self] Slow Agent: done (${SLOW_ID}): "SLOW_AGENT_DONE"`,
  '',
].join('\n');

const CHILD_TRANSCRIPT = `${[
  JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: '<USER_REQUEST>\nDo it\n</USER_REQUEST>',
  }),
  JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    model: 'gemini-3.8-flash-low',
    input_tokens: 10,
    cache_read_tokens: 2,
    output_tokens: 3,
    tool_calls: [{ name: 'finish', args: { result: 'OK' } }],
  }),
].join('\n')}\n`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-wf-io-')));
  dirs.push(root);
  return root;
}

function makeAppData(root: string): { appData: string; acpArgs: string[] } {
  const appData = join(root, 'app-data');
  return { appData, acpArgs: ['acp', '--app-data-dir', appData] };
}

function writeFileAt(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function taskLogPath(appData: string, sessionId: string, taskName = 'task-4'): string {
  return join(appData, 'brain', sessionId, '.system_generated', 'tasks', `${taskName}.log`);
}

function childTranscriptPath(
  appData: string,
  childId: string,
  fileName = 'transcript_full.jsonl',
): string {
  return join(appData, 'brain', childId, '.system_generated', 'logs', fileName);
}

describe('antigravityWorkflowIO', () => {
  it('由 parent session UUID + parentUuid/task-N 推导并同步读取任务日志', () => {
    const root = makeRoot();
    const { appData, acpArgs } = makeAppData(root);
    const expected = taskLogPath(appData, SESSION_ID);
    const taskId = `${SESSION_ID}/task-4`;

    expect(antigravityWorkflowTaskLogPath(SESSION_ID, taskId, { acpArgs })).toBe(expected);
    expect(readAntigravityWorkflowTaskLog(SESSION_ID, taskId, { acpArgs })).toBeUndefined();

    writeFileAt(expected, TASK_LOG);
    const read = readAntigravityWorkflowTaskLog(SESSION_ID, taskId, { acpArgs });
    expect(read).toMatchObject({ path: expected, text: TASK_LOG });
    expect(
      parseAntigravityWorkflowTaskLog(read!.text)[0]!.agents.map((agent) => agent.label),
    ).toEqual(['Fast Agent', 'Slow Agent']);
  });

  it('拒绝非法 session/task 形态与任意 file URI', () => {
    const root = makeRoot();
    const { acpArgs } = makeAppData(root);
    const validTaskId = `${SESSION_ID}/task-4`;
    const invalidTaskIds = [
      'file:///tmp/task-4.log',
      `${SESSION_ID}/task-4.log`,
      `${SESSION_ID}/task-`,
      `${SESSION_ID}/task-abc`,
      `${SESSION_ID}/task-1234567890`,
      `${SESSION_ID}/task-4/extra`,
      `${SESSION_ID}/../task-4`,
      `../${SESSION_ID}/task-4`,
      'not-a-uuid/task-4',
      '',
    ];

    for (const taskId of invalidTaskIds) {
      expect(antigravityWorkflowTaskLogPath(SESSION_ID, taskId, { acpArgs })).toBeUndefined();
      expect(readAntigravityWorkflowTaskLog(SESSION_ID, taskId, { acpArgs })).toBeUndefined();
    }
    expect(
      antigravityWorkflowTaskLogPath('not-a-uuid', validTaskId, { acpArgs }),
    ).toBeUndefined();
    expect(
      antigravityWorkflowTaskLogPath(OTHER_SESSION_ID, validTaskId, { acpArgs }),
    ).toBeUndefined();
    expect(
      antigravityWorkflowTaskLogPath(` ${SESSION_ID}`, validTaskId, { acpArgs }),
    ).toBeUndefined();
  });

  it('账号隔离槽位由 accountSlot/userDataDir 推导并读取任务日志', () => {
    const root = makeRoot();
    const userDataDir = join(root, 'userdata');
    const slotAppData = join(
      userDataDir,
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
    );
    const expected = taskLogPath(slotAppData, SESSION_ID);
    writeFileAt(expected, TASK_LOG);

    expect(
      antigravityWorkflowTaskLogPath(SESSION_ID, `${SESSION_ID}/task-4`, {
        accountSlot: 2,
        userDataDir,
      }),
    ).toBe(expected);
    expect(
      readAntigravityWorkflowTaskLog(SESSION_ID, `${SESSION_ID}/task-4`, {
        accountSlot: 2,
        userDataDir,
      }),
    ).toMatchObject({ path: expected, text: TASK_LOG });
  });

  it('任务日志符号链接越出会话 brain 目录时拒绝读取', () => {
    const root = makeRoot();
    const { appData, acpArgs } = makeAppData(root);
    const outside = join(root, 'outside.log');
    writeFileAt(outside, 'SECRET');
    const link = taskLogPath(appData, SESSION_ID);
    mkdirSync(dirname(link), { recursive: true });
    try {
      symlinkSync(outside, link);
    } catch {
      return;
    }
    if (!existsSync(link)) return;
    expect(
      readAntigravityWorkflowTaskLog(SESSION_ID, `${SESSION_ID}/task-4`, { acpArgs }),
    ).toBeUndefined();
  });

  it('子转录只读官方 transcript_full.jsonl，并回落到 transcript.jsonl', () => {
    const root = makeRoot();
    const { appData, acpArgs } = makeAppData(root);
    const full = childTranscriptPath(appData, FAST_ID);
    writeFileAt(full, CHILD_TRANSCRIPT);

    expect(antigravityWorkflowChildTranscriptPath(FAST_ID, { acpArgs })).toBe(full);
    const read = readAntigravityWorkflowChildTranscript(FAST_ID, { acpArgs });
    expect(read).toMatchObject({ path: full, text: CHILD_TRANSCRIPT });
    expect(parseAntigravityWorkflowChildTranscript(read!.text)).toMatchObject({
      taskPrompt: 'Do it',
      model: 'gemini-3.8-flash-low',
      totalTokens: 15,
      plannerCalls: 1,
      toolCalls: 1,
      finishResult: 'OK',
    });

    const fallback = childTranscriptPath(appData, SLOW_ID, 'transcript.jsonl');
    writeFileAt(fallback, CHILD_TRANSCRIPT);
    expect(antigravityWorkflowChildTranscriptPath(SLOW_ID, { acpArgs })).toBe(fallback);
    expect(readAntigravityWorkflowChildTranscript(SLOW_ID, { acpArgs })).toMatchObject({
      path: fallback,
      text: CHILD_TRANSCRIPT,
    });
  });

  it('子转录按账号槽位读取官方路径', () => {
    const root = makeRoot();
    const userDataDir = join(root, 'userdata');
    const slotAppData = join(
      userDataDir,
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
    );
    const expected = childTranscriptPath(slotAppData, FAST_ID);
    writeFileAt(expected, CHILD_TRANSCRIPT);

    expect(
      antigravityWorkflowChildTranscriptPath(FAST_ID, { accountSlot: 2, userDataDir }),
    ).toBe(expected);
    expect(
      readAntigravityWorkflowChildTranscript(FAST_ID, { accountSlot: 2, userDataDir }),
    ).toMatchObject({ path: expected, text: CHILD_TRANSCRIPT });
  });

  it('文件路径是目录时同步读取返回 undefined 而不抛错', () => {
    const root = makeRoot();
    const { appData, acpArgs } = makeAppData(root);
    const taskDir = taskLogPath(appData, SESSION_ID);
    mkdirSync(taskDir, { recursive: true });
    expect(
      readAntigravityWorkflowTaskLog(SESSION_ID, `${SESSION_ID}/task-4`, { acpArgs }),
    ).toBeUndefined();

    const childDir = childTranscriptPath(appData, FAST_ID);
    mkdirSync(childDir, { recursive: true });
    expect(readAntigravityWorkflowChildTranscript(FAST_ID, { acpArgs })).toBeUndefined();
  });

  it('拒绝非法 child id；文件缺失返回 undefined；符号链接越界拒绝读取', () => {
    const root = makeRoot();
    const { appData, acpArgs } = makeAppData(root);
    for (const childId of ['', '../x', 'file:///tmp/x', 'a/b', '..']) {
      expect(antigravityWorkflowChildTranscriptPath(childId, { acpArgs })).toBeUndefined();
      expect(readAntigravityWorkflowChildTranscript(childId, { acpArgs })).toBeUndefined();
    }

    expect(antigravityWorkflowChildTranscriptPath(MISSING_ID, { acpArgs })).toBe(
      childTranscriptPath(appData, MISSING_ID),
    );
    expect(readAntigravityWorkflowChildTranscript(MISSING_ID, { acpArgs })).toBeUndefined();

    const outside = join(root, 'outside.jsonl');
    writeFileAt(outside, 'SECRET');
    const link = childTranscriptPath(appData, OTHER_SESSION_ID);
    mkdirSync(dirname(link), { recursive: true });
    try {
      symlinkSync(outside, link);
    } catch {
      return;
    }
    if (!existsSync(link)) return;
    expect(readAntigravityWorkflowChildTranscript(OTHER_SESSION_ID, { acpArgs })).toBeUndefined();
  });

  it('子转录传入已匹配的 knownRevision 时跳过重复读盘，文件变更后再恢复读取', () => {
    const root = makeRoot();
    const { appData, acpArgs } = makeAppData(root);
    const full = childTranscriptPath(appData, FAST_ID);
    const largeLine = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>\n${'x'.repeat(300 * 1024)}\n</USER_REQUEST>`,
    });
    writeFileAt(full, `${largeLine}\n`);

    const first = readAntigravityWorkflowChildTranscript(FAST_ID, { acpArgs });
    expect(first).toBeDefined();
    const rev = `${first!.size}:${first!.mtimeMs}`;
    expect(
      readAntigravityWorkflowChildTranscript(FAST_ID, { acpArgs, knownRevision: rev }),
    ).toBeUndefined();

    writeFileAt(full, `${largeLine}\n${CHILD_TRANSCRIPT}`);
    const updated = readAntigravityWorkflowChildTranscript(FAST_ID, { acpArgs, knownRevision: rev });
    expect(updated).toBeDefined();
    expect(updated!.size).toBeGreaterThan(first!.size);
  });
});
