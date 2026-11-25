/**
 * antigravityWorkflowIO — AGY workflow 的官方文件定位与同步读取。
 *
 * 任务日志只由 `parentSessionUuid/task-N` 推导：`<appDataDir>/brain/<session>/.system_generated/tasks/task-N.log`，
 * 不接受 ACP / transcript 正文里的任意 `file://` URI。子转录只读官方
 * `transcript_full.jsonl`（缺省回落 `transcript.jsonl`）候选路径。
 *
 * 读到的文件都用 `realDescendantPath` 锚定在对应会话 brain 目录内；符号链接越界、
 * 文件缺失或不可读一律返回 `undefined`，由协调器继续轮询。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { AntigravityAccountSlotId } from '@shared/antigravity';

import { collectAntigravityReadOnlySlotContexts, realDescendantPath } from '../../swarm/swarmPath';
import { antigravitySubagentTranscriptPath } from './antigravitySubagentTranscript';
import {
  antigravityAppDataPath,
  antigravityTranscriptCandidates,
  isValidAntigravitySessionId,
  resolveAntigravityTranscriptFile,
} from './antigravityTranscriptWatch';

const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TASK_ID_RE = /^([^/]+)\/task-([0-9]{1,9})$/;

export interface AntigravityWorkflowIoOptions {
  accountSlot?: AntigravityAccountSlotId | number;
  userDataDir?: string;
  acpArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** 上一次已读出的 `${size}:${mtimeMs}` 水位；命中时跳过大文件重读直接返回 `undefined`。 */
  knownRevision?: string;
}

export interface AntigravityWorkflowTextSnapshot {
  path: string;
  text: string;
  size: number;
  mtimeMs: number;
}

const textCache = new Map<string, { size: number; mtimeMs: number; snapshot: AntigravityWorkflowTextSnapshot }>();

function readTextSnapshot(
  path: string,
  knownRevision?: string,
): AntigravityWorkflowTextSnapshot | undefined {
  try {
    const stat = statSync(path);
    if (knownRevision !== undefined && `${stat.size}:${stat.mtimeMs}` === knownRevision) {
      return undefined;
    }
    const cached = textCache.get(path);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.snapshot;
    const snapshot = { path, text: readFileSync(path, 'utf8'), size: stat.size, mtimeMs: stat.mtimeMs };
    if (stat.size > 256 * 1024) return snapshot;
    textCache.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, snapshot });
    while (textCache.size > 64) {
      const oldest = textCache.keys().next().value;
      if (oldest === undefined) break;
      textCache.delete(oldest);
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

export function clearAntigravityWorkflowIoCache(): void {
  textCache.clear();
}

interface ReadContext {
  acpArgs: readonly string[];
  env?: NodeJS.ProcessEnv;
}

interface TaskLogTarget {
  sessionId: string;
  taskName: string;
}

interface TaskLogCandidate {
  root: string;
  path: string;
}

function readContexts(options?: AntigravityWorkflowIoOptions): ReadContext[] {
  if (options?.acpArgs) {
    return [{ acpArgs: options.acpArgs, ...(options.env ? { env: options.env } : {}) }];
  }
  return collectAntigravityReadOnlySlotContexts(
    options?.accountSlot,
    options?.userDataDir,
    options?.env,
  );
}

function parseTaskLogTarget(sessionId: string, taskId: string): TaskLogTarget | undefined {
  const normalizedSession = sessionId.toLowerCase();
  if (!SESSION_UUID_RE.test(normalizedSession) || !isValidAntigravitySessionId(normalizedSession)) {
    return undefined;
  }
  const match = TASK_ID_RE.exec(taskId);
  if (!match) return undefined;
  if (match[1]!.toLowerCase() !== normalizedSession) return undefined;
  return { sessionId: normalizedSession, taskName: `task-${match[2]!}` };
}

function taskLogCandidates(
  target: TaskLogTarget,
  options?: AntigravityWorkflowIoOptions,
): TaskLogCandidate[] {
  return readContexts(options).map((ctx) => {
    const root = join(antigravityAppDataPath(ctx.acpArgs, ctx.env), 'brain', target.sessionId);
    return {
      root,
      path: join(root, '.system_generated', 'tasks', `${target.taskName}.log`),
    };
  });
}

/** 只读推导任务日志路径（不检查存在性）；session 必须是 UUID 且与 `taskId` 前缀全等。 */
export function antigravityWorkflowTaskLogPath(
  sessionId: string,
  taskId: string,
  options?: AntigravityWorkflowIoOptions,
): string | undefined {
  const target = parseTaskLogTarget(sessionId, taskId);
  if (!target) return undefined;
  return taskLogCandidates(target, options)[0]?.path;
}

/** 同步读取任务日志全文；文件未就绪、越界或不可读返回 `undefined`，供协调器轮询。 */
export function readAntigravityWorkflowTaskLog(
  sessionId: string,
  taskId: string,
  options?: AntigravityWorkflowIoOptions,
): AntigravityWorkflowTextSnapshot | undefined {
  const target = parseTaskLogTarget(sessionId, taskId);
  if (!target) return undefined;
  for (const candidate of taskLogCandidates(target, options)) {
    const real = realDescendantPath(candidate.root, candidate.path);
    if (!real) continue;
    try {
      return readTextSnapshot(real, options?.knownRevision);
    } catch {
      continue;
    }
  }
  return undefined;
}

/** 子代理官方转录路径：仅由 child UUID 与账号槽位 / 显式 acp 上下文推导；非法 id 返回 `undefined`。 */
export function antigravityWorkflowChildTranscriptPath(
  childId: string,
  options?: AntigravityWorkflowIoOptions,
): string | undefined {
  if (!isValidAntigravitySessionId(childId)) return undefined;
  if (options?.acpArgs || options?.env) {
    const contexts = readContexts(options);
    for (const ctx of contexts) {
      const found = resolveAntigravityTranscriptFile(childId, ctx.acpArgs, ctx.env);
      if (found) return found;
    }
    const primary = contexts[0]!;
    return antigravityTranscriptCandidates(childId, primary.acpArgs, primary.env)[0];
  }
  return antigravitySubagentTranscriptPath(childId, options?.accountSlot, options?.userDataDir);
}

/** 同步读取子代理官方转录全文；文件缺失、越界或不可读返回 `undefined`。 */
export function readAntigravityWorkflowChildTranscript(
  childId: string,
  options?: AntigravityWorkflowIoOptions,
): AntigravityWorkflowTextSnapshot | undefined {
  if (!isValidAntigravitySessionId(childId)) return undefined;
  const path = antigravityWorkflowChildTranscriptPath(childId, options);
  if (!path) return undefined;
  for (const ctx of readContexts(options)) {
    const root = join(antigravityAppDataPath(ctx.acpArgs, ctx.env), 'brain', childId);
    const real = realDescendantPath(root, path);
    if (!real) continue;
    try {
      return readTextSnapshot(real, options?.knownRevision);
    } catch {
      continue;
    }
  }
  return undefined;
}
