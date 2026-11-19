/**
 * interaction 应答（审批 / 提问 / 失败归类）的搬运叶子。
 *
 * 只保留与协议无关的编排：POST 成功才收卡、失败按错误码归类（契约 496）并
 * 决定保留/收卡/提示。宿主注入 post/notice/audit/resolve 与当前会话 id，
 * 适配器保留同名 private shim。
 */

import { L } from '../../i18n';
import type { CanonicalFrameSink } from '../ir';
import type { KapAuditSummary } from './kapCommon';
import { buildApprovalBody, classifyInteractionError } from './kapInteractionWire';

type Json = Record<string, unknown>;

/** 成功收卡时回带的作答载荷：折叠层据此把记录卡定格为「已答」，丢了就成「已跳过」。 */
export interface KapAnswerEcho {
  optionId?: string | string[];
  note?: string;
}

export interface KapInteractionResponderHost {
  /** 当前会话 id（kimi-code 2.5.0 起只有 interaction 应答面）。 */
  session(): { sessionId: string };
  /** POST 已鉴权 REST；失败原样抛出（由 interactionError 归类）。 */
  post(path: string, body: Json): Promise<unknown>;
  /** 推一条用户可见 system.notice（已是本地化文案）。 */
  notice(text: string): void;
  audit(kind: string, summary: KapAuditSummary): void;
  /** 本地收卡（只发本地 resolved，不回写引擎）；`answer` 为本次成功作答载荷。 */
  resolve(id: string, answer?: KapAnswerEcho): void;
}

export class KapInteractionResponder {
  constructor(private readonly host: KapInteractionResponderHost) {}

  respondApproval(
    requestId: string,
    input: { optionId?: string | string[]; note?: string; selectedLabel?: string },
  ): void {
    const body = buildApprovalBody(input);
    const { sessionId } = this.host.session();
    void this.host
      .post(`/sessions/${sessionId}/interactions/${requestId}`, body)
      .then(() =>
        this.host.resolve(requestId, {
          ...(input.optionId === undefined ? {} : { optionId: input.optionId }),
          ...(input.note ? { note: input.note } : {}),
        }),
      )
      .catch((err) => this.interactionError(requestId, err));
  }

  respondQuestion(qid: string, body: Json, answer?: KapAnswerEcho): void {
    const { sessionId } = this.host.session();
    void this.host
      .post(`/sessions/${sessionId}/interactions/${qid}`, body)
      .then(() => this.host.resolve(qid, answer))
      .catch((err) => this.interactionError(qid, err));
  }

  /** interaction 应答错误：40001/网络保留卡；40404/40902 收卡；41001/41002 收卡+提示。 */
  interactionError(id: string, err: unknown): void {
    const cls = classifyInteractionError(err);
    this.host.audit('interaction-answer-failed', {
      id,
      code: cls.code === undefined ? cls.action : String(cls.code),
    });
    if (cls.action === 'resolve' || cls.action === 'resolve-notice') this.host.resolve(id);
    if (cls.action !== 'resolve') {
      this.host.notice(L(`交互应答失败：${cls.message}`, `Interaction response failed: ${cls.message}`));
    }
  }
}


// ------------------------------------------------------------ 交互卡生命周期

/** 只读/可删的字符串集合面（Set<string> 结构兼容）。 */
export interface KapStringSetLike {
  delete(id: string): boolean;
  clear(): void;
  readonly size: number;
  values(): IterableIterator<string>;
}

/** 只读/可删的字符串键映射面（Map<string, …> 结构兼容）。 */
export interface KapStringMapLike {
  delete(id: string): boolean;
  clear(): void;
  readonly size: number;
  keys(): IterableIterator<string>;
}

/** 子问题卡表：键为 `${qid}#${idx}`，值为流与序号（adapter 的 Map 结构兼容）。 */
export interface KapQuestionStepsLike {
  delete(id: string): boolean;
  clear(): void;
  readonly size: number;
  keys(): IterableIterator<string>;
}

export interface KapInteractionLifecycleHost {
  pendingApprovals: KapStringSetLike;
  planOptionLabels: KapStringMapLike;
  questionFlows: KapStringMapLike;
  questionSteps: KapQuestionStepsLike;
  emitFrame: CanonicalFrameSink;
  markResolved(id: string): void;
  audit(kind: string, summary: KapAuditSummary): void;
  resumeWatchdog(): void;
  busy(): boolean;
  agentIds(): string[];
  sessionId(): string;
  api(method: string, path: string): Promise<Json>;
}

/** 交互卡本地生命周期：按 interaction id 收卡、会话终态全收、30min 对账。 */
export class KapInteractionLifecycle {
  constructor(private readonly host: KapInteractionLifecycleHost) {}

