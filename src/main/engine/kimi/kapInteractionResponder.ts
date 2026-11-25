/**
 * interaction 应答（审批 / 提问 / 失败归类）的搬运叶子。
 *
 * 只保留与协议无关的编排：POST 成功才收卡、失败按错误码归类（契约 496）并
 * 决定保留/收卡/提示。宿主注入 post/notice/audit/resolve 与当前会话 id，
 * 适配器保留同名 private shim。
 */

import { withInteractionResolution } from '@shared/interactionResolution';

import { L } from '../../i18n';
import type { CanonicalFrame, CanonicalFrameSink } from '../ir';
import type { KapAuditSummary, KapInteractionTerminalSource } from './kapCommon';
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
  /** 本地收卡（只发本地 resolved，不回写引擎）；`answer` 仅在 source='answered' 时有效。 */
  resolve(id: string, answer?: KapAnswerEcho, source?: KapInteractionTerminalSource): void;
}

export class KapInteractionResponder {
  constructor(private readonly host: KapInteractionResponderHost) {}

  respondApproval(
    requestId: string,
    input: { optionId?: string | string[]; note?: string; selectedLabel?: string },
  ): void {
    const body = buildApprovalBody(input);
    // decision='cancelled' 是「关闭/取消」而非用户决定：POST 成功也只能按本地取消收口，
    // 绝不能把 cancelled 冒充 answered 或回带 optionId/note。
    const source: KapInteractionTerminalSource =
      body.decision === 'cancelled' ? 'local-cancel' : 'answered';
    const { sessionId } = this.host.session();
    void this.host
      .post(`/sessions/${sessionId}/interactions/${requestId}`, body)
      .then(() =>
        this.host.resolve(
          requestId,
          source === 'answered'
            ? {
                ...(input.optionId === undefined ? {} : { optionId: input.optionId }),
                ...(input.note ? { note: input.note } : {}),
              }
            : undefined,
          source,
        ),
      )
      .catch((err) => this.interactionError(requestId, err));
  }

  respondQuestion(qid: string, body: Json, answer?: KapAnswerEcho): void {
    // dismissed 是关闭整卡（本地取消），不是作答：2xx 也只落 local-cancel，不回带答案。
    const source: KapInteractionTerminalSource =
      body.dismissed === true ? 'local-cancel' : 'answered';
    const { sessionId } = this.host.session();
    void this.host
      .post(`/sessions/${sessionId}/interactions/${qid}`, body)
      .then(() => this.host.resolve(qid, source === 'answered' ? answer : undefined, source))
      .catch((err) => this.interactionError(qid, err));
  }

  /** interaction 应答错误：40001/网络保留卡；40404/40902 收卡；41001/41002 收卡+提示。 */
  interactionError(id: string, err: unknown): void {
    const cls = classifyInteractionError(err);
    this.host.audit('interaction-answer-failed', {
      id,
      code: cls.code === undefined ? cls.action : String(cls.code),
    });
    // 服务端定性终态（40404/40902/41001/41002）收卡，但没有「用户成功作答」证据：
    // 绝不能把本地 registry 里的未确认答案冒充 answered 回带。
    if (cls.action === 'resolve' || cls.action === 'resolve-notice') {
      this.host.resolve(id, undefined, 'authoritative-ended');
    }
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
  hasBlockingQuestion?: () => boolean;
  emitFrame: CanonicalFrameSink;
  markResolved(id: string, source?: KapInteractionTerminalSource): void;
  audit(kind: string, summary: KapAuditSummary): void;
  resumeWatchdog(): void;
  busy(): boolean;
  agentIds(): string[];
  sessionId(): string;
  /** 适配器逻辑代次（对账请求前后必须一致，缺省 0 兼容既有测试）。 */
  generation?(): number;
  /** 适配器已销毁：在途对账响应一律作废。 */
  isDisposed?(): boolean;
  /** 交互卡所属 agent（出卡时记录；缺省 = 旧行为只按 host.agentIds() 域对账）。 */
  interactionAgentId?(id: string): string | undefined;
  /** 对账整体超时（缺省 10s；测试可注入更短值，避免真等 10s）。 */
  reconcileTimeoutMs?(): number;
  api(method: string, path: string): Promise<Json>;
}

/** 交互卡本地生命周期：按 interaction id 收卡、会话终态全收、30min 对账。 */
export class KapInteractionLifecycle {
  private reconciling = false;
  private reconcileRerun = false;
  private readonly reconcileWaiters: Array<(ok: boolean) => void> = [];

  constructor(private readonly host: KapInteractionLifecycleHost) {}

  private hasBlockingInteraction(): boolean {
    return (
      this.host.pendingApprovals.size > 0 ||
      (this.host.hasBlockingQuestion ? this.host.hasBlockingQuestion() : this.host.questionSteps.size > 0)
    );
  }

