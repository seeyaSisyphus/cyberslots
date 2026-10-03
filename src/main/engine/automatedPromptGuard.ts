/**
 * automatedPromptGuard — 自动化输入安全门。
 *
 * 用户主动发送（composer / 明确点击）不经过拦截；只有 origin='auto'
 * 的程序代发路径（定时任务、赛马、自动续跑、结果回流等）受此门约束。
 *
 * 核心规则与 AO sessionguard 同构：
 * - running  = 回合正在执行，禁止再开一个 prompt 并发打断；
 * - awaiting = 停在权限审批 / ask-user 提问弹窗上，注入带 Enter 的
 *              prompt 可能替用户作答，必须拒绝；
 * - 其它状态（idle/starting/error/closed）不做自动发送限制：prompt
 *   自身的 ensureRuntime 会负责等启动/恢复。
 *
 * 门是纯函数，可在 SessionManager 的 prompt 写入前反复校验（写入边界
 * 再验一次），不持有状态、不引入竞态窗口。
 */

import type { PromptOrigin, SessionStatus } from '@shared/types';
import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';
import { L } from '../i18n';

export type { PromptOrigin };

/** 会阻止自动发送的会话状态；null = 放行。 */
export function automatedPromptBlockingStatus(status: SessionStatus | undefined): 'running' | 'awaiting' | null {
  return status === 'running' || status === 'awaiting' ? status : null;
}

/** 构造带哨兵的可读错误，调用方按 AUTOMATED_PROMPT_BLOCKED 识别并决定
 *  排队/跳过/终止重试。 */
export function automatedPromptBlockedError(status: SessionStatus | undefined, sessionId?: string): Error {
  const blocked = automatedPromptBlockingStatus(status);
  const reason =
    blocked === 'awaiting'
      ? L(
          '会话正在等待审批或回答，自动发送已拦截（不会替用户作答）',
          'Session is waiting for approval or an answer — automated send blocked to avoid answering on your behalf',
        )
      : L(
          '会话正在运行，自动发送已拦截（避免打断当前回合）',
          'Session is running — automated send blocked to avoid interrupting the active turn',
        );
  return new Error(`${AUTOMATED_PROMPT_BLOCKED}:${blocked ?? 'busy'}: ${reason}${sessionId ? ` [${sessionId}]` : ''}`);
}

/** 自动发送前/写入引擎前的纯校验；origin 不是 auto 时恒放行。 */
export function assertAutomatedPromptAllowed(status: SessionStatus | undefined, origin: PromptOrigin | undefined): void {
  if (origin !== 'auto') return;
  if (automatedPromptBlockingStatus(status)) throw automatedPromptBlockedError(status);
}

/** 哨兵 + 内部会话 id 前缀正则：`AUTOMATED_PROMPT_BLOCKED:running: `。
 *  展示前剥掉 —— 这两个是**程序间协议**（重试判定按它匹配），不是给用户看的。
 *  会话 id 是内部 UUID，出现在错误横幅里既无意义又像故障。 */
const BLOCKED_PREFIX = new RegExp(`^${AUTOMATED_PROMPT_BLOCKED}:[a-z]+:\\s*`);

/** 把门拦截错误转成可直接展示给用户的文案（剥哨兵与内部 id）。
 *  赛马横幅等**面向用户**的出口必须走它；重试/跳过等**程序判定**仍用原始
 *  message（`includes(AUTOMATED_PROMPT_BLOCKED)`）。 */
export function automatedPromptBlockedDisplayText(message: string): string {
  return message
    .replace(BLOCKED_PREFIX, '')
    .replace(/\s*\[[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]\s*$/i, '')
    .trim();
}
