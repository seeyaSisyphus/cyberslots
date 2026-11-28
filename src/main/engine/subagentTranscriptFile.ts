import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { SessionMeta, WorkflowAgentTranscript } from '@shared/types';
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';

import {
  antigravitySubagentTranscriptPath,
  readAntigravitySubagentTranscriptForSession,
} from './antigravity/antigravitySubagentTranscript';
import {
  OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES,
  readOmpSubagentTranscriptFile,
} from './omp/subagentTranscript';

export const SUBAGENT_TRANSCRIPT_FILE_MAX_ENTRIES = OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES;

/** 当请求批量卡中的非主成员（`agentId !== primaryId`）时，按引擎布局派生对应的子代理文件路径。 */
export function resolveDerivedSubagentSessionFile(params: {
  meta: Pick<SessionMeta, 'engine' | 'antigravityAccountSlot'> | undefined;
  userDataDir: string;
  primarySessionFile: string | undefined;
  agentId: string | undefined;
}): string | undefined {
  if (!params.agentId) return undefined;
  if (subagentTranscriptFileLayoutOf(params.meta?.engine) === 'antigravity-brain') {
    return antigravitySubagentTranscriptPath(
      params.agentId,
      params.meta?.antigravityAccountSlot,
      params.userDataDir,
    );
  }
  if (params.primarySessionFile !== undefined) {
    const derived = join(dirname(params.primarySessionFile), `${params.agentId}.jsonl`);
    if (existsSync(derived)) return derived;
  }
  return undefined;
}

/** 按引擎分流读取 task 卡子代理本地转写文件；不支持直读或缺少锚点时返回 `undefined` 以交由 RPC 兜底。 */
export async function readTaskSubagentTranscriptFile(params: {
  meta: Pick<SessionMeta, 'engine' | 'cwd' | 'engineSessionId' | 'antigravityAccountSlot'> | undefined;
  userDataDir: string;
  agentId: string | undefined;
  fileToRead: string | undefined;
  fromByte: number;
  seqBase: number;
  cursor?: unknown;
  cachedFile?: string;
}): Promise<{ result: WorkflowAgentTranscript & { cursor?: unknown; sessionFile?: string }; sessionFile: string } | undefined> {
  const { meta, userDataDir, agentId, fileToRead, fromByte, seqBase, cursor, cachedFile } = params;
  if (meta && subagentTranscriptFileLayoutOf(meta.engine) === 'antigravity-brain') {
    const resolvedFile =
      fileToRead ??
      antigravitySubagentTranscriptPath(agentId ?? '', meta.antigravityAccountSlot, userDataDir);
    if (resolvedFile === undefined && agentId === undefined) return undefined;
    const result = await readAntigravitySubagentTranscriptForSession({
      meta,
      userDataDir,
      agentId,
      sessionFile: fileToRead,
      fromByte,
      seqBase,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(cachedFile !== undefined ? { cachedFile } : {}),
    });
    return { result, sessionFile: result.sessionFile ?? resolvedFile ?? '' };
  }
  const parentSessionFile = meta?.engineSessionId;
  if (fileToRead !== undefined && parentSessionFile !== undefined) {
    const result = await readOmpSubagentTranscriptFile(fileToRead, {
      parentSessionFile,
      ...(meta?.cwd !== undefined ? { cwd: meta.cwd } : {}),
      fromByte,
      seqBase,
    });
    return { result, sessionFile: fileToRead };
  }
  return undefined;
}
