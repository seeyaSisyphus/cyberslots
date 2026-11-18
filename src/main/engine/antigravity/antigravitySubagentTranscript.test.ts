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

import type { SubagentTranscriptEntry } from '@shared/types';
import {
  ANTIGRAVITY_SUBAGENT_FILE_MAX_BYTES,
  AntigravitySubagentTranscriptTailer,
  antigravitySlotTranscriptContext,
  antigravitySubagentTranscriptPath,
  describeAntigravityTranscriptToolCall,
  readAntigravitySubagentTranscriptFile,
  readAntigravitySubagentTranscriptForSession,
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
