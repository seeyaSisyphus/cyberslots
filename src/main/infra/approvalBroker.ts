/**
 * approvalBroker — browser / computer 两套工具服务共用的「审批挂起通道」。
 *
 * 为什么集中：两个服务各持一份逐字近似的 `PendingApproval` 接口 + `pending` Map
 * + 超时/应答/关停收尾逻辑（120s 超时 resolve(false) + permission.resolved 解锁、
 * answerPermission 的 allow/allow_session 判定与「本会话允许」记忆写入、
 * stop/releaseSession 的挂起清理）。事件编组（preview / options / requestId 前缀）
 * 与记忆键归域仍留在各服务（两者预览与工具分级本就不同），本模块只收
 * 「发出去之后怎么等、怎么收尾」这一段状态机。
 *
 * 叶子模块：不 import electron、不 import 任何服务或适配器；事件出口与授权
 * 记忆由调用方注入（契约 448）。
 *
 * 状态所有权：pending Map / 定时器 / resolve 只在本类持有 —— 服务侧对应字段
 * 已删除，禁止双写。
 */

import type { EngineEventEnvelope } from '@shared/types';

import { log } from '../log/logger';
import type { GrantMemory } from './approvalGate';

/** 日志 scope（与各域服务既有审计口径一致：browser / computer）。 */
export type ApprovalBrokerScope = 'browser' | 'computer' | 'xagent.approval' | (string & {});

export interface ApprovalBrokerCfg {
  /** 挂起上限：超时按拒绝收尾（browser / computer 均为 120s）。 */
  timeoutMs: number;
  /** 日志 scope。 */
  scope: ApprovalBrokerScope;
  /** 事件出口（服务侧注入：WebContents.send + 远程旁路 tap；target 销毁判定在闭包里）。 */
  send: (envelope: EngineEventEnvelope) => void;
  /** 「本会话允许」授权记忆（服务侧持有与清空；本模块只写不读）。 */
  grants: GrantMemory;
  /** 挂起审批集合变动通知（入队 / 应答 / 超时 / 回收），供面板状态即时投影。 */
  onPendingChange?: () => void;
}

export interface ApprovalRequest {
  sessionId: string;
  /** 已构建好的 permission.request 信封（requestId 由服务侧生成并带域前缀）。 */
  envelope: EngineEventEnvelope;
  /** 人类可读摘要（供多会话活动投影只读消费；缺省回退信封 title）。 */
  summary?: string;
  /** 「本会话允许」应答时写入记忆的键（grantKey 产出；undefined = 不可归键不记忆）。 */
  memKey?: string;
  /** 「本会话允许全部」应答时写入的域级键（writeAllGrantKey 产出；undefined = 不提供该档）。 */
  allKey?: string;
  /** devtoolsReadPolicy='session'：首次「本次允许」也自动写入域记忆（仅 browser 用）。 */
  grantOnAllow?: boolean;
  /** 延迟记忆提交：置真时 answer 不直接写入 grants，由调用方依据返回的 optionId 在副作用成功后自行提交/登记。 */
  deferGrantCommit?: boolean;
  /** 可选隔离秘密上下文 ID：taint 切换时由 `rejectContext(secretContextId)` 同步撤销在途审批卡（Wave 4 Step 4.1）。 */
  secretContextId?: string;
}

export interface ApprovalOutcome {
  approved: boolean;
  optionId?: string;
}

/** 「本会话允许全部」的选项 id：一次应答写入域级键（覆盖该域全部工具）。 */
export const ALLOW_SESSION_ALL_OPTION_ID = 'allow_session_all';

export interface PendingApprovalSnapshot {
  requestId: string;
  sessionId: string;
  summary: string;
  requestedAt: number;
  secretContextId?: string;
}

interface PendingApproval {
  sessionId: string;
  summary: string;
  requestedAt: number;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
  allowedOptionIds: ReadonlySet<string>;
  memKey?: string;
  allKey?: string;
  grantOnAllow?: boolean;
  deferGrantCommit?: boolean;
  secretContextId?: string;
}

