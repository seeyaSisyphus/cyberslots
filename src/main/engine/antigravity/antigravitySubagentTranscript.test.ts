import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTranscriptMessages } from '@shared/subagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';
import {
  ANTIGRAVITY_SUBAGENT_FILE_MAX_BYTES,
  AntigravitySubagentTranscriptTailer,
  antigravitySlotTranscriptContext,
  antigravitySubagentTranscriptPath,
  describeAntigravityTranscriptToolCall,
  readAntigravitySubagentTranscriptFile,
  readAntigravitySubagentTranscriptForSession,
  type AntigravitySubagentTailSnapshot,
} from './antigravitySubagentTranscript';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-sub-tx-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTranscriptFile(
  childId: string,
  root: string = makeTempDir(),
  filename: 'transcript_full.jsonl' | 'transcript.jsonl' = 'transcript_full.jsonl',
) {
  const geminiDir = join(root, '.gemini');
  const logsDir = join(geminiDir, 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const file = join(logsDir, filename);
  return { root, geminiDir, logsDir, file };
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('describeAntigravityTranscriptToolCall', () => {
  it('保留原始工具名、执行类原始命令行及完整未截断入参 JSON', () => {
    const longCommand = `rg -n "needle_${'x'.repeat(600)}" src/`;
    const execDesc = describeAntigravityTranscriptToolCall(
      { resultStepIndex: 2, name: 'run_command', args: { CommandLine: longCommand, Cwd: '/repo' } },
      '/repo',
    );
    expect(execDesc).toEqual({
      toolName: 'run_command',
      toolKind: 'execute',
      text: longCommand,
      input: JSON.stringify({ CommandLine: longCommand, Cwd: '/repo' }),
    });

    const readDesc = describeAntigravityTranscriptToolCall(
      { resultStepIndex: 4, name: 'view_file', args: { TargetFile: '/repo/src/main/app.ts', StartLine: 1 } },
      '/repo',
    );
    expect(readDesc.toolName).toBe('view_file');
    expect(readDesc.toolKind).toBe('read');
    expect(readDesc.text).toBe('src/main/app.ts');

    const searchDesc = describeAntigravityTranscriptToolCall(
      { resultStepIndex: 6, name: 'grep_search', args: { Query: 'SubagentStream', SearchPath: '/repo/src' } },
      '/repo',
    );
    expect(searchDesc.toolName).toBe('grep_search');
    expect(searchDesc.toolKind).toBe('read');
    expect(searchDesc.text).toBe('SubagentStream');

    const subDesc = describeAntigravityTranscriptToolCall(
      {
        resultStepIndex: 8,
        name: 'invoke_subagent',
        args: { Prompt: 'inspect', Role: 'Auditor', TypeName: 'research' },
      },
      '/repo',
    );
    expect(subDesc.toolName).toBe('invoke_subagent');
    expect(subDesc.toolKind).toBe('task');
    expect(subDesc.text).toBe('Auditor');

    const msgDesc = describeAntigravityTranscriptToolCall(
      { resultStepIndex: 10, name: 'send_message', args: { Recipient: 'parent-1', Message: 'done' } },
      '/repo',
    );
    expect(msgDesc.toolName).toBe('send_message');
    expect(msgDesc.text).toBe('parent-1');
  });
});

describe('AntigravitySubagentTranscriptTailer', () => {
  const childId = '11111111-1111-4111-8111-111111111111';
  const siblingId = '22222222-2222-4222-8222-222222222222';

  it('按行增量尾随 thinking / tool_call / GENERIC(RUNNING→DONE) / text 并跳过 system 步', () => {
    vi.useFakeTimers();
    const { geminiDir, file } = makeTranscriptFile(childId);
    const frames: Array<{ callId: string; line?: string; transcript?: SubagentTranscriptEntry[] }> = [];
    let disposed = false;

    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => disposed,
      onProgress: (callId, progress) => frames.push({ callId, ...progress }),
    }));

    // 先写 system(step 0) 与半截未换行 planner(step 1)
    writeFileSync(
      file,
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>\n[Message] sender=parent content=audit\n</SYSTEM_MESSAGE>',
      }) + '\n{"step_index":1,"source":"MODEL"',
      'utf8',
    );

    tailer.track('call-1', [childId]);
    vi.advanceTimersByTime(150);
    // system 不应产出任何转录条目，半行未闭合也不应提前解析
    expect(frames.flatMap((f) => f.transcript ?? [])).toEqual([]);

    // 补全 planner(step 1) + GENERIC RUNNING(step 2)
    writeFileSync(
      file,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\n[Message] sender=parent content=audit\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Let me inspect logs first.',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'rg -n needle src' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'partial output...',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    vi.advanceTimersByTime(200);
    expect(frames.some((f) => f.line === '⚙ rg -n needle src')).toBe(true);
    const liveEntries = frames.flatMap((f) => f.transcript ?? []);
    expect(liveEntries.some((e) => e.kind === 'think' && e.text === 'Let me inspect logs first.')).toBe(true);
    expect(
      liveEntries.some(
        (e) =>
          e.kind === 'tool_call' &&
          e.toolCallId === 'tx_step_2' &&
          e.toolName === 'run_command' &&
          e.text === 'rg -n needle src',
      ),
    ).toBe(true);
    expect(
      liveEntries.some(
        (e) =>
          e.kind === 'tool_call' &&
          e.toolCallId === 'tx_step_2' &&
          e.streaming === true &&
          e.output === 'partial output...',
      ),
    ).toBe(true);

    // 结算前夕末尾新增 GENERIC DONE(step 2) 与最终回复 planner(step 3)，测试 settleChild 同步补读与 close
    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'src/app.ts:42:needle',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Found needle at src/app.ts:42.',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const frameCountBeforeSettle = frames.length;
    const settled = tailer.settleChild(childId, true);
    // settleChild 压制中间 frame，返回终态合并快照
    expect(frames).toHaveLength(frameCountBeforeSettle);
    expect(settled?.line).toBe('Found needle at src/app.ts:42.');
    expect(settled?.transcript?.map((e) => e.kind)).toEqual(['think', 'tool_call', 'text']);
    expect(settled?.transcript?.[1]).toMatchObject({
      kind: 'tool_call',
      toolCallId: 'tx_step_2',
      ok: true,
      streaming: false,
      output: 'src/app.ts:42:needle',
    });
    expect(settled?.transcript?.[2]).toMatchObject({
      kind: 'text',
      text: 'Found needle at src/app.ts:42.',
    });

    disposed = true;
    tailer.dispose();
  });

  it('提取 PLANNER_RESPONSE.model：无转录正文步也即时上报模型，跨步/多模型聚合成 modelsUsed', () => {
    vi.useFakeTimers();
    const { geminiDir, file } = makeTranscriptFile(childId);
    const frames: Array<{ callId: string; line?: string; model?: string; modelsUsed?: string[] }> = [];
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: (callId, progress) => frames.push({ callId, ...progress }),
    }));

    // 首步即使未携带可入流的 thinking/content/tool_calls，模型仍同步立即上报
    writeFileSync(
      file,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-hydrogen-xhigh',
      }) + '\n',
      'utf8',
    );
    tailer.track('call-model', [childId]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ callId: 'call-model', model: 'gemini-4-hydrogen-xhigh' });

    // 第二步切换模型并收尾：settleChild 返回最新 model 与完整去重链路 modelsUsed
    appendFileSync(
      file,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-3.8-flash-high',
        content: '核验完毕',
      }) + '\n',
      'utf8',
    );
    const settled = tailer.settleChild(childId, true);
    expect(settled?.model).toBe('gemini-3.8-flash-high');
    expect(settled?.modelsUsed).toEqual(['gemini-4-hydrogen-xhigh', 'gemini-3.8-flash-high']);
    tailer.dispose();
  });

  it('文件截断缩小时跳过已消费的 stepIndex，不重复写入历史步骤', () => {
    vi.useFakeTimers();
    const { geminiDir, file } = makeTranscriptFile(childId);
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: () => {},
    }));

    const line0 = JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      thinking: 'step-0-padding-' + 'a'.repeat(120),
    });
    const line1 = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'step-1-answer',
    });
    writeFileSync(file, [line0, line1].join('\n') + '\n', 'utf8');
    tailer.track('call-rewind', [childId]);

    // 用更短的 step 0+1+2 重写整个文件触发 fileSize < prevOffset 截断回卷
    const shorter0 = JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      thinking: 's0',
    });
    const line2 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'step-2-new',
    });
    writeFileSync(file, [shorter0, line1, line2].join('\n') + '\n', 'utf8');

    vi.advanceTimersByTime(100);
    const snapshot = tailer.settleChild(childId, true);
    expect(snapshot?.transcript?.filter((e) => e.kind === 'think')).toHaveLength(1);
    expect(snapshot?.transcript?.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual([
      'step-1-answer\n\nstep-2-new',
    ]);
  });

  it('支持同卡多子代理隔离 seqBase 与 toolCallId、forgetCall 与 interruptAll', () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const { geminiDir, file: file1 } = makeTranscriptFile(childId, root);
    const { file: file2 } = makeTranscriptFile(siblingId, root);
    const frames: Array<{ callId: string; line?: string }> = [];

    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: (callId, p) => frames.push({ callId, line: p.line }),
    }));

    writeFileSync(
      file1,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'view_file', args: { TargetFile: '/repo/a.ts' } }],
      }) + '\n',
      'utf8',
    );
    writeFileSync(
      file2,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'view_file', args: { TargetFile: '/repo/b.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'ERROR',
          error: 'not found',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    tailer.track('call-multi', [childId, siblingId]);
    const interrupted = tailer.interruptAll();
    const callSnap = interrupted.get('call-multi');
    expect(callSnap?.transcript).toBeDefined();
    const toolCalls = callSnap?.transcript?.filter((e) => e.kind === 'tool_call') ?? [];
    expect(toolCalls.map((t) => [t.seq, t.toolCallId, t.text])).toEqual([
      [1, 'tx_step_2', 'a.ts'],
      [1_000_001, 'c1_tx_step_2', 'b.ts'],
    ]);
    expect(toolCalls[1]).toMatchObject({
      seq: 1_000_001,
      toolCallId: 'c1_tx_step_2',
      ok: false,
      streaming: false,
      output: 'not found',
    });

    // forgetCall 后停表，后续追加再推进时间不再触发发射
    tailer.track('call-forget', [childId]);
    tailer.forgetCall('call-forget');
    const framesAfterForget = frames.length;
    appendFileSync(
      file1,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'ignored-after-forget',
      }) + '\n',
      'utf8',
    );
    vi.advanceTimersByTime(100);
    expect(frames).toHaveLength(framesAfterForget);
  });
});