  /**
   * 请求前的本地 ID 快照：只收「仍有 pending step 的 flow」。
   * 仅存在于 questionFlows、没有待答 step 的空 flow 不参与对账（否则会造出
   * hit=false 的 reconcile-absent 假收卡/假冲突）。
   */
  private localInteractionIds(): Set<string> {
    const local = new Set<string>([...this.host.pendingApprovals.values()]);
    for (const requestId of this.host.questionSteps.keys()) {
      local.add(requestId.split('#')[0] ?? requestId);
    }
    return local;
  }

  /** 按 interaction_id 收掉审批/提问全部 step；两集合都空才恢复看门狗。
   *  `answer` 只在「本次成功作答的卡」路径传入：单题/末题 POST 成功后收卡必须
   *  原样回带 optionId/note，否则折叠层会把已作答卡按裸事件收敛成「已跳过」。 */
  resolve(
    interactionId: string,
    answer?: KapAnswerEcho,
    source: KapInteractionTerminalSource = 'answered',
  ): void {
    let hit = false;
    const resolvedFrames: CanonicalFrame[] = [];
    if (this.host.pendingApprovals.delete(interactionId)) {
      this.host.planOptionLabels.delete(interactionId);
      resolvedFrames.push(
        withInteractionResolution(
          {
            kind: 'permission.resolved',
            requestId: interactionId,
            ...(answer?.optionId === undefined ? {} : { optionId: answer.optionId }),
            ...(answer?.note ? { note: answer.note } : {}),
          },
          source,
        ),
      );
      hit = true;
    }
    const steps = [...this.host.questionSteps.keys()].filter((id) => id.startsWith(`${interactionId}#`));
    // 多 step 同时收卡（对账/终态）无法把一份答案归属到多张卡，只按取消收口。
    const echo = answer && steps.length === 1 ? answer : undefined;
    for (const requestId of steps) {
      this.host.questionSteps.delete(requestId);
      resolvedFrames.push(
        withInteractionResolution(
          echo
            ? {
                kind: 'permission.resolved',
                requestId,
                ...(echo.optionId === undefined ? {} : { optionId: echo.optionId }),
                ...(echo.note ? { note: echo.note } : {}),
              }
            : { kind: 'permission.resolved', requestId },
          // 有答案回带 = 用户真答了；否则按本次收口的权威来源（取消/终态/对账缺席）。
          echo === undefined ? source : 'answered',
        ),
      );
    }
    if (steps.length > 0) {
      this.host.questionFlows.delete(interactionId);
      hit = true;
    }
    // hit=false 只审计、不写 tombstone：cancel/回合末清理已盖 local-cancel 后，
    // 迟到的 POST 2xx 不得把 local-cancel 覆盖成 answered，也不得复活卡片。
    if (hit) this.host.markResolved(interactionId, source);
    else this.host.audit('interaction-resolve-unknown', { id: interactionId });
    const blocking = this.hasBlockingInteraction();
    for (const frame of resolvedFrames) this.host.emitFrame(frame);
    if (hit && !blocking) this.host.emitFrame({ kind: 'session.status', status: this.host.busy() ? 'running' : 'idle' });
    if (!blocking) this.host.resumeWatchdog();
  }

  /** 宿主本地是否仍持有该 interaction（ingress 换代 tombstone 后的 ended 收卡判据）。 */
  knows(interactionId: string): boolean {
    if (this.host.pendingApprovals.size > 0) {
      for (const id of this.host.pendingApprovals.values()) if (id === interactionId) return true;
    }
    // 与 localInteractionIds 同口径：空 flow 不算「本地仍持有」。
    for (const id of this.host.questionSteps.keys()) {
      if (id.startsWith(`${interactionId}#`)) return true;
    }
    return false;
  }

  /**
   * transcript.reset 快照对账：本地 pending 但快照不在册 → 收卡（B6）。
   * 子代理 reset 的快照只代表该 agent，不据此清主 agent 的卡。
   */
  reconcileSnapshotIds(agentId: string, presentIds: readonly string[]): void {
    if (agentId !== 'main') return;
    const present = new Set(presentIds);
    for (const id of this.localInteractionIds()) {
      if (!present.has(id)) this.resolve(id, undefined, 'reconcile-absent');
    }
  }

  /** 会话终态（引擎侧归档/删除）时收掉所有交互卡：只发本地 resolved，不回写死会话。 */
  cancelAll(): void {
    for (const requestId of this.host.pendingApprovals.values()) {
      this.host.emitFrame(
        withInteractionResolution({ kind: 'permission.resolved', requestId }, 'local-cancel'),
      );
      this.host.markResolved(requestId, 'local-cancel');
    }
    this.host.pendingApprovals.clear();
    this.host.planOptionLabels.clear();
    for (const requestId of this.host.questionSteps.keys()) {
      this.host.emitFrame(
        withInteractionResolution({ kind: 'permission.resolved', requestId }, 'local-cancel'),
      );
    }
    for (const qid of this.host.questionFlows.keys()) this.host.markResolved(qid, 'local-cancel');
    this.host.questionSteps.clear();
    this.host.questionFlows.clear();
    if (!this.hasBlockingInteraction()) this.host.resumeWatchdog();
  }

