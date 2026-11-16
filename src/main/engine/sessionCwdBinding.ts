/**
 * cwd 绑死会话存储引擎的 resume 跳过判定。
 *
 * 实测：dsh 服务端注册表 id↔cwd 焊死（异 cwd 建会话报 session/conflict，协议
 * 面无释放端点）；omp 会话存 ~/.omp/agent/sessions/<encoded-cwd>/；opencode
 * 会话按 directory 分项目存储（api 调用全部带 x-opencode-directory = 会话
 * cwd，换目录后 GET /session/:id 404）。「同会话换 cwd」的热重启（worktree
 * 合流回源/迁移进隔离区）对这些引擎 resume 必然失败——按 meta.engineSessionCwd
 * （引擎会话建链时的 cwd 锚点，成功 start 时刷新）与 meta.cwd 的失配跳过
 * resume 直接新建，历史经 contextSeed 降级重播兜底。
 * 不受影响（resume 按全局唯一 id、与 cwd 无关，实证/源码级确认）：
 * kimi（~/.kimi-code 全局会话索引，KAP/ACP 同库，跨 cwd 恢复有日志实证）、
 * codex（rollout 按日期全局存，thread/resume 与 cwd 无关）、
 * claude（--resume 跨 project 目录全局查找，有零 API 探针实证）。
 */

import { ENGINE_IDS, ENGINE_MANIFESTS } from '@shared/engines';
import type { EngineId, SessionMeta } from '@shared/types';

import { isSameWorkspacePath } from '../workspace/workspacePaths';

/** 会话存储按 cwd 绑死的引擎集合（实证名单与反例证据见文件头）。
 *  omp 按 cwd 分目录落盘（会话目录 = `~/.omp/agent/sessions/<编码 cwd>/…`），
 *  换目录后 `--session <旧路径>` 虽仍可精确恢复，但会话的**工作区归属**已与 meta.cwd
 *  失配（目录级元数据/工件定位按新 cwd 求值而落空）——按同口径跳过
 *  resume 直接新建，历史由 contextSeed 重播兜底。
 * pi 同列：会话文件路径本身可跨目录打开，但 Pi 以**会话头里的 cwd** 运行工具 ——
 *  换目录后 resume 会让工具在旧目录里跑（UI 显示新 cwd，静默错位），故按 cwd 绑定处理。
 *  antigravity 同列：ACP `session/load` 的 sessionParams 携带 cwd（工作区语义随会话
 *  目录固定），换目录后 resume 会把工具继续钉在旧 conversation 的 cwd；按 cwd 绑定
 *  跳过 resume，改由 contextSeed 在新会话重播历史。 */
export const CWD_BOUND_SESSION_ENGINES = new Set<EngineId>(
  ENGINE_IDS.filter((id) => ENGINE_MANIFESTS[id].cwdBoundResume),
);

/**
 * 是否应跳过本次 resume：cwd 绑死引擎 + 有恢复目标 + 锚点 cwd 与当前 cwd
 * 已失配。engineSessionCwd 缺失（旧数据/从未建链成功）不证否，维持原
 * resume 尝试（dsh 由适配器 session/conflict 换新 id 兜底）。
 */
export function cwdBoundResumeBlocked(
  meta: Pick<SessionMeta, 'engine' | 'cwd' | 'engineSessionCwd'>,
  resumeSessionId: string | undefined,
): boolean {
  return (
    !!resumeSessionId &&
    CWD_BOUND_SESSION_ENGINES.has(meta.engine) &&
    !!meta.engineSessionCwd &&
    !isSameWorkspacePath(meta.engineSessionCwd, meta.cwd)
  );
}
