/**
 * Changes 跨会话历史补账误归因、存量 E3 自愈、回退保护与并发恢复单飞回归测试。
 *
 * 对应真实故障（共享工作区下空闲会话 A 经历史 shell 补账把 B/C 已认领文件写成 E3，
 * 且误落盘后 `isForeignPath` 对 E3 直接放行导致长期残留与误报「2 sessions」）。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-ct-hist-recovery-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import type { EngineId, UnifiedMessage } from '@shared/types';
import { log } from '../log/logger';
import { ChangeTracker } from './changeTracker';
import {
  buildPathIndex,
  isBlockedForeignRevertTarget,
  isForeignHistoricalE3Path,
  pruneForeignHistoricalE3Entries,
  recoverHistoricalChangeEvidence,
} from './changeTrackerHistorical';
import { normRel } from './changeTrackerSemantic';
import type { PendingTurn, SessionState } from './changeTrackerTypes';
import { gitBlobHashHex } from './shadowGit';
import { SessionManager } from './SessionManager';
import {
  changeTrackerSeam,
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

function makeSM(): SessionManager {
  return createTestSessionManager(userData, {
    shadowGit: {
      maxFiles: 200_000,
      maxBytes: 4 * 1024 ** 3,
      minFreeBytes: 0,
      maxRepoBytes: 2 * 1024 ** 3,
      allowDriveRoot: false,
    },
  }).sm;
}

function injectSession(
  sm: SessionManager,
  id: string,
  cwd: string,
  opts?: { engine?: EngineId; status?: 'idle' | 'closed' | 'running'; archived?: boolean; workspaceRoots?: string[] },
): void {
  const live = createTestLiveSession(
    makeTestSessionMeta(id, opts?.engine ?? 'dsh', {
      cwd,
      modelId: 'glm',
      ...(opts?.archived ? { archived: true } : {}),
      ...(opts?.workspaceRoots ? { workspaceRoots: opts.workspaceRoots } : {}),
    }),
  );
  live.meta.status = opts?.status ?? 'idle';
  sessionManagerSeam(sm).sessions.set(id, live);
}

function executeMessage(id: string, command: string, turnId = 1): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: id,
    toolKind: 'execute',
    title: 'shell',
    status: 'completed',
    createdAt: Date.now(),
    content: { command },
  };
}

function writeFileDeep(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function readLedgerJson(sessionId: string): {
  baselineHash?: string | null;
  touched?: Record<string, number>;
  evidence?: Record<string, string>;
  accepted?: Record<string, unknown>;
  settledPaths?: Record<string, { lastModifiedAt: number; evictedAt: number }>;
  auditTurns?: Array<{ ts: number; files: string[]; root?: string }>;
  suspectTurns?: Array<{ ts: number; files: string[]; root?: string }>;
  turns?: Array<{ files: string[]; eventFiles?: string[]; root?: string }>;
} {
  return JSON.parse(readFileSync(join(userData, 'changes', `${sessionId}.json`), 'utf8')) as {
    baselineHash?: string | null;
    touched?: Record<string, number>;
    evidence?: Record<string, string>;
    accepted?: Record<string, unknown>;
    settledPaths?: Record<string, { lastModifiedAt: number; evictedAt: number }>;
    auditTurns?: Array<{ ts: number; files: string[]; root?: string }>;
    suspectTurns?: Array<{ ts: number; files: string[]; root?: string }>;
    turns?: Array<{ files: string[]; eventFiles?: string[]; root?: string }>;
  };
}

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ChangeTracker 历史 shell 补账跨会话避让与存量自愈', () => {
  let rootSeq = 0;
  function mkRoot(name: string): string {
    rootSeq += 1;
    const dir = join(userData, `ws-${rootSeq}-${name}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  beforeAll(() => {
    mkdirSync(join(userData, 'changes'), { recursive: true });
  });

  it('1. 核心反例：B(E2) 与 C(E3回合) 已认领文件，空闲会话 A 历史 shell 指向同路径时不得误挂且输出避让摘要日志', async () => {
    const root = mkRoot('core-counterexample');
    const htmlPath = join(root, 'hifi-admin-prototype-eli5.html');
    const pluginPath = join(root, '.opencode', 'plugins', 'inject-subagent-context.js');
    const templateTestPath = join(root, 'packages', 'cli', 'test', 'regression.test.ts');
    writeFileDeep(pluginPath, 'export const v = 0;\n');
    writeFileDeep(templateTestPath, 'export const t = 0;\n');

    const sm = makeSM();
    injectSession(sm, 'sess-a', root);
    injectSession(sm, 'sess-b', root);
    injectSession(sm, 'sess-c', root);
    const changes = sessionManagerSeam(sm).changes;

    // A 在 B/C 改动前建立基线，且自己没有编辑这些文件。
    await changes.onTurnStart('sess-a', root);
    await changes.scanTurnEnd('sess-a', root);

    // B 通过 E2 两回合创建并修改 hifi-admin-prototype-eli5.html。
    await changes.onTurnStart('sess-b', root);
    writeFileDeep(htmlPath, '<html><body>v1</body></html>\n');
    changes.noteEdit('sess-b', htmlPath, root, { toolCallId: 'b-e1', status: 'completed' });
    await changes.scanTurnEnd('sess-b', root);
    await changes.onTurnStart('sess-b', root);
    writeFileDeep(htmlPath, '<html><body>v2</body></html>\n');
    changes.noteEdit('sess-b', htmlPath, root, { toolCallId: 'b-e2', status: 'completed' });
    await changes.scanTurnEnd('sess-b', root);

    // C 通过实时 E3 回合修改 plugin、通过 E2 回合修改 regression.test.ts。
    await changes.onTurnStart('sess-c', root);
    changes.noteFileCapable('sess-c', 'c-sh', 'in_progress', 'shell');
    changes.noteShellPaths('sess-c', [pluginPath], root, { toolCallId: 'c-sh' });
    writeFileDeep(pluginPath, 'export const v = 1;\n');
    changes.noteFileCapable('sess-c', 'c-sh', 'completed', 'shell');
    writeFileDeep(templateTestPath, 'export const t = 1;\n');
    changes.noteEdit('sess-c', templateTestPath, root, { toolCallId: 'c-e1', status: 'completed' });
    await changes.scanTurnEnd('sess-c', root);

    const secretCmdToken = 'SENSITIVE_COMMAND_PAYLOAD_DO_NOT_LOG';
    vi.spyOn(sessionManagerSeam(sm).messageStore, 'getHydratedAsync').mockImplementation(async (sid) =>
      sid === 'sess-a'
        ? [
            executeMessage(
              'a-sh-1',
              `touch hifi-admin-prototype-eli5.html .opencode/plugins/inject-subagent-context.js packages/cli/test/regression.test.ts # ${secretCmdToken}`,
            ),
          ]
        : [],
    );
    const infoSpy = vi.spyOn(log, 'info');
    const noteSpy = vi.spyOn(changes, 'noteShellEvidence');

    const listA = await sm.changesList('sess-a');
    expect(listA).toEqual([]);
    expect(noteSpy.mock.results.flatMap((r) => (r.type === 'return' ? (r.value as string[]) : []))).toEqual([]);

    // A 台账不得落盘任何错误 E3。
    const ledgerA = readLedgerJson('sess-a');
    expect(ledgerA.touched?.[htmlPath]).toBeUndefined();
    expect(ledgerA.evidence?.[htmlPath]).toBeUndefined();
    expect(ledgerA.touched?.[pluginPath]).toBeUndefined();
    expect(ledgerA.touched?.[templateTestPath]).toBeUndefined();

    // B 与 C 清单不变且 sessions 计数恒为 1（不出现「2 sessions」）。
    const listB = await sm.changesList('sess-b');
    expect(listB).toHaveLength(1);
    expect(listB[0]).toMatchObject({ path: htmlPath, sessions: 1 });

    const listC = await sm.changesList('sess-c');
    expect(new Set(listC.map((e) => e.path))).toEqual(new Set([pluginPath, templateTestPath]));
    expect(listC.every((e) => e.sessions === 1)).toBe(true);

    // 诊断日志必须包含避让原因摘要，且绝不记录命令正文。
    const skipLogs = infoSpy.mock.calls.filter(
      ([scope, msg]) => scope === 'changes' && msg === 'historical recovery skipped: ledgered-by-other',
    );
    expect(skipLogs.length).toBeGreaterThanOrEqual(3);
    expect(skipLogs.map(([, , data]) => (data as { rel?: string })?.rel).sort()).toEqual([
      '.opencode/plugins/inject-subagent-context.js',
      'hifi-admin-prototype-eli5.html',
      'packages/cli/test/regression.test.ts',
    ]);
    for (const [, , data] of infoSpy.mock.calls) {
      expect(JSON.stringify(data ?? {})).not.toContain(secretCmdToken);
    }
  }, 60000);

  it('2. 目录/全仓/glob 路径：历史 shell 指向 `.` 或目录时不得批量认领他方文件，但保留本会话独立改动', async () => {
    const root = mkRoot('dir-dot-glob');
    const aHtml = join(root, 'hifi-admin-prototype-eli5.html');
    const aPkg = join(root, 'packages', 'cli', 'src', 'a.ts');
    const bOwn = join(root, 'packages', 'cli', 'src', 'b-own.ts');
    writeFileDeep(aPkg, 'export const a = 0;\n');
    writeFileDeep(bOwn, 'export const b = 0;\n');

    const sm = makeSM();
    injectSession(sm, 'owner-a', root);
    injectSession(sm, 'shell-b', root);
    const changes = sessionManagerSeam(sm).changes;

    await changes.onTurnStart('shell-b', root);
    await changes.scanTurnEnd('shell-b', root);

    // A 认领 aHtml 与 aPkg。
    await changes.onTurnStart('owner-a', root);
    writeFileDeep(aHtml, '<html/>\n');
    writeFileDeep(aPkg, 'export const a = 1;\n');
    changes.noteEdit('owner-a', aHtml, root, { toolCallId: 'a1', status: 'completed' });
    changes.noteEdit('owner-a', aPkg, root, { toolCallId: 'a2', status: 'completed' });
    await changes.scanTurnEnd('owner-a', root);

    // B 自己的改动无回合记录（模拟历史未落账 shell 改动）。
    writeFileDeep(bOwn, 'export const b = 1;\n');

    vi.spyOn(sessionManagerSeam(sm).messageStore, 'getHydratedAsync').mockImplementation(async (sid) =>
      sid === 'shell-b'
        ? [
            executeMessage('b-dot', 'prettier --write .'),
            executeMessage('b-dir', 'cp -r tmp packages/cli'),
          ]
        : [],
    );

    // 直接校验 noteShellEvidence 本身已避让（而不是先错写再被 list 自愈掩盖）。
    const noteSpy = vi.spyOn(changes, 'noteShellEvidence');
    await sm.changesList('shell-b');
    await vi.waitFor(async () => {
      const listB = await sm.changesList('shell-b');
      expect(listB.map((e) => e.path)).toEqual([bOwn]);
    }, { timeout: 30_000 });
    expect(noteSpy.mock.results.flatMap((r) => (r.type === 'return' ? (r.value as string[]) : []))).toEqual([bOwn]);

    const listA = await sm.changesList('owner-a');
    expect(new Set(listA.map((e) => e.path))).toEqual(new Set([aHtml, aPkg]));
    expect(listA.every((e) => e.sessions === 1)).toBe(true);
  }, 60000);

  it('3. 真实共同编辑正向用例：A、B 均有真实直接编辑（E2）时仍显示 sessions = 2', async () => {
    const root = mkRoot('real-co-edit');
    const sharedFile = join(root, 'co-edited.ts');
    writeFileDeep(sharedFile, 'line1\nline2\nline3\n');

    const sm = makeSM();
    injectSession(sm, 'co-a', root);
    injectSession(sm, 'co-b', root);
    const changes = sessionManagerSeam(sm).changes;

    await changes.onTurnStart('co-a', root);
    writeFileDeep(sharedFile, 'line1-A\nline2\nline3\n');
    changes.noteEdit('co-a', sharedFile, root, { toolCallId: 'ea', status: 'completed' });
    await changes.scanTurnEnd('co-a', root);

    await changes.onTurnStart('co-b', root);
    writeFileDeep(sharedFile, 'line1-A\nline2\nline3-B\n');
    changes.noteEdit('co-b', sharedFile, root, { toolCallId: 'eb', status: 'completed' });
    await changes.scanTurnEnd('co-b', root);

    const listA = await sm.changesList('co-a');
    const listB = await sm.changesList('co-b');
    expect(listA.find((e) => e.path === sharedFile)?.sessions).toBe(2);
    expect(listB.find((e) => e.path === sharedFile)?.sessions).toBe(2);
  }, 60000);

  it('4. 幂等：重复执行历史恢复不覆盖 touched 时间戳、不降级 E2、不重新打开已接受（含目录/`.` 命令）或已回退条目', async () => {
    const root = mkRoot('idempotent');
    const e3File = join(root, 'solo-shell.ts');
    const e2File = join(root, 'direct-edit.ts');
    const acceptedFile = join(root, 'accepted-shell.ts');
    const revertedFile = join(root, 'reverted-shell.ts');
    writeFileDeep(e3File, 's0\n');
    writeFileDeep(e2File, 'd0\n');
    writeFileDeep(acceptedFile, 'acc0\n');
    writeFileDeep(revertedFile, 'rev0\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('idem-s', root);
    writeFileDeep(e2File, 'd1\n');
    tracker.noteEdit('idem-s', e2File, root, { toolCallId: 'e2-1', status: 'completed' });
    writeFileDeep(acceptedFile, 'acc1\n');
    tracker.noteEdit('idem-s', acceptedFile, root, { toolCallId: 'acc-1', status: 'completed' });
    writeFileDeep(revertedFile, 'rev1\n');
    tracker.noteEdit('idem-s', revertedFile, root, { toolCallId: 'rev-1', status: 'completed' });
    await tracker.scanTurnEnd('idem-s', root);

    // 接受 acceptedFile、回退 revertedFile，另留一个仅靠历史 shell 补账的 e3File。
    await tracker.accept('idem-s', root, acceptedFile);
    await tracker.revert('idem-s', root, revertedFile);
    writeFileDeep(e3File, 's1\n');

    const msgs: UnifiedMessage[] = [
      executeMessage('m1', 'touch solo-shell.ts direct-edit.ts accepted-shell.ts reverted-shell.ts'),
      executeMessage('m2', 'prettier --write .'),
    ];

    const first = await recoverHistoricalChangeEvidence(tracker, 'idem-s', root, msgs);
    expect(first.added).toBe(1);
    const ledgerAfter1 = readLedgerJson('idem-s');
    const e3Ts1 = ledgerAfter1.touched?.[e3File];
    const e2Ts1 = ledgerAfter1.touched?.[e2File];
    expect(typeof e3Ts1).toBe('number');
    expect(ledgerAfter1.evidence?.[e3File]).toBe('E3');
    expect(ledgerAfter1.evidence?.[e2File]).toBe('E2');
    expect(ledgerAfter1.touched?.[acceptedFile]).toBeUndefined();
    expect(ledgerAfter1.touched?.[revertedFile]).toBeUndefined();

    // 再次直接执行历史恢复（含直接调用 noteShellEvidence with `.`）必须完全幂等。
    await new Promise((r) => setTimeout(r, 15));
    const second = await recoverHistoricalChangeEvidence(tracker, 'idem-s', root, msgs);
    expect(second.added).toBe(0);
    tracker.noteShellEvidence('idem-s', '.', root, ['solo-shell.ts', 'direct-edit.ts', 'accepted-shell.ts']);

    const ledgerAfter2 = readLedgerJson('idem-s');
    expect(ledgerAfter2.touched?.[e3File]).toBe(e3Ts1);
    expect(ledgerAfter2.touched?.[e2File]).toBe(e2Ts1);
    expect(ledgerAfter2.evidence?.[e2File]).toBe('E2');
    expect(ledgerAfter2.touched?.[acceptedFile]).toBeUndefined();
    expect(ledgerAfter2.touched?.[revertedFile]).toBeUndefined();

    const listed = await tracker.list('idem-s', root);
    expect(listed.find((e) => e.path === acceptedFile)?.status).toBe('accepted');
    expect(listed.find((e) => e.path === revertedFile)).toBeUndefined();
    expect(listed.find((e) => e.path === e3File)?.status).toBe('modified');
    expect(listed.find((e) => e.path === e2File)?.status).toBe('modified');

    // 回退后的文件若随后被另一会话修改（重新进入 baselineChangedPaths），历史恢复也不得重挂给 idem-s。
    await tracker.onTurnStart('later-other', root);
    writeFileDeep(revertedFile, 'rev-by-other\n');
    tracker.noteEdit('later-other', revertedFile, root, { toolCallId: 'o1', status: 'completed' });
    await tracker.scanTurnEnd('later-other', root);
    const third = await recoverHistoricalChangeEvidence(tracker, 'idem-s', root, msgs);
    expect(third.added).toBe(0);
    expect((await tracker.list('idem-s', root)).find((e) => e.path === revertedFile)).toBeUndefined();
  }, 60000);

  it('5. 存量坏台账自愈（含跨重启未打开兄弟会话、B 已接受 E2、以及先看 B 再看 A）：只修台账、磁盘零改写', async () => {
    const root = mkRoot('self-heal-restart');
    const htmlPath = join(root, 'hifi-admin-prototype-eli5.html');
    const acceptedHtml = join(root, 'accepted-by-b.html');
    const pluginPath = join(root, '.opencode', 'plugins', 'session-start.js');
    const soloLegitPath = join(root, 'solo-historical.txt');
    writeFileDeep(pluginPath, 'init\n');
    writeFileDeep(soloLegitPath, 'solo0\n');

    // 第一阶段：用原始进程建立真实基线与 B/C 回合。
    const writerSm = makeSM();
    injectSession(writerSm, 'heal-a', root);
    injectSession(writerSm, 'heal-b', root);
    injectSession(writerSm, 'heal-c', root);
    const writerChanges = sessionManagerSeam(writerSm).changes;

    await writerChanges.onTurnStart('heal-a', root);
    await writerChanges.scanTurnEnd('heal-a', root);

    await writerChanges.onTurnStart('heal-b', root);
    writeFileDeep(htmlPath, '<html>real-b-content</html>\n');
    writeFileDeep(acceptedHtml, '<html>accepted-b-content</html>\n');
    writerChanges.noteEdit('heal-b', htmlPath, root, { toolCallId: 'hb1', status: 'completed' });
    writerChanges.noteEdit('heal-b', acceptedHtml, root, { toolCallId: 'hb2', status: 'completed' });
    await writerChanges.scanTurnEnd('heal-b', root);
    await writerChanges.accept('heal-b', root, acceptedHtml);

    await writerChanges.onTurnStart('heal-c', root);
    writerChanges.noteFileCapable('heal-c', 'hc-sh', 'in_progress', 'shell');
    writerChanges.noteShellPaths('heal-c', [pluginPath], root, { toolCallId: 'hc-sh' });
    writeFileDeep(pluginPath, 'updated-by-c\n');
    writerChanges.noteFileCapable('heal-c', 'hc-sh', 'completed', 'shell');
    await writerChanges.scanTurnEnd('heal-c', root);

    writeFileDeep(soloLegitPath, 'solo1\n');

    // 人为构造与 Windows 现场同形态的存量坏台账：A 只有 touched + E3，无对应 turns/lastWriteHash。
    const rawLedgerA = readLedgerJson('heal-a');
    rawLedgerA.touched = {
      [htmlPath]: 1796692003923,
      [acceptedHtml]: 1796692003923,
      [pluginPath]: 1796692003923,
      [soloLegitPath]: 1796692003923,
    };
    rawLedgerA.evidence = {
      [htmlPath]: 'E3',
      [acceptedHtml]: 'E3',
      [pluginPath]: 'E3',
      [soloLegitPath]: 'E3',
    };
    rawLedgerA.turns = [];
    writeFileSync(join(userData, 'changes', 'heal-a.json'), JSON.stringify(rawLedgerA));

    // 子校验 A：重启后的全新 SessionManager 先打开 B（未打开 A），B 立刻看到 sessions = 1 而非 2。
    const smViewBFirst = makeSM();
    injectSession(smViewBFirst, 'heal-a', root, { status: 'closed' });
    injectSession(smViewBFirst, 'heal-b', root, { status: 'closed' });
    injectSession(smViewBFirst, 'heal-c', root, { status: 'closed' });
    const listBFirst = await smViewBFirst.changesList('heal-b');
    expect(listBFirst.find((e) => e.path === htmlPath)?.sessions).toBe(1);

    // 子校验 B：重启后的全新 SessionManager 先打开 A（未打开 B/C，且 A 处于 idle 触发历史恢复）：
    // A 必须自动按需加载兄弟台账并自愈清除 3 条误挂 E3，同时保留无他方归属的 soloLegitPath。
    const smRestarted = makeSM();
    injectSession(smRestarted, 'heal-a', root, { status: 'idle' });
    injectSession(smRestarted, 'heal-b', root, { status: 'closed' });
    injectSession(smRestarted, 'heal-c', root, { status: 'closed' });
    vi.spyOn(sessionManagerSeam(smRestarted).messageStore, 'getHydratedAsync').mockResolvedValue([
      executeMessage('old-dot', 'prettier --write .'),
    ]);

    const listA = await smRestarted.changesList('heal-a');
    expect(listA.map((e) => e.path)).toEqual([soloLegitPath]);

    // 持久化台账已物理清掉误挂条目，且三份磁盘文件内容原封不动。
    const healedA = readLedgerJson('heal-a');
    expect(healedA.touched?.[htmlPath]).toBeUndefined();
    expect(healedA.evidence?.[htmlPath]).toBeUndefined();
    expect(healedA.touched?.[acceptedHtml]).toBeUndefined();
    expect(healedA.touched?.[pluginPath]).toBeUndefined();
    expect(healedA.touched?.[soloLegitPath]).toBe(1796692003923);

    expect(readFileSync(htmlPath, 'utf8')).toBe('<html>real-b-content</html>\n');
    expect(readFileSync(acceptedHtml, 'utf8')).toBe('<html>accepted-b-content</html>\n');
    expect(readFileSync(pluginPath, 'utf8')).toBe('updated-by-c\n');
    expect(readFileSync(soloLegitPath, 'utf8')).toBe('solo1\n');
  }, 60000);

  it('6. 回退安全：即使坏台账被人为保留（且 A 已 accept 目标文件），B 的单文件回退、全量回退与 undo 均不得撤销 A 的内容', async () => {
    const root = mkRoot('revert-safety');
    const touchedByA = join(root, 'owned-touched.ts');
    const acceptedByA = join(root, 'owned-accepted.ts');
    writeFileDeep(touchedByA, 'base-touched\n');
    writeFileDeep(acceptedByA, 'base-accepted\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('safe-b', root);
    await tracker.markPrompt('safe-b', root, 'mark-b1');
    await tracker.scanTurnEnd('safe-b', root);

    // A 真实修改两个文件，并接受其中一个（使其仅留在 A.accepted，不在 A.touched）。
    await tracker.onTurnStart('safe-a', root);
    writeFileDeep(touchedByA, 'A-touched-real\n');
    writeFileDeep(acceptedByA, 'A-accepted-real\n');
    tracker.noteEdit('safe-a', touchedByA, root, { toolCallId: 'sa1', status: 'completed' });
    tracker.noteEdit('safe-a', acceptedByA, root, { toolCallId: 'sa2', status: 'completed' });
    await tracker.scanTurnEnd('safe-a', root);
    await tracker.accept('safe-a', root, acceptedByA);

    // 人为把两个文件以无回合 E3 写回 B 的磁盘台账，并用新实例直接触发回退（不先调 list）。
    const injectBadLedger = (): ChangeTracker => {
      const ledgerB = readLedgerJson('safe-b');
      const now = Date.now();
      ledgerB.touched = { [touchedByA]: now, [acceptedByA]: now };
      ledgerB.evidence = { [touchedByA]: 'E3', [acceptedByA]: 'E3' };
      ledgerB.turns = [];
      writeFileSync(join(userData, 'changes', 'safe-b.json'), JSON.stringify(ledgerB));
      const fresh = new ChangeTracker();
      fresh.siblingSessionsForRoot = () => ['safe-a', 'safe-b'];
      return fresh;
    };

    // 6a. 单文件非强制回退（包括 A 已 accept、仅 A.accepted 持有的文件）必须拒动进 conflicts。
    const tSingle = injectBadLedger();
    const rTouched = await tSingle.revert('safe-b', root, touchedByA, false);
    expect(rTouched.reverted).toEqual([]);
    expect(rTouched.conflicts).toContain(touchedByA);
    const rAccepted = await tSingle.revert('safe-b', root, acceptedByA, false);
    expect(rAccepted.reverted).toEqual([]);
    expect(rAccepted.conflicts).toContain(acceptedByA);
    expect(readFileSync(touchedByA, 'utf8')).toBe('A-touched-real\n');
    expect(readFileSync(acceptedByA, 'utf8')).toBe('A-accepted-real\n');

    // 6b. undoPreview 与 undoRevert 必须把两者标为 shared-no-attribution 并保持磁盘不变。
    const tUndo = injectBadLedger();
    const preview = await tUndo.undoPreview('safe-b', root, 'mark-b1');
    expect(preview?.files).toEqual([]);
    expect(preview?.skipped?.[touchedByA]).toBe('shared-no-attribution');
    expect(preview?.skipped?.[acceptedByA]).toBe('shared-no-attribution');
    const undoRes = await tUndo.undoRevert('safe-b', root, 'mark-b1');
    expect(undoRes.reverted).toEqual([]);
    expect(readFileSync(touchedByA, 'utf8')).toBe('A-touched-real\n');
    expect(readFileSync(acceptedByA, 'utf8')).toBe('A-accepted-real\n');

    // 6c. 整批回退（哪怕 force=true）先自愈剔除无回合误挂 E3，不得误撤 A 的文件。
    const tBulk = injectBadLedger();
    const rBulk = await tBulk.revert('safe-b', root, undefined, true);
    expect(rBulk.reverted).toEqual([]);
    expect(readFileSync(touchedByA, 'utf8')).toBe('A-touched-real\n');
    expect(readFileSync(acceptedByA, 'utf8')).toBe('A-accepted-real\n');

    // 6d. 单文件强制回退（force=true）即使绕过 list() 直接调用，也不得覆盖 A 的 touched 或 accepted 文件。
    const tSingleForce = injectBadLedger();
    const rForceTouched = await tSingleForce.revert('safe-b', root, touchedByA, true);
    expect(rForceTouched.reverted).toEqual([]);
    expect(rForceTouched.conflicts).toContain(touchedByA);
    const rForceAccepted = await tSingleForce.revert('safe-b', root, acceptedByA, true);
    expect(rForceAccepted.reverted).toEqual([]);
    expect(rForceAccepted.conflicts).toContain(acceptedByA);
    expect(readFileSync(touchedByA, 'utf8')).toBe('A-touched-real\n');
    expect(readFileSync(acceptedByA, 'utf8')).toBe('A-accepted-real\n');

    // 6e. 已经被 list() 自愈清出 touched 后，延迟/陈旧的单文件 force=true 也不得按无主基线回退。
    const rStaleForce = await tSingleForce.revert('safe-b', root, touchedByA, true);
    expect(rStaleForce.reverted).toEqual([]);
    expect(rStaleForce.conflicts).toContain(touchedByA);
    expect(readFileSync(touchedByA, 'utf8')).toBe('A-touched-real\n');
  }, 60000);

  it('7. 并发首次读取单飞：多个并行 changesList 只执行一次历史补账且返回一致结果', async () => {
    const root = mkRoot('concurrent-singleflight');
    const ownFile = join(root, 'singleflight-own.ts');
    writeFileDeep(ownFile, 'v0\n');

    const sm = makeSM();
    injectSession(sm, 'sf-s', root, { status: 'idle' });
    const changes = sessionManagerSeam(sm).changes;
    await changes.onTurnStart('sf-s', root);
    await changes.scanTurnEnd('sf-s', root);
    writeFileDeep(ownFile, 'v1\n');

    let releaseHydrate!: () => void;
    const hydrateGate = new Promise<void>((resolve) => {
      releaseHydrate = resolve;
    });
    const hydrateSpy = vi
      .spyOn(sessionManagerSeam(sm).messageStore, 'getHydratedAsync')
      .mockImplementation(async () => {
        await hydrateGate;
        return [executeMessage('sf-cmd', 'touch singleflight-own.ts')];
      });
    const baselineSpy = vi.spyOn(changes, 'baselineChangedPaths');

    const p1 = sm.changesList('sf-s');
    const p2 = sm.changesList('sf-s');
    const p3 = sm.changesList('sf-s');
    const p4 = sm.changesList('sf-s');

    // 给事件循环一拍，确保全部并发调用都已进入单飞门禁。
    await new Promise((r) => setTimeout(r, 20));
    releaseHydrate();

    await Promise.all([p1, p2, p3, p4]);
    await vi.waitFor(async () => {
      expect(baselineSpy).toHaveBeenCalledTimes(1);
      const after = await sm.changesList('sf-s');
      expect(after.map((e) => e.path)).toEqual([ownFile]);
    }, { timeout: 30_000 });
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
  }, 60000);

  it('8. 跨工作区回合隔离：不同工作区同名相对路径的回合与在途缓冲不得互相屏蔽或误自愈', async () => {
    const root1 = mkRoot('repo-one');
    const root2 = mkRoot('repo-two');
    const file1 = join(root1, 'index.html');
    const file2 = join(root2, 'index.html');
    writeFileDeep(file1, 'r1-v0\n');
    writeFileDeep(file2, 'r2-v0\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('r1-s', root1);
    writeFileDeep(file1, 'r1-v1\n');
    tracker.noteEdit('r1-s', file1, root1, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('r1-s', root1);

    await tracker.onTurnStart('r2-s', root2);
    await tracker.scanTurnEnd('r2-s', root2);
    writeFileDeep(file2, 'r2-v1\n');

    // 8a. 重载到新实例（sessionRoots 为空，只能靠路径与 root 归属隔离）。
    const reloaded = new ChangeTracker();
    reloaded.siblingSessionsForRoot = () => ['r1-s', 'r2-s'];
    await recoverHistoricalChangeEvidence(reloaded, 'r2-s', root2, [executeMessage('r2-sh', 'touch index.html')]);

    const list2 = await reloaded.list('r2-s', root2);
    expect(list2.map((e) => e.path)).toEqual([file2]);
    expect(list2[0]?.sessions).toBe(1);

    // 8b. 当 r1-s 正在 root1 开启新的在途回合（pendingTurns 持有 'index.html'）时，
    // root2 的 r2-s 执行 list() 不得把 r2-s 的合法历史 E3 误自愈删除，也不得阻断历史补账。
    await reloaded.onTurnStart('r1-s', root1);
    reloaded.noteEdit('r1-s', file1, root1, { toolCallId: 'e1-live', status: 'in_progress' });
    const list2WhileR1Pending = await reloaded.list('r2-s', root2);
    expect(list2WhileR1Pending.map((e) => e.path)).toEqual([file2]);
  }, 60000);

  it('9. 存量自愈补全：他方「E3回合+accepted」「>200回合截断E3」可自愈与防强撤；他方已revert后不再幽灵阻断', async () => {
    const root = mkRoot('accepted-e3-and-truncated');
    const accE3File = join(root, 'accepted-e3.ts');
    const truncE3File = join(root, 'truncated-e3.ts');
    const revertedE2File = join(root, 'reverted-by-b.ts');
    writeFileDeep(accE3File, 'acc0\n');
    writeFileDeep(truncE3File, 'trunc0\n');
    writeFileDeep(revertedE2File, 'rev0\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('victim-a', root);
    await tracker.scanTurnEnd('victim-a', root);

    // B 通过真实 shell E3 回合修改 accE3File 与 truncE3File，并真实 E2 修改 revertedE2File。
    await tracker.onTurnStart('owner-b', root);
    tracker.noteFileCapable('owner-b', 'b-sh1', 'in_progress', 'shell');
    tracker.noteShellPaths('owner-b', [accE3File, truncE3File], root, { toolCallId: 'b-sh1' });
    writeFileDeep(accE3File, 'acc-by-b\n');
    writeFileDeep(truncE3File, 'trunc-by-b\n');
    tracker.noteFileCapable('owner-b', 'b-sh1', 'completed', 'shell');
    writeFileDeep(revertedE2File, 'rev-by-b\n');
    tracker.noteEdit('owner-b', revertedE2File, root, { toolCallId: 'b-e2', status: 'completed' });
    await tracker.scanTurnEnd('owner-b', root);

    // 1) B 接受 accE3File（dropTurnFiles 会从 turns 清掉该文件，仅留 B.accepted + B.lastWriteHash）；
    // 2) B 回退 revertedE2File（已不再持有，仅留 B.lastWriteHash/evidence 残痕）；
    // 3) 模拟 B 后续超过 MAX_TURNS(200) 回合把 truncE3File 的 TurnRecord 截断出 turns[]。
    await tracker.accept('owner-b', root, accE3File);
    await tracker.revert('owner-b', root, revertedE2File);
    const ledgerB = readLedgerJson('owner-b');
    ledgerB.turns = [];
    writeFileSync(join(userData, 'changes', 'owner-b.json'), JSON.stringify(ledgerB));

    // A 错误持有 accE3File 与 truncE3File 的无回合历史 E3，且尝试单文件 force=true 回退。
    const ledgerA = readLedgerJson('victim-a');
    ledgerA.touched = { [accE3File]: 1000, [truncE3File]: 1000 };
    ledgerA.evidence = { [accE3File]: 'E3', [truncE3File]: 'E3' };
    ledgerA.turns = [];
    writeFileSync(join(userData, 'changes', 'victim-a.json'), JSON.stringify(ledgerA));

    // 9a. 单文件 force=true 必须拒动且保留 B 内容。
    const reloadedForce = new ChangeTracker();
    reloadedForce.siblingSessionsForRoot = () => ['victim-a', 'owner-b'];
    const rAcc = await reloadedForce.revert('victim-a', root, accE3File, true);
    const rTrunc = await reloadedForce.revert('victim-a', root, truncE3File, true);
    expect(rAcc.reverted).toEqual([]);
    expect(rTrunc.reverted).toEqual([]);
    expect(readFileSync(accE3File, 'utf8')).toBe('acc-by-b\n');
    expect(readFileSync(truncE3File, 'utf8')).toBe('trunc-by-b\n');

    // 9b. A 再跑历史补账：revertedE2File 已由 B 回退且外部再次修改，不得被 B 幽灵阻断；accE3File/truncE3File 不得重挂。
    writeFileDeep(revertedE2File, 'edited-later-for-a\n');
    const reloadedList = new ChangeTracker();
    reloadedList.siblingSessionsForRoot = () => ['victim-a', 'owner-b'];
    await recoverHistoricalChangeEvidence(reloadedList, 'victim-a', root, [
      executeMessage('a-rec', 'touch accepted-e3.ts truncated-e3.ts reverted-by-b.ts'),
    ]);
    const listA = await reloadedList.list('victim-a', root);
    expect(listA.map((e) => e.path)).toEqual([revertedE2File]);
  }, 60000);

  it('10. Windows 大小写/混合斜杠隔离与多根工作区 absorb 回合及 legacy 无根回合隔离', async () => {
    const winRoot = 'C:\\Repo';
    const otherWinRoot = 'D:\\OtherRepo';
    const mkState = (over?: Partial<SessionState>): SessionState => ({
      baselineHash: '0'.repeat(40),
      touched: new Map(),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map(),
      nextTurnSeq: 1,
      ...over,
    });

    // B 持有 C:\Repo\Src\App.ts（E2 + 回合 'Src/App.ts'）；
    // A 的坏台账是 c:/repo/src/app.ts（历史 E3，无回合）；
    // M（多根工作区 cwd=C:\Repo，workspaceRoots=[C:\Repo, D:\OtherRepo]）有来自 D:\OtherRepo 的 absorbed 回合 'index.html'。
    const stateA = mkState({
      touched: new Map([['c:/repo/src/app.ts', 1000], ['C:\\Repo\\index.html', 2000]]),
      evidence: new Map([['c:/repo/src/app.ts', 'E3'], ['C:\\Repo\\index.html', 'E3']]),
    });
    const stateB = mkState({
      touched: new Map([['C:\\Repo\\Src\\App.ts', 3000]]),
      evidence: new Map([['C:\\Repo\\Src\\App.ts', 'E2']]),
      turns: [{ before: 'a', after: 'b', files: ['Src/App.ts'], ts: 3000, root: winRoot }],
    });
    const stateM = mkState({
      touched: new Map([['D:\\OtherRepo\\index.html', 4000]]),
      evidence: new Map([['D:\\OtherRepo\\index.html', 'E2'], ['C:\\Repo\\index.html', 'E3']]),
      turns: [{ before: 'c', after: 'd', files: ['index.html'], ts: 4000, root: otherWinRoot }],
    });

    const sessions = new Map<string, SessionState>([
      ['win-a', stateA],
      ['win-b', stateB],
      ['win-m', stateM],
    ]);
    const sessionRoots = new Map<string, string>();
    const relOf = (r: string, abs: string): string => normRel(r, abs);
    const index = buildPathIndex(sessions, sessionRoots, winRoot, relOf, () => winRoot);

    // 大小写不同的 C:\Repo\Src\App.ts 与 c:/repo/src/app.ts 必须命中同一索引桶，使 win-a 被判定为 foreign E3；
    // 而 win-m 在 D:\OtherRepo 吸收的 index.html 回合不得污染 C:\Repo\index.html。
    const pendingTurns = new Map<string, PendingTurn>();
    let dirty = false;
    const host = {
      state: (id: string) => sessions.get(id)!,
      pathIndexFor: () => index,
      markLedgerDirty: () => {
        dirty = true;
      },
      persist: () => {},
      sessionRoots,
    };

    expect(
      isForeignHistoricalE3Path(host, pendingTurns, 'win-a', winRoot, 'src/app.ts', 'c:/repo/src/app.ts', index),
    ).toBe(true);
    expect(
      isForeignHistoricalE3Path(host, pendingTurns, 'win-a', winRoot, 'index.html', 'C:\\Repo\\index.html', index),
    ).toBe(false);
    expect(
      isBlockedForeignRevertTarget({
        healedKeys: new Set(),
        sessionState: stateA,
        root: winRoot,
        rel: 'src/app.ts',
        abs: 'c:/repo/src/app.ts',
        ownTurnsCount: 0,
        ledgeredByOther: true,
        isForeign: true,
      }),
    ).toBe(true);

    const healed = pruneForeignHistoricalE3Entries(host, pendingTurns, 'win-a', winRoot, relOf);
    expect(healed).toEqual(['src/app.ts']);
    expect(dirty).toBe(true);
    expect(stateA.touched.has('c:/repo/src/app.ts')).toBe(false);
    expect(stateA.touched.has('C:\\Repo\\index.html')).toBe(true);

    // 10b. 真实 ChangeTracker absorb + 落盘重载（P1-6）：多根 XAgent 从 rootD 吸收到宿主 rootC，
    // 不仅带 root 的 absorbed 回合隔离，旧台账 legacy 无 t.root 回合也按文件归属推断隔离（模棱两可不污染活跃根）。
    const rootC = mkRoot('absorb-root-c');
    const rootD = mkRoot('absorb-root-d');
    const cSame = join(rootC, 'index.html');
    const dSame = join(rootD, 'index.html');
    const cLegOnly = join(rootC, 'c-legacy.ts');
    const dLegOnly = join(rootD, 'd-legacy.ts');
    const cAmb = join(rootC, 'ambig.ts');
    const dAmb = join(rootD, 'ambig.ts');
    writeFileDeep(cSame, 'c0\n');
    writeFileDeep(dSame, 'd0\n');
    writeFileDeep(cLegOnly, 'cl0\n');
    writeFileDeep(dLegOnly, 'dl0\n');
    writeFileDeep(cAmb, 'ca0\n');
    writeFileDeep(dAmb, 'da0\n');

    const absTracker = new ChangeTracker();
    absTracker.siblingSessionsForRoot = () => ['host-multi', 'active-on-c'];
    await absTracker.onTurnStart('host-multi', rootC);
    await absTracker.scanTurnEnd('host-multi', rootC);
    await absTracker.onTurnStart('active-on-c', rootC);
    writeFileDeep(cSame, 'edited-on-c\n');
    await absTracker.onTurnStart('sub-d', rootD);
    writeFileDeep(dSame, 'edited-on-d\n');
    absTracker.noteEdit('sub-d', dSame, rootD, { toolCallId: 'sd1', status: 'completed' });
    await absTracker.scanTurnEnd('sub-d', rootD);
    await absTracker.absorb('host-multi', 'sub-d', rootD);

    // 在宿主台账注入 3 条 legacy t.root === undefined 回合：仅匹配 otherRoot、模棱两可匹配双根、仅匹配 activeRoot。
    const hostState = changeTrackerSeam(absTracker).sessions.get('host-multi')!;
    hostState.accepted.set(dLegOnly, { path: dLegOnly, name: 'd-legacy.ts', ts: 1, status: 'added', adds: 1, dels: 0 });
    hostState.touched.set(dAmb, 2);
    hostState.touched.set(cAmb, 3);
    hostState.touched.set(cLegOnly, 4);
    hostState.turns.push(
      { before: '1'.repeat(40), after: '2'.repeat(40), files: ['d-legacy.ts'], ts: 10 },
      { before: '3'.repeat(40), after: '4'.repeat(40), files: ['ambig.ts'], ts: 11 },
      { before: '5'.repeat(40), after: '6'.repeat(40), files: ['c-legacy.ts'], ts: 12 },
    );
    changeTrackerSeam(absTracker).persist('host-multi');

    const reloadedAbs = new ChangeTracker();
    reloadedAbs.sessionCwdFor = (id) => (id === 'host-multi' ? rootC : id === 'active-on-c' ? rootC : undefined);
    reloadedAbs.sessionWorkspaceRootsFor = (id) => (id === 'host-multi' ? [rootC, rootD] : [rootC]);
    reloadedAbs.siblingSessionsForRoot = () => ['host-multi', 'active-on-c'];
    // 确保 host-multi 已载入并在 rootC 建索引：rootD 的 index.html / d-legacy / ambig 不得冒充 rootC 强持有。
    await reloadedAbs.list('host-multi', rootC);
    const activeState = changeTrackerSeam(reloadedAbs).sessions.get('active-on-c')!;
    activeState.touched.set(cSame, 50);
    activeState.evidence.set(cSame, 'E3');
    activeState.touched.set(dLegOnly.replace(rootD, rootC), 50);
    activeState.evidence.set(dLegOnly.replace(rootD, rootC), 'E3');

    await recoverHistoricalChangeEvidence(reloadedAbs, 'active-on-c', rootC, [
      executeMessage('ac-1', 'touch index.html d-legacy.ts ambig.ts c-legacy.ts'),
    ]);
    // active-on-c 在 rootC 恢复时，host-multi 在 rootD 改过的 index.html 与 legacy rootD 回合不得阻断 rootC 的 index.html/d-legacy。
    const idxC = buildPathIndex(
      changeTrackerSeam(reloadedAbs).sessions,
      new Map([['host-multi', rootC], ['active-on-c', rootC]]),
      rootC,
      relOf,
      reloadedAbs.sessionCwdFor,
      { sessionWorkspaceRootsFor: reloadedAbs.sessionWorkspaceRootsFor },
    );
    expect(idxC.turns.get('index.html')?.some((t) => t.sid === 'host-multi')).toBeFalsy();
    expect(idxC.turns.get('d-legacy.ts')?.some((t) => t.sid === 'host-multi')).toBeFalsy();
    expect(idxC.turns.get('ambig.ts')?.some((t) => t.sid === 'host-multi')).toBeFalsy();
    expect(idxC.turns.get('c-legacy.ts')?.some((t) => t.sid === 'host-multi')).toBe(true);
  }, 60000);

  it('11. 异步竞态防僵尸：recoverHistoricalChanges 挂起期间 delete / idle->running / rebindRoot / undo / close / revert / undoLastRevert 均不得写回台账或复活文件', async () => {
    const root = mkRoot('async-races');

    // 11a. delete 期间挂起：不得复活 <sessionId>.json。
    const targetDel = join(root, 'race-del.ts');
    writeFileDeep(targetDel, 'v0\n');
    const smDel = makeSM();
    injectSession(smDel, 'race-del', root, { status: 'idle' });
    const changesDel = sessionManagerSeam(smDel).changes;
    await changesDel.onTurnStart('race-del', root);
    await changesDel.scanTurnEnd('race-del', root);
    writeFileDeep(targetDel, 'v1\n');

    let releaseDel!: () => void;
    const gateDel = new Promise<void>((resolve) => {
      releaseDel = resolve;
    });
    vi.spyOn(sessionManagerSeam(smDel).messageStore, 'getHydratedAsync').mockImplementationOnce(async () => {
      await gateDel;
      return [executeMessage('d-sh', 'touch race-del.ts')];
    });
    const listDelP = smDel.changesList('race-del');
    await new Promise((r) => setTimeout(r, 15));
    await smDel.delete('race-del');
    releaseDel();
    expect(await listDelP).toEqual([]);
    expect(existsSync(join(userData, 'changes', 'race-del.json'))).toBe(false);

    // 11b. idle -> running（新回合开始）期间挂起：不得污染新回合或写入旧 E3，且未错误置 recovered 标记。
    const targetRun = join(root, 'race-run.ts');
    writeFileDeep(targetRun, 'v0\n');
    const smRun = makeSM();
    injectSession(smRun, 'race-run', root, { status: 'idle' });
    const changesRun = sessionManagerSeam(smRun).changes;
    await changesRun.onTurnStart('race-run', root);
    await changesRun.scanTurnEnd('race-run', root);
    writeFileDeep(targetRun, 'v1\n');

    let releaseRun!: () => void;
    const gateRun = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const runHydrateSpy = vi
      .spyOn(sessionManagerSeam(smRun).messageStore, 'getHydratedAsync')
      .mockImplementationOnce(async () => {
        await gateRun;
        return [executeMessage('r-sh', 'touch race-run.ts')];
      })
      .mockResolvedValueOnce([]);
    const listRunP = smRun.changesList('race-run');
    await new Promise((r) => setTimeout(r, 15));
    sessionManagerSeam(smRun).sessions.get('race-run')!.meta.status = 'running';
    await changesRun.onTurnStart('race-run', root);
    releaseRun();
    await listRunP;
    const raceRunLedgerPath = join(userData, 'changes', 'race-run.json');
    expect(
      existsSync(raceRunLedgerPath) ? readLedgerJson('race-run').touched?.[targetRun] : undefined,
    ).toBeUndefined();
    // 结束回合回到 idle 后再读一次：因上次中断，此次必须正常进入恢复（第 2 次调 hydrate）。
    await changesRun.scanTurnEnd('race-run', root);
    sessionManagerSeam(smRun).sessions.get('race-run')!.meta.status = 'idle';
    await smRun.changesList('race-run');
    expect(runHydrateSpy).toHaveBeenCalledTimes(2);

    // 11c. rebindRoot（切工作区）期间挂起：旧根命令不得在切根后混入新根台账。
    const targetRebind = join(root, 'race-rebind.ts');
    writeFileDeep(targetRebind, 'v0\n');
    const rootOther = mkRoot('async-races-new-root');
    writeFileDeep(join(rootOther, 'race-rebind.ts'), 'new-root-v0\n');
    const smRebind = makeSM();
    injectSession(smRebind, 'race-rebind', root, { status: 'idle' });
    const changesRebind = sessionManagerSeam(smRebind).changes;
    await changesRebind.onTurnStart('race-rebind', root);
    await changesRebind.scanTurnEnd('race-rebind', root);
    writeFileDeep(targetRebind, 'v1\n');

    let releaseRebind!: () => void;
    const gateRebind = new Promise<void>((resolve) => {
      releaseRebind = resolve;
    });
    const rebindHydrateSpy = vi
      .spyOn(sessionManagerSeam(smRebind).messageStore, 'getHydratedAsync')
      .mockImplementationOnce(async () => {
        await gateRebind;
        return [executeMessage('rb-sh', 'touch race-rebind.ts')];
      })
      .mockResolvedValueOnce([]);
    const listRebindP = smRebind.changesList('race-rebind');
    await new Promise((r) => setTimeout(r, 15));
    sessionManagerSeam(smRebind).sessions.get('race-rebind')!.meta.cwd = rootOther;
    await changesRebind.rebindRoot('race-rebind', rootOther, false);
    releaseRebind();
    await listRebindP;
    expect(existsSync(join(userData, 'changes', 'race-rebind.json'))).toBe(false);
    // 新根下再次 changesList 必须以新根重跑（第 2 次调 hydrate），且不得带入旧根改动。
    await smRebind.changesList('race-rebind');
    await vi.waitFor(() => {
      expect(rebindHydrateSpy).toHaveBeenCalledTimes(2);
    }, { timeout: 30_000 });
    const rebindAfterEntries = await smRebind.changesList('race-rebind');
    expect(rebindAfterEntries).toEqual([]);

    // 11d. close 后重开并发：两个恢复任务不得并行执行。
    const targetReopen = join(root, 'race-reopen.ts');
    writeFileDeep(targetReopen, 'v0\n');
    const smReopen = makeSM();
    injectSession(smReopen, 'race-reopen', root, { status: 'idle' });
    const changesReopen = sessionManagerSeam(smReopen).changes;
    await changesReopen.onTurnStart('race-reopen', root);
    await changesReopen.scanTurnEnd('race-reopen', root);
    writeFileDeep(targetReopen, 'v1\n');

    let callCount = 0;
    let activeCount = 0;
    let maxConcurrent = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.spyOn(sessionManagerSeam(smReopen).messageStore, 'getHydratedAsync').mockImplementation(async () => {
      callCount += 1;
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      try {
        if (callCount === 1) await firstGate;
        return [executeMessage('ro-sh', 'touch race-reopen.ts')];
      } finally {
        activeCount -= 1;
      }
    });
    const firstListP = smReopen.changesList('race-reopen');
    await new Promise((r) => setTimeout(r, 15));
    await smReopen.close('race-reopen');
    sessionManagerSeam(smReopen).sessions.get('race-reopen')!.meta.status = 'idle';
    const secondListP = smReopen.changesList('race-reopen');
    await new Promise((r) => setTimeout(r, 15));
    expect(maxConcurrent).toBe(1);
    releaseFirst();
    await Promise.all([firstListP, secondListP]);
    await vi.waitFor(async () => {
      const secondEntries = await smReopen.changesList('race-reopen');
      expect(secondEntries.map((e) => e.path)).toEqual([targetReopen]);
    }, { timeout: 30_000 });
    expect(maxConcurrent).toBe(1);

    // 11e. undoToMessage 期间挂起：旧消息恢复不得越过 undo 写入台账。
    const targetUndo = join(root, 'race-undo.ts');
    writeFileDeep(targetUndo, 'v0\n');
    const smUndo = makeSM();
    injectSession(smUndo, 'race-undo', root, { status: 'idle' });
    const changesUndo = sessionManagerSeam(smUndo).changes;
    await changesUndo.markPrompt('race-undo', root, 'u-msg-1');
    await changesUndo.onTurnStart('race-undo', root);
    await changesUndo.scanTurnEnd('race-undo', root);
    writeFileDeep(targetUndo, 'v1\n');
    vi.spyOn(smUndo, 'getMessages').mockReturnValue([
      { kind: 'user', id: 'u-msg-1', text: 'hi', createdAt: 1 } as UnifiedMessage,
      executeMessage('u-sh', 'touch race-undo.ts'),
    ]);
    let releaseUndo!: () => void;
    const gateUndo = new Promise<void>((resolve) => {
      releaseUndo = resolve;
    });
    vi.spyOn(sessionManagerSeam(smUndo).messageStore, 'getHydratedAsync').mockImplementationOnce(async () => {
      await gateUndo;
      return [executeMessage('u-sh', 'touch race-undo.ts')];
    });
    const listUndoP = smUndo.changesList('race-undo');
    await new Promise((r) => setTimeout(r, 15));
    await smUndo.undoToMessage('race-undo', 'u-msg-1');
    releaseUndo();
    await listUndoP;
    const raceUndoLedgerPath = join(userData, 'changes', 'race-undo.json');
    expect(
      existsSync(raceUndoLedgerPath) ? readLedgerJson('race-undo').touched?.[targetUndo] : undefined,
    ).toBeUndefined();

    // 11f. revert 期间 recoverHistoricalChanges 挂起在 baselineChangedPaths：回退推进 epoch 后恢复任务不得回写过期 E3。
    const revOwned = join(root, 'race-rev-owned.ts');
    const revStaleSh = join(root, 'race-rev-stale-sh.ts');
    writeFileDeep(revOwned, 'v0\n');
    writeFileDeep(revStaleSh, 's0\n');
    const smRev = makeSM();
    injectSession(smRev, 'race-rev', root, { status: 'idle' });
    const changesRev = sessionManagerSeam(smRev).changes;
    await changesRev.onTurnStart('race-rev', root);
    writeFileDeep(revOwned, 'v1\n');
    changesRev.noteEdit('race-rev', revOwned, root, { toolCallId: 'rr-1', status: 'completed' });
    await changesRev.scanTurnEnd('race-rev', root);
    writeFileDeep(revStaleSh, 's1\n');

    let enteredBaseRev!: () => void;
    const baseRevEntered = new Promise<void>((resolve) => {
      enteredBaseRev = resolve;
    });
    let releaseBaseRev!: () => void;
    const baseRevGate = new Promise<void>((resolve) => {
      releaseBaseRev = resolve;
    });
    vi.spyOn(sessionManagerSeam(smRev).messageStore, 'getHydratedAsync').mockResolvedValueOnce([
      executeMessage('rr-sh', 'touch race-rev-stale-sh.ts'),
    ]);
    vi.spyOn(changesRev, 'baselineChangedPaths').mockImplementationOnce(async () => {
      enteredBaseRev();
      await baseRevGate;
      return [revOwned, revStaleSh];
    });
    const listRevP = smRev.changesList('race-rev');
    await baseRevEntered;
    const revRes = await smRev.changesRevert('race-rev', revOwned);
    expect(revRes.reverted).toEqual([revOwned]);
    releaseBaseRev();
    await listRevP;
    const revLedger = readLedgerJson('race-rev');
    expect(revLedger.touched?.[revStaleSh]).toBeUndefined();
    expect(revLedger.touched?.[revOwned]).toBeUndefined();

    // 11g. undoLastRevert 期间 recoverHistoricalChanges 挂起在 baselineChangedPaths：不得在撤销回退后写回过期 E3。
    const staleAfterUndo = join(root, 'race-undorev-sh.ts');
    writeFileDeep(staleAfterUndo, 'u0\n');
    const smUndoRev = makeSM();
    injectSession(smUndoRev, 'race-undorev', root, { status: 'idle' });
    const changesUndoRev = sessionManagerSeam(smUndoRev).changes;
    const undoRevTarget = join(root, 'race-undorev-target.ts');
    writeFileDeep(undoRevTarget, 'base\n');
    await changesUndoRev.onTurnStart('race-undorev', root);
    writeFileDeep(undoRevTarget, 'changed\n');
    changesUndoRev.noteEdit('race-undorev', undoRevTarget, root, { toolCallId: 'rur-1', status: 'completed' });
    await changesUndoRev.scanTurnEnd('race-undorev', root);
    await smUndoRev.changesRevert('race-undorev', undoRevTarget);
    writeFileDeep(staleAfterUndo, 'u1\n');

    let enteredUndoRevBase!: () => void;
    const undoRevBaseEntered = new Promise<void>((resolve) => {
      enteredUndoRevBase = resolve;
    });
    let releaseUndoRevBase!: () => void;
    const undoRevBaseGate = new Promise<void>((resolve) => {
      releaseUndoRevBase = resolve;
    });
    vi.spyOn(sessionManagerSeam(smUndoRev).messageStore, 'getHydratedAsync').mockResolvedValueOnce([
      executeMessage('rur-sh', 'touch race-undorev-sh.ts'),
    ]);
    vi.spyOn(changesUndoRev, 'baselineChangedPaths').mockImplementationOnce(async () => {
      enteredUndoRevBase();
      await undoRevBaseGate;
      return [staleAfterUndo];
    });
    const listUndoRevP = smUndoRev.changesList('race-undorev');
    await undoRevBaseEntered;
    const restoredUndoRev = await smUndoRev.changesUndoRevert('race-undorev');
    expect(restoredUndoRev).toEqual([undoRevTarget]);
    releaseUndoRevBase();
    await listUndoRevP;
    const undoRevLedger = readLedgerJson('race-undorev');
    expect(undoRevLedger.touched?.[staleAfterUndo]).toBeUndefined();
  }, 60000);

  it('12. 归档兄弟隔离（含同进程已加载归档会话与 setArchived 状态切换）与重复 `.` 命令去重', async () => {
    const root = mkRoot('archived-and-dedup');
    const archFile = join(root, 'archived-accepted.ts');
    const sharedByOther = join(root, 'shared-by-b.ts');
    writeFileDeep(archFile, 'a0\n');
    writeFileDeep(sharedByOther, 'b0\n');

    const sm = makeSM();
    injectSession(sm, 'arch-old', root, { status: 'closed', archived: true });
    injectSession(sm, 'active-b', root, { status: 'idle' });
    const changes = sessionManagerSeam(sm).changes;

    // 新建 active-a 并在 B 修改之前拍下基线（模拟共享仓库早期基线）。
    const smFresh = makeSM();
    injectSession(smFresh, 'arch-old', root, { status: 'closed', archived: true });
    injectSession(smFresh, 'active-b', root, { status: 'closed' });
    injectSession(smFresh, 'active-a', root, { status: 'idle' });
    const freshChanges = sessionManagerSeam(smFresh).changes;
    await freshChanges.onTurnStart('active-a', root);
    await freshChanges.scanTurnEnd('active-a', root);

    // 归档会话历史上接受过 archFile（重启后不应自动装入阻断新会话）。
    await changes.onTurnStart('arch-old', root);
    writeFileDeep(archFile, 'a1\n');
    changes.noteEdit('arch-old', archFile, root, { toolCallId: 'ao1', status: 'completed' });
    await changes.scanTurnEnd('arch-old', root);
    await changes.accept('arch-old', root, archFile);

    // active-b 在 active-a 基线之后修改并持有 sharedByOther。
    await changes.onTurnStart('active-b', root);
    writeFileDeep(sharedByOther, 'b1\n');
    changes.noteEdit('active-b', sharedByOther, root, { toolCallId: 'ab1', status: 'completed' });
    await changes.scanTurnEnd('active-b', root);

    // active-a 实时通过 shell 具名修改 archFile：不得因已归档会话 arch-old 而被阻断。
    await freshChanges.onTurnStart('active-a', root);
    freshChanges.noteFileCapable('active-a', 'aa-sh', 'in_progress', 'shell');
    freshChanges.noteShellPaths('active-a', [archFile], root, { toolCallId: 'aa-sh' });
    writeFileDeep(archFile, 'a2\n');
    freshChanges.noteFileCapable('active-a', 'aa-sh', 'completed', 'shell');
    await freshChanges.scanTurnEnd('active-a', root);

    const infoSpy = vi.spyOn(log, 'info');
    vi.spyOn(sessionManagerSeam(smFresh).messageStore, 'getHydratedAsync').mockResolvedValue([
      executeMessage('dot-1', 'prettier --write .'),
      executeMessage('dot-2', 'prettier --write .'),
      executeMessage('dot-3', 'prettier --write .'),
    ]);
    const listA = await smFresh.changesList('active-a');
    expect(listA.map((e) => e.path)).toEqual([archFile]);
    await vi.waitFor(() => {
      const skipLogsForB = infoSpy.mock.calls.filter(
        ([scope, msg, data]) =>
          scope === 'changes' &&
          typeof msg === 'string' &&
          msg.startsWith('historical recovery skipped:') &&
          (data as { rel?: string })?.rel === 'shared-by-b.ts',
      );
      expect(skipLogsForB).toHaveLength(1);
    }, { timeout: 30_000 });

    // 12b. 同进程内已加载会话动态 setArchived(true / false)：
    // 归档后不参与活跃仲裁与 sessions 计数，但仍保留自身历史 list；取消归档后立即恢复参与。
    const rootSame = mkRoot('archived-live-switch');
    const sharedOwned = join(rootSame, 'shared-switch.ts');
    writeFileDeep(sharedOwned, 's0\n');
    const smLive = makeSM();
    injectSession(smLive, 'live-owner', rootSame, { status: 'idle' });
    injectSession(smLive, 'live-peer', rootSame, { status: 'idle' });
    const changesLive = sessionManagerSeam(smLive).changes;
    await changesLive.onTurnStart('live-owner', rootSame);
    await changesLive.scanTurnEnd('live-owner', rootSame);
    await changesLive.onTurnStart('live-peer', rootSame);
    await changesLive.scanTurnEnd('live-peer', rootSame);

    await changesLive.onTurnStart('live-owner', rootSame);
    writeFileDeep(sharedOwned, 's1-by-owner\n');
    changesLive.noteEdit('live-owner', sharedOwned, rootSame, { toolCallId: 'lo-1', status: 'completed' });
    await changesLive.scanTurnEnd('live-owner', rootSame);

    await changesLive.onTurnStart('live-peer', rootSame);
    writeFileDeep(sharedOwned, 's2-by-peer\n');
    changesLive.noteEdit('live-peer', sharedOwned, rootSame, { toolCallId: 'lp-1', status: 'completed' });
    await changesLive.scanTurnEnd('live-peer', rootSame);

    expect((await smLive.changesList('live-peer')).find((e) => e.path === sharedOwned)?.sessions).toBe(2);

    await smLive.setArchived('live-owner', true);
    expect((await smLive.changesList('live-peer')).find((e) => e.path === sharedOwned)?.sessions).toBe(1);
    expect((await smLive.changesList('live-owner')).map((e) => e.path)).toEqual([sharedOwned]);
    const idxPeerArchived = buildPathIndex(
      changeTrackerSeam(changesLive).sessions,
      new Map([['live-owner', rootSame], ['live-peer', rootSame]]),
      rootSame,
      (r, abs) => normRel(r, abs),
      (id) => sessionManagerSeam(smLive).sessions.get(id)?.meta.cwd,
      { isSessionArchived: (id) => sessionManagerSeam(smLive).sessions.get(id)?.meta.archived === true },
    );
    expect(
      isForeignHistoricalE3Path(
        {
          state: (id) => changeTrackerSeam(changesLive).sessions.get(id)!,
          pathIndexFor: () => idxPeerArchived,
          markLedgerDirty: () => {},
          persist: () => {},
          isSessionArchived: (id) => sessionManagerSeam(smLive).sessions.get(id)?.meta.archived === true,
        },
        changeTrackerSeam(changesLive).pendingTurns,
        'live-peer',
        rootSame,
        'shared-switch.ts',
        sharedOwned,
        idxPeerArchived,
      ),
    ).toBe(false);

    await smLive.setArchived('live-owner', false);
    expect((await smLive.changesList('live-peer')).find((e) => e.path === sharedOwned)?.sessions).toBe(2);
  }, 60000);

  it('13. P1-1: scanningPendings / closedPendings / inFlightTurnStarts 中的 shellNamed 具名与 `.`/目录/glob 阻断他方历史恢复并隔离跨根', async () => {
    const root = mkRoot('buffer-shell-named');
    const otherRoot = mkRoot('buffer-other-root');
    const singleFile = join(root, 'shell-single.ts');
    const dirFile = join(root, 'subpkg', 'nested.ts');
    const globFile = join(root, 'src', 'matched.ts');
    const unrelated = join(root, 'unrelated.ts');
    const otherDotFile = join(otherRoot, 'unrelated.ts');
    writeFileDeep(singleFile, '0\n');
    writeFileDeep(dirFile, '0\n');
    writeFileDeep(globFile, '0\n');
    writeFileDeep(unrelated, '0\n');
    writeFileDeep(otherDotFile, '0\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('victim-a', root);
    await tracker.scanTurnEnd('victim-a', root);

    // Case A: B 正在 scanTurnEnd（停在 shadow.snapshot，身处 scanningPendings），仅有 shellNamed 而无 noteEdit。
    await tracker.onTurnStart('scan-b', root);
    tracker.noteFileCapable('scan-b', 'sb-1', 'in_progress', 'shell');
    tracker.noteShellPaths('scan-b', [singleFile, join(root, 'subpkg'), 'src/*.ts'], root, { toolCallId: 'sb-1' });
    writeFileDeep(singleFile, 'b1\n');
    writeFileDeep(dirFile, 'b2\n');
    writeFileDeep(globFile, 'b3\n');
    writeFileDeep(unrelated, 'a1\n');
    tracker.noteFileCapable('scan-b', 'sb-1', 'completed', 'shell');

    // Case B: C 处于 inFlightTurnStarts（onTurnStart 已发起但未完成），携带 shellNamed；
    // Case C: D 处于 otherRoot 且 shellNamed 含 `.`，不得干扰 root。
    const seam = changeTrackerSeam(tracker);
    let enteredScanSnap!: () => void;
    const scanSnapEntered = new Promise<void>((resolve) => {
      enteredScanSnap = resolve;
    });
    let releaseScanSnap!: () => void;
    const scanSnapGate = new Promise<void>((resolve) => {
      releaseScanSnap = resolve;
    });
    const origSnap = seam.shadow.snapshot.bind(seam.shadow);
    vi.spyOn(seam.shadow, 'snapshot').mockImplementationOnce(async (...args) => {
      enteredScanSnap();
      await scanSnapGate;
      return origSnap(...args);
    });
    const scanBP = tracker.scanTurnEnd('scan-b', root);
    await scanSnapEntered;
    expect(seam.scanningPendings.get('scan-b')?.length).toBe(1);

    tracker.sessionCwdFor = (id) => (id === 'other-d' ? otherRoot : root);
    seam.inFlightTurnStarts.set('inflight-c', {
      id: Symbol('inflight-c'),
      root,
      createdAt: Date.now(),
      files: new Set(),
      shellNamed: new Set(['inflight-dir']),
      mutationTools: new Set(),
      allowUnattributed: false,
      anySuccessfulMutation: false,
      hasMutation: false,
      opaqueWrites: false,
      windows: new Map(),
      closed: false,
      promise: Promise.resolve(),
    });
    seam.closedPendings.set('other-d', [
      {
        hash: '0'.repeat(40),
        ts: Date.now(),
        files: new Set(),
        shellNamed: new Set(['.']),
        windows: new Map(),
        allowUnattributed: false,
        closed: true,
        root: otherRoot,
      },
    ]);
    const inflightFile = join(root, 'inflight-dir', 'item.ts');
    writeFileDeep(inflightFile, 'c1\n');

    const rec = await recoverHistoricalChangeEvidence(tracker, 'victim-a', root, [
      executeMessage('rec-1', 'touch shell-single.ts subpkg/nested.ts src/matched.ts inflight-dir/item.ts unrelated.ts'),
    ]);
    expect(rec.added).toBe(1);
    expect(rec.skipped).toBe(4);
    expect(seam.sessions.get('victim-a')?.touched.has(unrelated)).toBe(true);
    expect(seam.sessions.get('victim-a')?.touched.has(singleFile)).toBe(false);
    expect(seam.sessions.get('victim-a')?.touched.has(dirFile)).toBe(false);
    expect(seam.sessions.get('victim-a')?.touched.has(globFile)).toBe(false);
    expect(seam.sessions.get('victim-a')?.touched.has(inflightFile)).toBe(false);

    releaseScanSnap();
    await scanBP;
  }, 60000);

  it('14. P1-2 & P1-3: 单文件 revert 归属闸门拦截未归属/已释放文件（含 force=true），以及 accepted 外来 E3 自愈与禁收进 accepted', async () => {
    const root = mkRoot('revert-gate-and-accepted-e3');
    const userDirty = join(root, 'user-dirty.txt');
    const releasedFile = join(root, 'released.txt');
    const accForeignE3 = join(root, 'acc-foreign-e3.ts');
    const pendingForeignE3 = join(root, 'pending-foreign-e3.ts');
    const legitMine = join(root, 'legit-mine.ts');
    writeFileDeep(userDirty, 'user-v0\n');
    writeFileDeep(releasedFile, 'rel-v0\n');
    writeFileDeep(accForeignE3, 'base\n');
    writeFileDeep(pendingForeignE3, 'base\n');
    writeFileDeep(legitMine, 'base\n');

    const sm = makeSM();
    injectSession(sm, 'sess-a', root, { status: 'idle' });
    injectSession(sm, 'sess-b', root, { status: 'idle' });
    const tracker = sessionManagerSeam(sm).changes;

    await tracker.onTurnStart('sess-a', root);
    writeFileDeep(releasedFile, 'a-edited\n');
    tracker.noteEdit('sess-a', releasedFile, root, { toolCallId: 'a-rel', status: 'completed' });
    writeFileDeep(legitMine, 'a-legit\n');
    tracker.noteEdit('sess-a', legitMine, root, { toolCallId: 'a-legit', status: 'completed' });
    await tracker.scanTurnEnd('sess-a', root);
    await tracker.revert('sess-a', root, releasedFile);

    // 用户手改未归属文件：无论直接 revert(force=false/true) 还是 coordinator.changesRevert 均不得修改。
    writeFileDeep(userDirty, 'user-dirty-content\n');
    const dirNormal = await tracker.revert('sess-a', root, userDirty, false);
    const dirForce = await tracker.revert('sess-a', root, userDirty, true);
    const dirReleased = await tracker.revert('sess-a', root, releasedFile, true);
    const coordForce = await sm.changesRevert('sess-a', userDirty, true);
    expect(dirNormal.reverted).toEqual([]);
    expect(dirNormal.conflicts).toContain(userDirty);
    expect(dirForce.reverted).toEqual([]);
    expect(dirForce.conflicts).toContain(userDirty);
    expect(dirReleased.reverted).toEqual([]);
    expect(dirReleased.conflicts).toContain(releasedFile);
    expect(coordForce.reverted).toEqual([]);
    expect(readFileSync(userDirty, 'utf8')).toBe('user-dirty-content\n');

    // B 拥有 accForeignE3（E2 回合）与 pendingForeignE3（E2）。
    await tracker.onTurnStart('sess-b', root);
    writeFileDeep(accForeignE3, 'b-owned-content\n');
    tracker.noteEdit('sess-b', accForeignE3, root, { toolCallId: 'b-acc', status: 'completed' });
    writeFileDeep(pendingForeignE3, 'b-pending-content\n');
    tracker.noteEdit('sess-b', pendingForeignE3, root, { toolCallId: 'b-pend', status: 'completed' });
    await tracker.scanTurnEnd('sess-b', root);

    // 注入 A 的历史错挂：accForeignE3 已被错误放进 accepted(E3)，pendingForeignE3 在 touched(E3)。
    const sA = changeTrackerSeam(tracker).sessions.get('sess-a')!;
    sA.accepted.set(accForeignE3, { path: accForeignE3, name: 'acc-foreign-e3.ts', ts: 100, status: 'modified', adds: 1, dels: 1 });
    sA.evidence.set(accForeignE3, 'E3');
    sA.touched.set(pendingForeignE3, 100);
    sA.evidence.set(pendingForeignE3, 'E3');
    changeTrackerSeam(tracker).persist('sess-a');

    // 对 accForeignE3 单文件 revert(force=true/false) 均阻断且将其从 A.accepted 自愈剔除。
    const revAccForce = await tracker.revert('sess-a', root, accForeignE3, true);
    expect(revAccForce.reverted).toEqual([]);
    expect(readFileSync(accForeignE3, 'utf8')).toBe('b-owned-content\n');
    expect(readLedgerJson('sess-a').accepted?.[accForeignE3]).toBeUndefined();

    // accept('sess-a') 先自愈清理 pendingForeignE3，绝不把它洗进 A.accepted，同时正常接收 legitMine。
    await tracker.accept('sess-a', root);
    const afterAcc = readLedgerJson('sess-a');
    expect(afterAcc.accepted?.[pendingForeignE3]).toBeUndefined();
    expect(afterAcc.touched?.[pendingForeignE3]).toBeUndefined();
    expect(afterAcc.accepted?.[legitMine]).toBeDefined();
  }, 60000);

  it('15. P1-5: Windows 根下实时 scanTurnEnd / list / revert 全链路折叠大小写，POSIX 根保持严格区分大小写', async () => {
    const winRoot = 'C:\\Repo';
    const enginePath = 'C:\\Repo\\Src\\App.ts';
    const oldText = 'const v = 0;\n';
    const newText = 'const v = 1;\n';
    const oldHash = gitBlobHashHex(Buffer.from(oldText, 'utf8'), 'sha1');
    const newHash = gitBlobHashHex(Buffer.from(newText, 'utf8'), 'sha1');

    const tracker = new ChangeTracker();
    const shadow = changeTrackerSeam(tracker).shadow;
    let snapSeq = 0;
    vi.spyOn(shadow, 'snapshot').mockImplementation(async () => (++snapSeq === 1 ? 'a'.repeat(40) : 'b'.repeat(40)));
    vi.spyOn(shadow, 'diffNamesChecked').mockResolvedValue({ ok: true, files: ['src/app.ts'] });
    vi.spyOn(shadow, 'diffRawBetween').mockResolvedValue(
      new Map([['src/app.ts', { status: 'modified', oldHash, newHash }]]),
    );
    vi.spyOn(shadow, 'diffNumstatBetweenChecked').mockResolvedValue({
      ok: true,
      changes: new Map([['src/app.ts', { adds: 1, dels: 1 }]]),
    });
    vi.spyOn(shadow, 'diffStatDetailed').mockResolvedValue(
      new Map([['src/app.ts', { adds: 1, dels: 1, status: 'modified', oldHash, newHash }]]),
    );
    vi.spyOn(shadow, 'diffStatDetailedChecked').mockResolvedValue({
      ok: true,
      changes: new Map([['src/app.ts', { adds: 1, dels: 1, status: 'modified', oldHash, newHash }]]),
    });
    vi.spyOn(shadow, 'diffStat').mockResolvedValue(
      new Map([['src/app.ts', { adds: 1, dels: 1, status: 'modified' }]]),
    );
    vi.spyOn(shadow, 'showChecked').mockResolvedValue({ status: 'ok', content: oldText });
    vi.spyOn(shadow, 'pathsInTree').mockResolvedValue({ ok: true, present: new Set(['src/app.ts']) });
    vi.spyOn(shadow, 'checkIgnored').mockResolvedValue({
      ok: true,
      ignored: new Set(),
      states: new Map([['src/app.ts', 'not-ignored']]),
    });
    vi.spyOn(shadow, 'checkIgnoredAtTree').mockResolvedValue({
      ok: true,
      ignored: new Set(),
      states: new Map([['src/app.ts', 'not-ignored']]),
    });
    const revertSpy = vi.spyOn(shadow, 'revertFile').mockResolvedValue(true);

    await tracker.onTurnStart('win-e2e', winRoot);
    tracker.noteEdit('win-e2e', enginePath, winRoot, {
      toolCallId: 'wt-1',
      status: 'completed',
      receipt: { path: enginePath, toolCallId: 'wt-1', kind: 'full', newText },
    });
    await tracker.scanTurnEnd('win-e2e', winRoot);

    const listRes = await tracker.list('win-e2e', winRoot);
    expect(listRes).toHaveLength(1);
    expect(listRes[0]).toMatchObject({ path: enginePath, adds: 1, dels: 1, verified: true });

    const revRes = await tracker.revert('win-e2e', winRoot, enginePath, true);
    expect(revRes.reverted).toEqual([enginePath]);
    expect(revertSpy).toHaveBeenCalledTimes(1);
    const sWin = changeTrackerSeam(tracker).sessions.get('win-e2e')!;
    expect(sWin.turns[0]?.files).toEqual([]);
    expect(sWin.settledPaths?.size ?? 0).toBe(0);
    expect(await tracker.list('win-e2e', winRoot)).toEqual([]);

    // 对照 POSIX 根：Src/App.ts 与 src/app.ts 绝不折叠合并。
    const posixRoot = mkRoot('posix-case');
    const upperPosix = join(posixRoot, 'Src', 'App.ts');
    const lowerPosix = join(posixRoot, 'src', 'app.ts');
    writeFileDeep(upperPosix, oldText);
    writeFileDeep(lowerPosix, oldText);
    const posixTracker = new ChangeTracker();
    await posixTracker.onTurnStart('px-1', posixRoot);
    writeFileDeep(upperPosix, newText);
    writeFileDeep(lowerPosix, 'lower\n');
    posixTracker.noteEdit('px-1', upperPosix, posixRoot, { toolCallId: 'pu-1', status: 'completed' });
    await posixTracker.scanTurnEnd('px-1', posixRoot);
    const sPx = changeTrackerSeam(posixTracker).sessions.get('px-1')!;
    expect(sPx.touched.has(upperPosix)).toBe(true);
    expect(sPx.touched.has(lowerPosix)).toBe(false);
  }, 60000);

  it('16. P1-7: 多工作区 keepHashes / ShadowGitGuard 维护 / 会话 delete 按全部有效根保护与清理影子仓', async () => {
    const rootC = mkRoot('multi-root-c');
    const rootD = mkRoot('multi-root-d');
    const fileC = join(rootC, 'c.ts');
    const fileD = join(rootD, 'd.ts');
    writeFileDeep(fileC, 'c0\n');
    writeFileDeep(fileD, 'd0\n');
    writeFileSync(join(userData, 'sessions.json'), '[]', 'utf8');

    const sm = makeSM();
    injectSession(sm, 's-multi', rootC, { status: 'idle', workspaceRoots: [rootC, rootD] });
    injectSession(sm, 's-other-c', rootC, { status: 'idle' });
    const changes = sessionManagerSeam(sm).changes;

    await changes.onTurnStart('s-multi', rootD);
    writeFileDeep(fileD, 'd1\n');
    changes.noteEdit('s-multi', fileD, rootD, { toolCallId: 'md-1', status: 'completed' });
    await changes.scanTurnEnd('s-multi', rootD);

    const turnD = changeTrackerSeam(changes).sessions.get('s-multi')?.turns.find((t) => t.root === rootD);
    expect(turnD).toBeDefined();
    const keptD = changes.keepHashes('s-multi', { root: rootD });
    expect(keptD).toContain(turnD!.before);
    expect(keptD).toContain(turnD!.after);

    const sweepSpy = vi.spyOn(changes, 'sweepShadow').mockResolvedValue({
      removedRepos: 0,
      removedTmpPacks: 0,
      freedBytes: 0,
      removedRepoNames: [],
    });
    const gcSpy = vi.spyOn(changes, 'gcShadow').mockResolvedValue({ beforeBytes: 0, afterBytes: 0 });
    await sm.shadowMaintenance('gc');
    const sweptRoots = sweepSpy.mock.calls[0]?.[0];
    expect(sweptRoots?.has(rootC)).toBe(true);
    expect(sweptRoots?.has(rootD)).toBe(true);
    const gcRoots = gcSpy.mock.calls.map((c) => c[0]);
    expect(gcRoots).toContain(rootD);
    const keptViaGc = changes.keepHashes('s-multi', { root: rootD });
    expect(keptViaGc).toContain(turnD!.after);

    // 删除 s-other-c 时，s-multi 仍在 workspaceRoots 中持有 rootC，严禁 destroyRoot(rootC)。
    const destroySpy = vi.spyOn(changes, 'destroyRoot').mockResolvedValue(undefined);
    await sm.delete('s-other-c');
    expect(destroySpy).not.toHaveBeenCalled();

    // 删除最后的多根会话 s-multi 时，rootC 与 rootD 都必须被清理。
    await sm.delete('s-multi');
    const destroyedRoots = destroySpy.mock.calls.map((c) => c[0]);
    expect(destroyedRoots).toContain(rootC);
    expect(destroyedRoots).toContain(rootD);
  }, 60000);

  it('17. P2-1 & P2-2: 已删除 E3 经 >200 回合截断后由 settledPaths 保持强归属；AuditTurnRecord.root 阻止跨根串表', async () => {
    const rootC = mkRoot('p2-root-c');
    const rootD = mkRoot('p2-root-d');
    const deletedE3 = join(rootC, 'deleted-after-e3.ts');
    const sameNameC = join(rootC, 'shared-name.ts');
    const sameNameD = join(rootD, 'shared-name.ts');
    const suspectD = join(rootD, 'opaque-d.ts');
    writeFileDeep(deletedE3, 'v0\n');
    writeFileDeep(sameNameC, 'c0\n');
    writeFileDeep(sameNameD, 'd0\n');
    writeFileDeep(suspectD, 's0\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('owner-p2', rootC);
    tracker.noteFileCapable('owner-p2', 'op-1', 'in_progress', 'shell');
    tracker.noteShellPaths('owner-p2', [deletedE3], rootC, { toolCallId: 'op-1' });
    writeFileDeep(deletedE3, 'owner-v1\n');
    tracker.noteFileCapable('owner-p2', 'op-1', 'completed', 'shell');
    await tracker.scanTurnEnd('owner-p2', rootC);
    expect(readLedgerJson('owner-p2').settledPaths?.[deletedE3]).toBeDefined();

    // 后续回合删除 deletedE3（清掉 lastWriteHash）并模拟 >200 回合截断 turns[]，再外部重建该文件。
    await tracker.onTurnStart('owner-p2', rootC);
    tracker.noteFileCapable('owner-p2', 'op-2', 'in_progress', 'shell');
    tracker.noteShellPaths('owner-p2', [deletedE3], rootC, { toolCallId: 'op-2' });
    rmSync(deletedE3, { force: true });
    tracker.noteFileCapable('owner-p2', 'op-2', 'completed', 'shell');
    await tracker.scanTurnEnd('owner-p2', rootC);
    changeTrackerSeam(tracker).sessions.get('owner-p2')!.turns = [];
    changeTrackerSeam(tracker).persist('owner-p2');

    writeFileDeep(deletedE3, 'recreated-by-other\n');
    const victimState = changeTrackerSeam(tracker).sessions.get('victim-p2') ?? {
      baselineHash: null,
      touched: new Map(),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map(),
      nextTurnSeq: 1,
    };
    changeTrackerSeam(tracker).sessions.set('victim-p2', victimState);
    await tracker.onTurnStart('victim-p2', rootC);
    await tracker.scanTurnEnd('victim-p2', rootC);
    victimState.touched.set(deletedE3, 1);
    victimState.evidence.set(deletedE3, 'E3');
    changeTrackerSeam(tracker).persist('victim-p2');

    const reloadedP2 = new ChangeTracker();
    reloadedP2.siblingSessionsForRoot = () => ['owner-p2', 'victim-p2'];
    const rVictim = await reloadedP2.revert('victim-p2', rootC, deletedE3, true);
    expect(rVictim.reverted).toEqual([]);
    expect(readFileSync(deletedE3, 'utf8')).toBe('recreated-by-other\n');
    expect(readLedgerJson('victim-p2').touched?.[deletedE3]).toBeUndefined();

    // P2-2: peer-d 持有 rootD/shared-name.ts；sub-d 在 rootD 产生 auditTurns(shared-name.ts) 与 suspectTurns(opaque-d.ts)，
    // absorb 到 host-p2(cwd=rootC) 后，rootC 的 auditList 不得将 sameNameC 或 opaque-d 错拼接进 rootC。
    const absAudit = new ChangeTracker();
    await absAudit.onTurnStart('host-p2', rootC);
    await absAudit.scanTurnEnd('host-p2', rootC);
    writeFileDeep(sameNameC, 'c-external-dirty\n');

    await absAudit.onTurnStart('peer-d', rootD);
    writeFileDeep(sameNameD, 'peer-d1\n');
    absAudit.noteEdit('peer-d', sameNameD, rootD, { toolCallId: 'pd-1', status: 'completed' });
    await absAudit.scanTurnEnd('peer-d', rootD);

    await absAudit.onTurnStart('sub-p2', rootD);
    absAudit.noteFileCapable('sub-p2', 'sd-e4', 'in_progress', 'shell');
    writeFileDeep(sameNameD, 'd1-opaque\n');
    writeFileDeep(suspectD, 's1\n');
    absAudit.noteFileCapable('sub-p2', 'sd-e4', 'completed', 'shell');
    await absAudit.scanTurnEnd('sub-p2', rootD);
    await absAudit.absorb('host-p2', 'sub-p2', rootD);

    const ledgerAuditHost = readLedgerJson('host-p2');
    expect(ledgerAuditHost.auditTurns?.some((t) => t.root === rootD && t.files.includes('shared-name.ts'))).toBe(true);
    expect(ledgerAuditHost.suspectTurns?.some((t) => t.root === rootD && t.files.includes('opaque-d.ts'))).toBe(true);

    const reloadedAudit = new ChangeTracker();
    const auditC = await reloadedAudit.auditList('host-p2', rootC);
    expect(auditC.widened).toBe(0);
    expect(auditC.entries.some((e) => e.path === sameNameC || e.path === join(rootC, 'opaque-d.ts'))).toBe(false);

    // 同步核验当宿主持有 rootD 基线时，rootD 自己的 auditList 仍正常宽召回 suspectD 与 auditSameNameD。
    const auditTrackerD = new ChangeTracker();
    await auditTrackerD.onTurnStart('host-d2', rootD);
    await auditTrackerD.scanTurnEnd('host-d2', rootD);
    await auditTrackerD.onTurnStart('peer-d2', rootD);
    writeFileDeep(sameNameD, 'peer-d2\n');
    auditTrackerD.noteEdit('peer-d2', sameNameD, rootD, { toolCallId: 'pd-2', status: 'completed' });
    await auditTrackerD.scanTurnEnd('peer-d2', rootD);
    await auditTrackerD.onTurnStart('sub-d2', rootD);
    auditTrackerD.noteFileCapable('sub-d2', 'sd2-e4', 'in_progress', 'shell');
    writeFileDeep(sameNameD, 'd2-opaque\n');
    writeFileDeep(suspectD, 's2\n');
    auditTrackerD.noteFileCapable('sub-d2', 'sd2-e4', 'completed', 'shell');
    await auditTrackerD.scanTurnEnd('sub-d2', rootD);
    await auditTrackerD.absorb('host-d2', 'sub-d2', rootD);
    const auditD = await new ChangeTracker().auditList('host-d2', rootD);
    expect(auditD.widened).toBe(2);
    expect(auditD.entries.map((e) => e.path).sort()).toEqual([suspectD, sameNameD].sort());
  }, 60000);
});