  /**
   * 30min / 失败工具触发的权威对账：
   * GET `/sessions/:id/transcript?agent_id=…&page_size=1`（KAP 1.0 **没有** GET
   * /interactions；`pending_interactions` 与分页独立，page_size=1 只为压低响应体），
   * 聚合所有查询 agent 的 `pending_interactions` 字符串数组，只按服务端缺席收本地卡。
   *
   * 查询域 = `host.agentIds()` ∪ 每张请求前本地卡所属 agent（`interactionAgentId`）。
   * 冻结本地 ID 快照 / sessionId / 代次：任一 agent HTTP 失败、缺键、非数组、含非字符串
   * 都整批 fail-safe 放弃；全部成功且代次/session/dispose 未变才按快照收缺席卡。
   * 某卡所属 agent 未知/未被查询时**不得 resolve**，只记摘要审计并让本次对账按失败
   * 返回（允许下次触发重试）。对账单飞 + 尾随一次重跑，整体 10s 超时防永久锁死。
   *
   * 返回值只表示「本次有有效对账在跑/已派发」；`onSettled` 在**最终一次**合并对账
   * 完成时回调 true（全部成功）或 false（HTTP/shape/timeout/未知 agent/弃用），
   * 供调用方决定是否消费一次性去重键。
   */
  reconcile(onSettled?: (ok: boolean) => void): boolean {
    if (this.host.isDisposed?.()) {
      onSettled?.(false);
      return false;
    }
    const local = this.localInteractionIds();
    if (local.size === 0) {
      onSettled?.(false);
      return false;
    }
    if (this.reconciling) {
      if (onSettled) this.reconcileWaiters.push(onSettled);
      this.reconcileRerun = true;
      return true;
    }
    if (onSettled) this.reconcileWaiters.push(onSettled);
    const sessionId = this.host.sessionId();
    const generation = this.host.generation?.() ?? 0;
    const queryAgents = new Set(this.host.agentIds());
    queryAgents.add('main');
    const cardAgents = new Map<string, string | undefined>();
    const hasCardAgentQuery = typeof this.host.interactionAgentId === 'function';
    if (hasCardAgentQuery) {
      for (const id of local) {
        let agent: string | undefined;
        try {
          agent = this.host.interactionAgentId!(id);
        } catch {
          agent = undefined;
        }
        cardAgents.set(id, agent);
        if (agent) queryAgents.add(agent);
      }
    }
    const agents = [...queryAgents];
    const queriedAgents = new Set(agents);
    this.reconciling = true;
    let abandoned = false;
    let settledOk = false;
    const timeoutMs = this.host.reconcileTimeoutMs?.() ?? 10_000;

    const work = (async () => {
      const pendingOnServer = new Set<string>();
      for (const agentId of agents) {
        const data = await this.host.api(
          'GET',
          `/sessions/${sessionId}/transcript?agent_id=${encodeURIComponent(agentId)}&page_size=1`,
        );
        if (abandoned) return;
        if (!data || !Array.isArray(data.pending_interactions)) {
          throw new ReconcileShapeError('pending_interactions');
        }
        for (const raw of data.pending_interactions) {
          if (typeof raw !== 'string' || raw.length === 0) {
            throw new ReconcileShapeError('pending_interactions-item');
          }
          pendingOnServer.add(raw);
        }
      }
      if (abandoned) return;
      if (this.host.isDisposed?.()) return;
      if ((this.host.generation?.() ?? 0) !== generation) return;
      if (this.host.sessionId() !== sessionId) return;
      let unscoped = false;
      for (const id of local) {
        if (pendingOnServer.has(id) || !this.knows(id)) continue;
        if (hasCardAgentQuery) {
          const agent = cardAgents.get(id);
          if (agent === undefined || agent === '' || !queriedAgents.has(agent)) {
            this.host.audit('interaction-reconcile-unscoped', { id, phase: 'unknown-agent' });
            unscoped = true;
            continue;
          }
        }
        this.resolve(id, undefined, 'reconcile-absent');
      }
      settledOk = !unscoped;
    })();

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        abandoned = true;
        reject(new ReconcileTimeoutError());
      }, timeoutMs);
      timeoutTimer.unref?.();
    });

    void Promise.race([work, timeout])
      .catch((err) => {
        if (this.host.isDisposed?.()) return;
        const phase = err instanceof ReconcileShapeError ? 'shape' : err instanceof ReconcileTimeoutError ? 'timeout' : 'http';
        this.host.audit('interaction-reconcile-abandoned', { phase });
      })
      .finally(() => {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        this.reconciling = false;
        if (this.reconcileRerun) {
          this.reconcileRerun = false;
          if (this.reconcile()) return;
        }
        const waiters = this.reconcileWaiters.splice(0);
        for (const waiter of waiters) waiter(settledOk);
      });
    return true;
  }
}

class ReconcileShapeError extends Error {}
class ReconcileTimeoutError extends Error {}