  /** 按 interaction_id 收掉审批/提问全部 step；两集合都空才恢复看门狗。
   *  `answer` 只在「本次成功作答的卡」路径传入：单题/末题 POST 成功后收卡必须
   *  原样回带 optionId/note，否则折叠层会把已作答卡按裸事件收敛成「已跳过」。 */
  resolve(interactionId: string, answer?: KapAnswerEcho): void {
    let hit = false;
    if (this.host.pendingApprovals.delete(interactionId)) {
      this.host.planOptionLabels.delete(interactionId);
      this.host.emitFrame({
        kind: 'permission.resolved',
        requestId: interactionId,
        ...(answer?.optionId === undefined ? {} : { optionId: answer.optionId }),
        ...(answer?.note ? { note: answer.note } : {}),
      });
      hit = true;
    }
    const steps = [...this.host.questionSteps.keys()].filter((id) => id.startsWith(`${interactionId}#`));
    // 多 step 同时收卡（对账/终态）无法把一份答案归属到多张卡，只按取消收口。
    const echo = answer && steps.length === 1 ? answer : undefined;
    for (const requestId of steps) {
      this.host.questionSteps.delete(requestId);
      this.host.emitFrame(
        echo
          ? {
              kind: 'permission.resolved',
              requestId,
              ...(echo.optionId === undefined ? {} : { optionId: echo.optionId }),
              ...(echo.note ? { note: echo.note } : {}),
            }
          : { kind: 'permission.resolved', requestId },
      );
    }
    if (steps.length > 0) {
      this.host.questionFlows.delete(interactionId);
      hit = true;
    }
    this.host.markResolved(interactionId);
    if (!hit) this.host.audit('interaction-resolve-unknown', { id: interactionId });
    if (this.host.pendingApprovals.size === 0 && this.host.questionSteps.size === 0) this.host.resumeWatchdog();
    // v2 应答成功/跨宿主 ended 收卡后必须恢复会话状态；否则侧栏/总控台停在 awaiting。
    if (hit) this.host.emitFrame({ kind: 'session.status', status: this.host.busy() ? 'running' : 'idle' });
  }

  /** 宿主本地是否仍持有该 interaction（ingress 换代 tombstone 后的 ended 收卡判据）。 */
  knows(interactionId: string): boolean {
    if (this.host.pendingApprovals.size > 0) {
      for (const id of this.host.pendingApprovals.values()) if (id === interactionId) return true;
    }
    for (const id of this.host.questionFlows.keys()) if (id === interactionId) return true;
    for (const id of this.host.questionSteps.keys()) if (id.startsWith(`${interactionId}#`)) return true;
    return false;
  }

  /**
   * transcript.reset 快照对账：本地 pending 但快照不在册 → 收卡（B6）。
   * 子代理 reset 的快照只代表该 agent，不据此清主 agent 的卡。
   */
  reconcileSnapshotIds(agentId: string, presentIds: readonly string[]): void {
    if (agentId !== 'main') return;
    const present = new Set(presentIds);
    const local = new Set<string>([...this.host.pendingApprovals.values()]);
    for (const id of this.host.questionFlows.keys()) local.add(id);
    for (const requestId of this.host.questionSteps.keys()) local.add(requestId.split('#')[0] ?? requestId);
    for (const id of local) {
      if (!present.has(id)) this.resolve(id);
    }
  }

  /** 会话终态（引擎侧归档/删除）时收掉所有交互卡：只发本地 resolved，不回写死会话。 */
  cancelAll(): void {
    for (const requestId of this.host.pendingApprovals.values()) {
      this.host.emitFrame({ kind: 'permission.resolved', requestId });
      this.host.markResolved(requestId);
    }
    this.host.pendingApprovals.clear();
    this.host.planOptionLabels.clear();
    for (const requestId of this.host.questionSteps.keys()) {
      this.host.emitFrame({ kind: 'permission.resolved', requestId });
    }
    for (const qid of this.host.questionFlows.keys()) this.host.markResolved(qid);
    this.host.questionSteps.clear();
    this.host.questionFlows.clear();
    if (this.host.pendingApprovals.size === 0 && this.host.questionSteps.size === 0) this.host.resumeWatchdog();
  }

  /** 30min 对账：只按服务端终态收本地卡，绝不据此造新卡。 */
  reconcile(): void {
    for (const agentId of this.host.agentIds()) {
      const safeAgent = encodeURIComponent(agentId);
      void this.host
        .api('GET', `/sessions/${this.host.sessionId()}/agents/${safeAgent}/turns?page_size=5`)
        .then((data) => {
          const turns = Array.isArray(data.turns) ? (data.turns as Json[]) : [];
          for (const turn of turns) {
            const items = Array.isArray(turn.items) ? (turn.items as Json[]) : [];
            for (const item of items) {
              if (item.type !== 'tool_call') continue;
              const id = String(item.interaction_id ?? '');
              if (id && String(item.status) === 'ended') this.resolve(id);
            }
          }
        })
        .catch(() => undefined);
    }
  }
}