export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(private readonly cfg: ApprovalBrokerCfg) {}

  /** 通知待审队列快照变化（如控制面板实时投影）；绝不允许回调抛错破坏审批结算路径。 */
  private notifyPendingChange(): void {
    if (!this.cfg.onPendingChange) return;
    try {
      this.cfg.onPendingChange();
    } catch (err) {
      log.warn(this.cfg.scope, 'approval pending callback failed', undefined, err);
    }
  }

  /** 发送审批卡并挂起等待：应答/超时/会话回收/关停任一收尾路径都会 resolve。
   *  信封不是 permission.request（调用方误用）时 fail-closed：不发送、直接拒绝。 */
  request(o: ApprovalRequest): Promise<boolean> {
    return this.requestWithOutcome(o).then((r) => r.approved);
  }

  /** 发送审批卡并返回精确应答结果（approved + 实际 optionId，供需按单次选择传参的调用方消费）。 */
  requestWithOutcome(o: ApprovalRequest): Promise<ApprovalOutcome> {
    const ev = o.envelope.event;
    if (ev.type !== 'permission.request') {
      log.warn(this.cfg.scope, 'approval request ignored: envelope is not permission.request', {
        sessionId: o.sessionId,
      });
      return Promise.resolve({ approved: false });
    }
    const requestId = ev.requestId;
    const summary = o.summary ?? ev.browserAction?.summary ?? ev.title;
    const requestedAt = Date.now();
    this.cfg.send(o.envelope);
    const p = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.emitResolved(o.sessionId, requestId, undefined);
        log.warn(this.cfg.scope, 'approval timed out', { requestId, sessionId: o.sessionId });
        resolve({ approved: false });
        this.notifyPendingChange();
      }, this.cfg.timeoutMs);
      const allowedOptionIds = new Set(ev.options.map((opt) => opt.optionId));
      this.pending.set(requestId, {
        sessionId: o.sessionId,
        summary,
        requestedAt,
        resolve,
        timer,
        allowedOptionIds,
        memKey: o.memKey,
        allKey: o.allKey,
        grantOnAllow: o.grantOnAllow,
        deferGrantCommit: o.deferGrantCommit,
        ...(o.secretContextId ? { secretContextId: o.secretContextId } : {}),
      });
    });
    this.notifyPendingChange();
    return p;
  }

  /** SessionManager 应答路由的落点：'allow'/'allow_session'/'allow_session_all' 判
   *  通过；'allow_session'（或 grantOnAllow 的 'allow'）把本动作写入「本会话允许」
   *  记忆（有 memKey 可归键且非 deferGrantCommit 时），'allow_session_all' 写入域级键（有 allKey 时）。
   *  返回是否有匹配中的挂起审批（无则 false，供路由侧回退引擎通道）。 */
  answer(requestId: string, optionId?: string): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    this.emitResolved(p.sessionId, requestId, optionId);
    log.info(this.cfg.scope, 'approval answered', {
      requestId,
      optionId: optionId ?? '(cancelled)',
    });
    // 信任边界强校验：严禁未下发的伪造/陈旧 optionId 放行，且 allow_session_all 无策略签发 allKey 时一律拒绝。
    const optionOffered =
      optionId !== undefined &&
      (p.allowedOptionIds.size === 0 || p.allowedOptionIds.has(optionId));
    const allowAllPermitted =
      optionId === ALLOW_SESSION_ALL_OPTION_ID && Boolean(p.allKey) && optionOffered;
    if (optionId !== undefined && !optionOffered) {
      log.warn(this.cfg.scope, 'approval answer rejected: optionId not offered by request', {
        requestId,
        optionId,
      });
    } else if (optionId === ALLOW_SESSION_ALL_OPTION_ID && !p.allKey) {
      log.warn(this.cfg.scope, 'approval answer rejected: allow_session_all without allKey', {
        requestId,
      });
    }
    if (
      optionOffered &&
      p.deferGrantCommit !== true &&
      (optionId === 'allow_session' ||
        (p.grantOnAllow === true && optionId === 'allow')) &&
      p.memKey
    ) {
      this.cfg.grants.add(p.memKey);
      log.info(this.cfg.scope, '本会话允许已写入记忆', { memKey: p.memKey });
    }
    // 域级授权：仅在卡片显式提供且主进程签发 allKey 时写入置顶记忆（免受 FIFO 500 淘汰）。
    if (allowAllPermitted && p.allKey) {
      this.cfg.grants.addPinned(p.allKey);
      log.info(this.cfg.scope, '本会话允许全部已写入记忆', { memKey: p.allKey });
    }
    const approved =
      allowAllPermitted ||
      (optionOffered && (optionId === 'allow' || optionId === 'allow_session'));
    p.resolve({
      approved,
      optionId,
    });
    this.notifyPendingChange();
    return true;
  }

  /** 会话回收：只拒该会话的挂起审批（其余会话的挂起与授权不受影响）；返回拒绝条数。 */
  rejectSession(sessionId: string): number {
    let rejected = 0;
    for (const [requestId, p] of this.pending) {
      if (p.sessionId !== sessionId) continue;
      this.pending.delete(requestId);
      clearTimeout(p.timer);
      this.emitResolved(p.sessionId, requestId, undefined);
      p.resolve({ approved: false });
      rejected++;
    }
    if (rejected > 0) {
      log.info(this.cfg.scope, 'approval rejected: session released', { sessionId, rejected });
      this.notifyPendingChange();
    }
    return rejected;
  }

  /** 上下文污点撤销（Wave 4 Step 4.1）：同步拒掉关联该 `secretContextId` 的全部挂起审批并广播 `permission.resolved`。 */
  rejectContext(secretContextId: string): number {
    if (!secretContextId) return 0;
    let rejected = 0;
    for (const [requestId, p] of this.pending) {
      if (p.secretContextId !== secretContextId) continue;
      this.pending.delete(requestId);
      clearTimeout(p.timer);
      this.emitResolved(p.sessionId, requestId, undefined);
      p.resolve({ approved: false });
      rejected++;
    }
    if (rejected > 0) {
      log.info(this.cfg.scope, 'approval rejected: secret context tainted', { rejected });
      this.notifyPendingChange();
    }
    return rejected;
  }

  /** 服务关停：拒掉全部挂起审批（卡片不再悬置；对应执行段走拒绝路径退出）。 */
  rejectAll(): void {
    const count = this.pending.size;
    for (const [requestId, p] of this.pending) {
      clearTimeout(p.timer);
      this.emitResolved(p.sessionId, requestId, undefined);
      p.resolve({ approved: false });
    }
    this.pending.clear();
    if (count > 0) {
      log.info(this.cfg.scope, 'approval rejected: service stopped', { count });
      this.notifyPendingChange();
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** 只读快照：供控制面板按会话投影当前等待确认的审批条目，严禁暴露内部回调或定时器。 */
  pendingSnapshot(): ReadonlyArray<PendingApprovalSnapshot> {
    const out: PendingApprovalSnapshot[] = [];
    for (const [requestId, p] of this.pending) {
      out.push({
        requestId,
        sessionId: p.sessionId,
        summary: p.summary,
        requestedAt: p.requestedAt,
        ...(p.secretContextId ? { secretContextId: p.secretContextId } : {}),
      });
    }
    return out;
  }

  /** 解锁审批卡（超时/回收/关停路径；用户应答路径渲染层已做乐观锁定，此事件兜底）。 */
  private emitResolved(sessionId: string, requestId: string, optionId: string | undefined): void {
    this.cfg.send({
      sessionId,
      ts: Date.now(),
      event: { type: 'permission.resolved', requestId, optionId },
    });
  }
}

export interface EnvelopeTargetSink {
  isDestroyed(): boolean;
  send(channel: string, envelope: EngineEventEnvelope): void;
}

/** 共用的工具审批事件出口路由：统一补齐 `'tool-approval'` 车道并优先走主进程统一出口。 */
export class ApprovalEnvelopeRouter {
  private actionTap?: (envelope: EngineEventEnvelope) => void;
  private externalEmitter?: (envelope: EngineEventEnvelope) => void;

  setActionTap(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.actionTap = cb;
  }

  setExternalEmitter(cb: ((envelope: EngineEventEnvelope) => void) | undefined): void {
    this.externalEmitter = cb;
  }

  emit(
    target: EnvelopeTargetSink | undefined,
    channel: string,
    envelope: EngineEventEnvelope,
  ): void {
    if (!target || target.isDestroyed()) return;
    const tagged: EngineEventEnvelope = envelope.lane ? envelope : { ...envelope, lane: 'tool-approval' };
    if (this.externalEmitter) {
      this.externalEmitter(tagged);
      return;
    }
    target.send(channel, tagged);
    this.actionTap?.(tagged);
  }
}