describe('readAntigravitySubagentTranscriptFile 与槽位锚定安全', () => {
  const childId = '33333333-3333-4333-8333-333333333333';

  it('支持全量/增量 fromByte、零增长空读、截断 reset 与 sibling fallback', async () => {
    const root = makeTempDir();
    const { logsDir, file: fullFile } = makeTranscriptFile(childId, root, 'transcript_full.jsonl');
    const summaryFile = join(logsDir, 'transcript.jsonl');
    const allowed = [fullFile, summaryFile];

    // 均不存在时返回 missing: true
    expect(await readAntigravitySubagentTranscriptFile(fullFile, { allowedFiles: allowed, cwd: '/repo' })).toEqual({
      entries: [],
      missing: true,
      source: 'file',
    });

    // 仅有 transcript.jsonl 时回退读取 sibling
    writeFileSync(
      summaryFile,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'summary-only',
      }) + '\n',
      'utf8',
    );
    const viaSibling = await readAntigravitySubagentTranscriptFile(fullFile, {
      allowedFiles: allowed,
      cwd: '/repo',
    });
    expect(viaSibling.entries).toMatchObject([{ seq: 0, kind: 'think', text: 'summary-only' }]);

    // 创建 transcript_full.jsonl 后优先读它，并测试增量续读与截断 reset
    writeFileSync(
      fullFile,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: 'init prompt',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'plan-1',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }],
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const first = await readAntigravitySubagentTranscriptFile(fullFile, {
      allowedFiles: allowed,
      cwd: '/repo',
    });
    expect(first.entries.map((e) => [e.seq, e.kind])).toEqual([
      [0, 'think'],
      [1, 'tool_call'],
    ]);
    expect(first.nextByte).toBeGreaterThan(0);
    expect(first.nextSeq).toBe(2);

    // 零增长轮询
    const idle = await readAntigravitySubagentTranscriptFile(fullFile, {
      allowedFiles: allowed,
      cwd: '/repo',
      fromByte: first.nextByte,
      seqBase: first.nextSeq,
    });
    expect(idle).toEqual({
      entries: [],
      nextByte: first.nextByte,
      nextSeq: 2,
      source: 'file',
    });

    // 追加工具结果与正文（并附带未闭合半行），seq 续接到 2、3
    appendFileSync(
      fullFile,
      [
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: '/repo',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Working dir is /repo.',
        }),
      ].join('\n') + '\n{"step_index":4',
      'utf8',
    );
    const second = await readAntigravitySubagentTranscriptFile(fullFile, {
      allowedFiles: allowed,
      cwd: '/repo',
      fromByte: first.nextByte,
      seqBase: first.nextSeq,
    });
    expect(second.entries).toMatchObject([
      { seq: 2, kind: 'tool_result', toolCallId: 'tx_step_2', ok: true, output: '/repo' },
      { seq: 3, kind: 'text', text: 'Working dir is /repo.' },
    ]);
    expect(second.nextSeq).toBe(4);

    // 截断变短（fromByte > size）触发 reset: true 并重头读
    writeFileSync(
      fullFile,
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'fresh',
      }) + '\n',
      'utf8',
    );
    const rewound = await readAntigravitySubagentTranscriptFile(fullFile, {
      allowedFiles: allowed,
      cwd: '/repo',
      fromByte: second.nextByte,
      seqBase: second.nextSeq,
    });
    expect(rewound.reset).toBe(true);
    expect(rewound.entries).toMatchObject([{ seq: 0, kind: 'text', text: 'fresh' }]);
  });

  it('超过 4MB 时截尾并置 tooLarge: true，保持按行对齐', async () => {
    const { file } = makeTranscriptFile(childId);
    const paddingLine = JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      thinking: 'pad-' + 'x'.repeat(2048),
    });
    const repeatCount = Math.ceil((ANTIGRAVITY_SUBAGENT_FILE_MAX_BYTES + 20_000) / (paddingLine.length + 1));
    const tailLine = JSON.stringify({
      step_index: repeatCount,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'tail-marker',
    });
    writeFileSync(file, Array(repeatCount).fill(paddingLine).join('\n') + '\n' + tailLine + '\n', 'utf8');

    const res = await readAntigravitySubagentTranscriptFile(file, {
      allowedFiles: [file],
      cwd: '/repo',
    });
    expect(res.tooLarge).toBe(true);
    expect(res.entries.at(-1)).toMatchObject({ kind: 'text', text: 'tail-marker' });
  });

  it('拒绝锚外任意 .jsonl 与跨目录 symlink 越狱，并按槽位定位子代理文件', async () => {
    const outsideDir = makeTempDir('agy-outside-');
    const evilFile = join(outsideDir, 'secret.jsonl');
    writeFileSync(
      evilFile,
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'SECRET',
      }) + '\n',
      'utf8',
    );

    const userDataDir = makeTempDir('agy-userdata-');
    const slot2Home = join(userDataDir, 'antigravity', 'accounts', 'slot-2', 'home');
    const slot2Logs = join(slot2Home, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(slot2Logs, { recursive: true });
    const slot2File = join(slot2Logs, 'transcript_full.jsonl');

    // 槽位路径推算（slot 2 → accounts/slot-2/home）
    expect(antigravitySubagentTranscriptPath(childId, 2, userDataDir)).toBe(slot2File);

    // 传入非法任意 sessionFile 一律拒绝
    expect(
      await readAntigravitySubagentTranscriptForSession({
        meta: { cwd: '/repo', antigravityAccountSlot: 2 },
        userDataDir,
        agentId: childId,
        sessionFile: evilFile,
      }),
    ).toEqual({ entries: [], unavailable: true, source: 'file' });

    // 非法 agentId 拒绝
    expect(
      await readAntigravitySubagentTranscriptForSession({
        meta: { cwd: '/repo', antigravityAccountSlot: 2 },
        userDataDir,
        agentId: '../escape',
        sessionFile: undefined,
      }),
    ).toEqual({ entries: [], unavailable: true, source: 'file' });

    // 候选路径本身替换为指向锚外的 symlink 时同样拒绝
    symlinkSync(evilFile, slot2File);
    expect(
      await readAntigravitySubagentTranscriptForSession({
        meta: { cwd: '/repo', antigravityAccountSlot: 2 },
        userDataDir,
        agentId: childId,
        sessionFile: slot2File,
      }),
    ).toEqual({ entries: [], unavailable: true, source: 'file' });
  });

  it('账号切到新槽位后，仍可读出旧槽位已落盘的子代理转录且继续拦截锚外/symlink 路径', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'agy-tx-cross-slot-'));
    try {
      const childId = 'b1c2d3e4-5678-90ab-cdef-111111111111';
      const slot2Dir = join(
        userDataDir,
        'antigravity',
        'accounts',
        'slot-2',
        'home',
        '.gemini',
        'antigravity-cli',
        'brain',
        childId,
        '.system_generated',
        'logs',
      );
      const slot3AccountsDir = join(userDataDir, 'antigravity', 'accounts', 'slot-3', 'home', '.gemini', 'antigravity-cli');
      mkdirSync(slot2Dir, { recursive: true });
      mkdirSync(slot3AccountsDir, { recursive: true });

      const slot2File = join(slot2Dir, 'transcript_full.jsonl');
      writeFileSync(
        slot2File,
        JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'from slot 2' }) + '\n',
      );

      // 父会话已切到 slot 3，传入旧槽位记录的 sessionFile 仍能读出
      const withExplicitOldFile = await readAntigravitySubagentTranscriptForSession({
        meta: { cwd: '/repo', antigravityAccountSlot: 3 },
        userDataDir,
        agentId: childId,
        sessionFile: slot2File,
      });
      expect(withExplicitOldFile.unavailable).toBeUndefined();
      expect(withExplicitOldFile.entries.map((e) => e.text)).toContain('from slot 2');

      // 未传 sessionFile 时，同样可回落定位到 slot 2 已落盘的转录文件
      const discoveredWithoutFile = await readAntigravitySubagentTranscriptForSession({
        meta: { cwd: '/repo', antigravityAccountSlot: 3 },
        userDataDir,
        agentId: childId,
        sessionFile: undefined,
      });
      expect(discoveredWithoutFile.unavailable).toBeUndefined();
      expect(discoveredWithoutFile.entries.map((e) => e.text)).toContain('from slot 2');

      // 锚外任意路径依然拒绝
      const outsideFile = join(userDataDir, 'outside.jsonl');
      writeFileSync(outsideFile, '{"step_index":0}\n');
      expect(
        await readAntigravitySubagentTranscriptForSession({
          meta: { cwd: '/repo', antigravityAccountSlot: 3 },
          userDataDir,
          agentId: childId,
          sessionFile: outsideFile,
        }),
      ).toEqual({ entries: [], unavailable: true, source: 'file' });
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('antigravitySlotTranscriptContext 仅注入槽位隔离目录键，不整包继承宿主 process.env', () => {
    const prevProject = process.env.GOOGLE_CLOUD_PROJECT;
    const prevAgyProject = process.env.ANTIGRAVITY_PROJECT_ID;
    const prevXdgCache = process.env.XDG_CACHE_HOME;
    process.env.GOOGLE_CLOUD_PROJECT = 'host-project';
    process.env.ANTIGRAVITY_PROJECT_ID = 'host-agy-project';
    process.env.XDG_CACHE_HOME = '/host/cache';
    try {
      const userDataDir = '/tmp/cs-user-data';
      const ctx = antigravitySlotTranscriptContext(2, userDataDir);
      const home = join(userDataDir, 'antigravity', 'accounts', 'slot-2', 'home');
      expect(ctx.env).toEqual({
        HOME: home,
        USERPROFILE: home,
        GEMINI_HOME: join(home, '.gemini'),
      });
      expect(ctx.env?.GOOGLE_CLOUD_PROJECT).toBeUndefined();
      expect(ctx.env?.ANTIGRAVITY_PROJECT_ID).toBeUndefined();
      expect(ctx.env?.XDG_CACHE_HOME).toBeUndefined();
      expect(antigravitySlotTranscriptContext(1, userDataDir)).toEqual({ acpArgs: ['acp'] });
    } finally {
      if (prevProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
      else process.env.GOOGLE_CLOUD_PROJECT = prevProject;
      if (prevAgyProject === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
      else process.env.ANTIGRAVITY_PROJECT_ID = prevAgyProject;
      if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdgCache;
    }
  });
});

