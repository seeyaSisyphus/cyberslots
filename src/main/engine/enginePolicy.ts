/**
 * Engine policy — 恢复策略和身份语义下沉。
 */

import type { EngineId, SessionMeta } from '@shared/types';

/**
 * 会话恢复引用 — 不透明，由引擎解释
 */
export interface ResumeRef {
  value: string;
  engine: EngineId;
}

/**
 * 引擎恢复策略
 */
export interface EngineResumePolicy {
  /** 判断是否应跳过恢复（cwd 变化等） */
  shouldSkipResume(meta: SessionMeta, ref: string | undefined): boolean;
  
  /** 比较两个引用是否指向同一会话 */
  sameRef(a: string, b: string): boolean;
  
  /** 解析恢复目标（如 id → 路径） */
  resolveRef(ref: string): string | undefined;
}

const POLICIES: Partial<Record<EngineId, EngineResumePolicy>> = {
  // cwd-bound 引擎
  dsh: {
    shouldSkipResume: (meta, ref) => {
      return !!ref && !!meta.engineSessionCwd && meta.engineSessionCwd !== meta.cwd;
    },
    sameRef: (a, b) => a === b,
    resolveRef: (ref) => ref,
  },
  omp: {
    shouldSkipResume: (meta, ref) => {
      return !!ref && !!meta.engineSessionCwd && meta.engineSessionCwd !== meta.cwd;
    },
    sameRef: (a, b) => a === b,
    resolveRef: (ref) => ref,
  },
  opencode: {
    shouldSkipResume: (meta, ref) => {
      return !!ref && !!meta.engineSessionCwd && meta.engineSessionCwd !== meta.cwd;
    },
    sameRef: (a, b) => a === b,
    resolveRef: (ref) => ref,
  },
  pi: {
    shouldSkipResume: (meta, ref) => {
      return !!ref && !!meta.engineSessionCwd && meta.engineSessionCwd !== meta.cwd;
    },
    sameRef: (a, b) => a === b,
    resolveRef: (ref) => ref,
  },
  qoder: {
    // Qoder 按项目目录落会话（~/.qoder/projects/<编码 cwd>/）；换目录后 resume
    // 会把会话挂到错误的项目分区（工具仍在旧 cwd 跑），按 cwd 绑定处理。
    shouldSkipResume: (meta, ref) => {
      return !!ref && !!meta.engineSessionCwd && meta.engineSessionCwd !== meta.cwd;
    },
    sameRef: (a, b) => a === b,
    resolveRef: (ref) => ref,
  },
};

// 默认策略函数
const DEFAULT_POLICY: EngineResumePolicy = {
  shouldSkipResume: () => false,
  sameRef: (a: string, b: string) => a === b,
  resolveRef: (ref: string) => ref,
};

export function getResumePolicy(engine: EngineId): EngineResumePolicy {
  return POLICIES[engine] ?? DEFAULT_POLICY;
}