describe('多波次续跑、send_message 报告保留与父/孙/同级边界过滤', () => {
  const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const grandchildId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const peerId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  it('读盘与实时尾随一致：Step 0 不重出、Wave 2 父指令出 user、Reminder/孙/同级过滤、send_message 正文按 \\n\\n 保留并双向去重', async () => {
    vi.useFakeTimers();
    const { geminiDir, file } = makeTranscriptFile(childId);
    const wave1Report = '## Wave 1 Report\nFound 2 issues.';
    const ack = '已完成审核并通过 send_message 发送给主代理。';
    const rows = [
      // Step 0: 父初次派发 → 仅记录 knownParentIds，不出 user
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-11-27T10:00:00Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T10:00:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Wave 1 Initial Prompt\n</SYSTEM_MESSAGE>`,
      },
      // Step 1: 内部无信封 system reminder → 忽略
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>',
      },
      // Step 2-3: 派发孙子代理（认领 grandchildId）
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'sub', Prompt: 'inspect helper' } }],
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Spawned subagent conversation_id: ${grandchildId}`,
      },
      // Step 4: 孙子代理回信 → 严禁冒充 user
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T10:00:05Z sender=${grandchildId} priority=MESSAGE_PRIORITY_HIGH content=Grandchild result\n</SYSTEM_MESSAGE>`,
      },
      // Step 5-6: 子向同级 peer 发 send_message → 严禁升格为波次汇报
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'send_message', args: { Recipient: peerId, Message: 'Peer private ping' } }],
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Message sent to "${peerId}".`,
      },
      // Step 7-8: send_message 软错误 → 不升格正文
      {
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'Failed draft' } }],
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Failed: target session not found error',
      },
      // Step 9-10: 子向父发送 Wave 1 完整报告 → 保留为可读 text
      {
        step_index: 9,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: wave1Report } }],
      },
      {
        step_index: 10,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T10:00:10Z',
        content: `Message sent to "${parentId}".`,
      },
      // Step 11: 模型补一句简短 ack → 与 report 隔开 \n\n 保留
      {
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T10:00:12Z',
        content: ack,
      },
      // Step 12: Wave 2 父继续派发追问 → 出 user 条目
      {
        step_index: 12,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-11-27T10:01:00Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T10:01:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Wave 2 Followup Prompt\n</SYSTEM_MESSAGE>`,
      },
      // Step 13-15: Wave 2 先发报告后又完整复述同文案 → 双向去重仅保留 1 份
      {
        step_index: 13,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'Wave 2 Final' } }],
      },
      {
        step_index: 14,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Message sent to "${parentId}".`,
      },
      {
        step_index: 15,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Wave 2 Final',
      },
    ];
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // 1. 离线分步增量 readFile（验证 cursor 跨增量切片不断链）
    const half = await readAntigravitySubagentTranscriptFile(file, {
      allowedFiles: [file],
      cwd: '/repo',
      childId,
      includeCursor: true,
    });
    const textEntries = half.entries.filter((e) => e.kind === 'text').map((e) => e.text);
    const userEntries = half.entries.filter((e) => e.kind === 'user').map((e) => e.text);
    expect(userEntries).toEqual(['Wave 2 Followup Prompt']);
    expect(textEntries).toEqual([wave1Report, `\n\n${ack}`, 'Wave 2 Final']);
    expect(half.entries.find((e) => e.text?.includes('Grandchild result'))).toBeUndefined();
    expect(half.entries.find((e) => e.text?.includes('Peer private ping'))).toBeUndefined();
    expect(half.entries.find((e) => e.text?.includes('Failed draft'))).toBeUndefined();
    expect(half.entries.find((e) => e.text?.includes('Reminder:'))).toBeUndefined();
    expect(half.entries.find((e) => e.kind === 'text' && e.text === wave1Report)?.ts).toBe(
      Date.parse('2026-11-27T10:00:10Z'),
    );
    expect(half.entries.find((e) => e.kind === 'user' && e.text === 'Wave 2 Followup Prompt')?.ts).toBe(
      Date.parse('2026-11-27T10:01:00Z'),
    );
    expect(half.cursor).toBeDefined();

    // 2. 实时 tailer 输出与离线逐段一致
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      parentSessionId: () => parentId,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: () => {},
    }));
    tailer.track('call-wave', [childId]);
    const snap = tailer.settleChild(childId, true);
    expect(snap?.transcript?.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual([
      'Wave 2 Followup Prompt',
    ]);
    expect(snap?.transcript?.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual([
      `${wave1Report}\n\n${ack}`,
      'Wave 2 Final',
    ]);
    tailer.dispose();
  });

  it('transcript.jsonl 切换到 transcript_full.jsonl 后仍保留跨界 pending send_message 与父身份', async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const { geminiDir, file: summaryFile } = makeTranscriptFile(childId, root, 'transcript.jsonl');
    const fullFile = summaryFile.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');

    const step0 = JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=init\n</SYSTEM_MESSAGE>`,
    });
    const step1 = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'Cross boundary report' } }],
    });
    writeFileSync(summaryFile, `${step0}\n${step1}\n`, 'utf8');

    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: () => {},
    }));
    tailer.track('call-resync', [childId]);

    const step2 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: `Message sent to "${parentId}".`,
    });
    writeFileSync(fullFile, `${step0}\n${step1}\n${step2}\n`, 'utf8');
    vi.advanceTimersByTime(50);

    const settled = tailer.settleChild(childId, true);
    expect(settled?.transcript?.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual([
      'Cross boundary report',
    ]);
    tailer.dispose();
  });

  it('settleChild 聚合 step 去重 tokens / tools / generationMs 进 stats（poll 期间 onProgress 不提前渗出 stats）', () => {
    vi.useFakeTimers();
    const { geminiDir, file } = makeTranscriptFile(childId);
    const onProgressCalls: Array<{ callId: string; hasStats: boolean }> = [];
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: (callId, snap) => onProgressCalls.push({ callId, hasStats: snap.stats !== undefined }),
    }));

    writeFileSync(
      file,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'PENDING',
          created_at: '2026-11-27T10:00:00.000Z',
          model: 'gemini-4-neon',
          input_tokens: 100,
          cache_read_tokens: 50,
          output_tokens: 10,
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }],
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    tailer.track('call-stats', [childId]);
    expect(onProgressCalls.every((c) => !c.hasStats)).toBe(true);

    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-27T10:00:05.000Z',
          model: 'gemini-4-neon',
          input_tokens: 200,
          cache_read_tokens: 0,
          output_tokens: 40,
          tool_calls: [
            { name: 'read_file', args: { Path: '/repo/b.ts' } },
            { name: 'run_command', args: { CommandLine: 'npm test' } },
          ],
          content: 'done',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const settled = tailer.settleChild(childId, true);
    expect(settled?.stats).toEqual({
      totalTokens: 400,
      totalDurationMs: 5_000,
      totalToolUseCount: 3,
    });
    tailer.dispose();
  });

  it('实时 tailer 提取 created_at 时间戳，并在部分成员续跑及 sibling 运行中保持 ordinal/seqBase 隔离与重新唤醒', () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const c0 = 'bbbbbbbb-0000-4000-8000-000000000001';
    const c1 = 'bbbbbbbb-0000-4000-8000-000000000002';
    const { geminiDir, file: f0 } = makeTranscriptFile(c0, root);
    const { file: f1 } = makeTranscriptFile(c1, root);
    writeFileSync(
      f0,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T08:00:00.000Z',
        content: 'C0 wave1',
      }) + '\n',
      'utf8',
    );
    writeFileSync(
      f1,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T08:00:05.000Z',
        content: 'C1 wave1',
      }) + '\n',
      'utf8',
    );
    const liveEvents: SubagentTranscriptEntry[][] = [];
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      env: () => undefined,
      pollMs: () => 20,
      isDisposed: () => false,
      onProgress: (_callId, snap) => {
        if (snap.transcript?.length) liveEvents.push(snap.transcript);
      },
    }));

    // c1 在 c0 仍在运行期间先结清，然后又原地复醒继续产出
    vi.setSystemTime(new Date('2026-11-28T12:00:00.000Z'));
    const ordinals = new Map<string, number>([
      [c0, 0],
      [c1, 1],
    ]);
    tailer.track('call-multi-ts', [c0, c1], { ordinals });
    expect(liveEvents.flat().map((e) => [e.seq, e.ts])).toEqual([
      [1, Date.parse('2026-11-27T08:00:00.000Z')],
      [1_000_001, Date.parse('2026-11-27T08:00:05.000Z')],
    ]);

    const c1Settled = tailer.settleChild(c1, false);
    expect(c1Settled?.transcript?.map((e) => e.seq)).toEqual([1, 1_000_001]);

    // 兄弟 c0 仍在运行（call 仍在 Map 内）的情况下复醒 c1：必须重置 settled 并维持 ordinal=1 (seq >= 1_000_000)
    tailer.track('call-multi-ts', [c1], { ordinals, reactivate: true });
    appendFileSync(
      f1,
      [
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-11-27T08:00:55.000Z',
          content:
            '<SYSTEM_MESSAGE>\n[Message] sender=aaaaaaaa-0000-4000-8000-000000000001 content=wave2\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-27T08:01:00.000Z',
          content: 'C1 wave2',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    vi.advanceTimersByTime(30);
    const latest = liveEvents.at(-1) ?? [];
    const c1Wave2 = latest.find((e) => e.text === 'C1 wave2');
    expect(c1Wave2?.seq).toBe(1_000_003);
    expect(c1Wave2?.ts).toBe(Date.parse('2026-11-27T08:01:00.000Z'));

    // 双成员全 settle 后仅重唤醒 c1：即使不穿插 c0，也必须按 ordinal=1 从 1_000_000 起算而非退回 0
    tailer.settleChild(c0, true);
    tailer.track('call-multi-ts', [c1], { ordinals, reactivate: true });
    appendFileSync(
      f1,
      [
        JSON.stringify({
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-11-27T08:01:55.000Z',
          content:
            '<SYSTEM_MESSAGE>\n[Message] sender=aaaaaaaa-0000-4000-8000-000000000001 content=wave3\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-27T08:02:00.000Z',
          content: 'C1 wave3',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    vi.advanceTimersByTime(30);
    const c1Wave3 = (liveEvents.at(-1) ?? []).find((e) => e.text === 'C1 wave3');
    expect(c1Wave3?.seq).toBe(1_000_005);
    tailer.dispose();
  });

  it('readAntigravitySubagentTranscriptForSession 从 transcript.jsonl 升级至后生成的 transcript_full.jsonl 并重置游标', async () => {
    const root = makeTempDir();
    const upgradeId = 'cccccccc-0000-4000-8000-000000000001';
    const slotUserDataDir = join(root, 'userData');
    const logsDir = join(
      slotUserDataDir,
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
      'brain',
      upgradeId,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });
    const liteFile = join(logsDir, 'transcript.jsonl');
    const fullFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(
      liteFile,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'lite step',
      }) + '\n',
      'utf8',
    );

    const first = await readAntigravitySubagentTranscriptForSession({
      meta: { cwd: '/repo', antigravityAccountSlot: 2 },
      userDataDir: slotUserDataDir,
      agentId: upgradeId,
      sessionFile: undefined,
    });
    expect(first.sessionFile).toBe(liteFile);
    expect(first.entries.map((e) => e.text)).toEqual(['lite step']);

    // 之后 transcript_full.jsonl 落盘（比 lite 更完整、字节更少或相等都应切换并从头读）
    writeFileSync(
      fullFile,
      [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'full step 1' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'full step 2' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const upgraded = await readAntigravitySubagentTranscriptForSession({
      meta: { cwd: '/repo', antigravityAccountSlot: 2 },
      userDataDir: slotUserDataDir,
      agentId: upgradeId,
      sessionFile: first.sessionFile,
      cachedFile: first.sessionFile,
      fromByte: first.nextByte,
      seqBase: first.nextSeq,
      cursor: first.cursor,
    });
    expect(upgraded.sessionFile).toBe(fullFile);
    expect(upgraded.reset).toBe(true);
    expect(upgraded.entries.map((e) => e.text)).toEqual(['full step 1', '\n\nfull step 2']);

    // 回归：fileToRead 预指 transcript_full.jsonl、cachedFile=transcript.jsonl 时经历零增长轮询，
    // sessionFile 必须维持 transcript.jsonl；待 transcript_full.jsonl 稍后出现且尺寸>=原文件时仍重置从头读，且 reset 早退 nextSeq 归 0
    const upgradeId2 = 'cccccccc-0000-4000-8000-000000000002';
    const root2 = makeTempDir();
    const { logsDir: logsDir2, file: full2 } = makeTranscriptFile(upgradeId2, root2, 'transcript_full.jsonl');
    const lite2 = join(logsDir2, 'transcript.jsonl');
    writeFileSync(
      lite2,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'lite-only-1' }) + '\n',
      'utf8',
    );
    const r1 = await readAntigravitySubagentTranscriptFile(full2, {
      allowedFiles: [full2, lite2],
      cwd: '/repo',
      childId: upgradeId2,
      includeCursor: true,
    });
    expect(r1.sessionFile).toBe(lite2);
    expect(r1.nextSeq).toBe(1);

    // 零增长中间轮询（transcript_full.jsonl 尚未建好）：sessionFile 不得退化成 full2
    const rZero = await readAntigravitySubagentTranscriptFile(full2, {
      allowedFiles: [full2, lite2],
      cwd: '/repo',
      childId: upgradeId2,
      fromByte: r1.nextByte,
      seqBase: r1.nextSeq,
      cursor: r1.cursor,
      cachedFile: r1.sessionFile,
      includeCursor: true,
    });
    expect(rZero.sessionFile).toBe(lite2);
    expect(rZero.nextSeq).toBe(1);

    // 随后先写空 transcript_full.jsonl：触发 fileSwitched reset 时早退 nextSeq 必须归 0
    writeFileSync(full2, '', 'utf8');
    const rEmptySwitch = await readAntigravitySubagentTranscriptFile(full2, {
      allowedFiles: [full2, lite2],
      cwd: '/repo',
      childId: upgradeId2,
      fromByte: rZero.nextByte,
      seqBase: rZero.nextSeq,
      cursor: rZero.cursor,
      cachedFile: rZero.sessionFile,
      includeCursor: true,
    });
    expect(rEmptySwitch.reset).toBe(true);
    expect(rEmptySwitch.nextSeq).toBe(0);
    expect(rEmptySwitch.sessionFile).toBe(full2);

    // 接着新 transcript_full.jsonl 写入大于 lite2 字节数：仍能从 byte 0 读出首步
    writeFileSync(
      full2,
      [
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'full2-head-step' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'full2-second-step-padded-long' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const rSwitchedRead = await readAntigravitySubagentTranscriptFile(full2, {
      allowedFiles: [full2, lite2],
      cwd: '/repo',
      childId: upgradeId2,
      fromByte: r1.nextByte,
      seqBase: r1.nextSeq,
      cursor: r1.cursor,
      cachedFile: rZero.sessionFile,
      includeCursor: true,
    });
    expect(rSwitchedRead.reset).toBe(true);
    expect(rSwitchedRead.sessionFile).toBe(full2);
    expect(rSwitchedRead.entries.map((e) => e.text)).toEqual(['full2-head-step', '\n\nfull2-second-step-padded-long']);

    // 回归：tailer 在 transcript.jsonl 打开在途工具调用后升级至 transcript_full.jsonl，
    // 不得清空跨界在途 openedTools，后续 GENERIC 结果仍须收口对应 tool_call
    const crossId = 'dddddddd-0000-4000-8000-000000000003';
    const root3 = makeTempDir();
    const { logsDir: logsDir3, file: full3 } = makeTranscriptFile(crossId, root3, 'transcript_full.jsonl');
    const lite3 = join(logsDir3, 'transcript.jsonl');
    writeFileSync(
      lite3,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ result_step_index: 2, name: 'read_file', args: { Path: '/repo/cross.ts' } }],
      }) + '\n',
      'utf8',
    );
    const updates: Array<{ callId: string; snapshot: AntigravitySubagentTailSnapshot }> = [];
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp'],
      env: () => ({ HOME: root3, USERPROFILE: root3 }),
      pollMs: () => 50,
      isDisposed: () => false,
      onProgress: (callId, snapshot) => updates.push({ callId, snapshot }),
    }));
    tailer.track('call-cross-tool', [crossId]);
    writeFileSync(
      full3,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ result_step_index: 2, name: 'read_file', args: { Path: '/repo/cross.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'cross-file tool output',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const settledCross = tailer.settleChild(crossId, true);
    tailer.dispose();
    const crossToolEntry = settledCross?.transcript?.find((e) => e.kind === 'tool_call');
    expect(crossToolEntry).toMatchObject({
      kind: 'tool_call',
      ok: true,
      output: 'cross-file tool output',
    });
  });

  it('replace_file_content 步骤经 AntigravitySubagentTranscriptTailer + buildTranscriptMessages 自动还原 EditCard diff', () => {
    const root4 = makeTempDir();
    const childId = 'dddddddd-0000-4000-8000-000000000004';
    const { file: full4 } = makeTranscriptFile(childId, root4, 'transcript_full.jsonl');
    writeFileSync(
      full4,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              result_step_index: 2,
              name: 'replace_file_content',
              args: {
                TargetFile: '/repo/src/target.ts',
                TargetContent: 'const x = 1;',
                ReplacementContent: 'const x = 2;\nconst y = 3;',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Edited /repo/src/target.ts',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const tailer = new AntigravitySubagentTranscriptTailer(() => ({
      cwd: () => '/repo',
      acpArgs: () => ['acp'],
      env: () => ({ HOME: root4, USERPROFILE: root4 }),
      pollMs: () => 50,
      isDisposed: () => false,
      onProgress: () => undefined,
    }));
    tailer.track('call-ag-edit', [childId]);
    const settled = tailer.settleChild(childId, true);
    tailer.dispose();
    const built = buildTranscriptMessages(settled?.transcript ?? [], { closed: true }).filter(
      (m) => m.kind === 'tool_call',
    );
    expect(built).toHaveLength(1);
    expect(built[0]).toMatchObject({
      kind: 'tool_call',
      toolKind: 'edit',
      locations: ['/repo/src/target.ts'],
      content: {
        diff: {
          path: '/repo/src/target.ts',
          oldText: 'const x = 1;',
          newText: 'const x = 2;\nconst y = 3;',
        },
      },
    });
  });
});
