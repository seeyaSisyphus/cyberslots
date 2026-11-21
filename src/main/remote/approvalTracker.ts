/**
 * approvalTracker — 远程审批快照（docs/远程控制实施规格.md §4.5）。
 *
 * 数据源 = engine:event tap（SessionManager/Browser/Computer 旁路），不是引擎侧
 * 真源。permission.request 且会话可见 → add；plan.document → 合成 planDocument 卡
 * （选项仅 Yes）；permission.resolved / turn.ended / contextLost → remove/clear，
 * 被移除项返回给 RemoteService 补发 approval.resolved。桌面重启即清空（内存态）。
 */

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { isRemoteVisible, type PendingApproval } from '@shared/remote';
import { L } from '../i18n';

/** 工具类审批卡寿命上界：服务侧 120s 超时 + 10s 余量（见 pruneExpiredToolCards）。 */
export const TOOL_APPROVAL_MAX_AGE_MS = 130_000;

/** dangerous 判定：browser → write/navigate/sensitive/values/includeBody；computer → write。 */
function isDangerous(env: EngineEventEnvelope): boolean {
  const ev = env.event;
  if (ev.type !== 'permission.request') return false;
  if (ev.origin === 'browser') {
    const a = ev.browserAction;
    if (!a) return false;
    if (a.tier === 'write' || a.tier === 'navigate') return true;
    if (a.sensitive) return true;
    if (a.dataAccess && (a.dataAccess.values || a.dataAccess.includeBody)) return true;
    return false;
  }
  if (ev.origin === 'computer') {
    return ev.computerAction?.tier === 'write';
  }
  return false;
}

export class ApprovalTracker {
  private items = new Map<string, PendingApproval>(); // `${sessionId}|${requestId}` → card

  private static key(sessionId: string, requestId: string): string {
    return `${sessionId}|${requestId}`;
  }

  /** permission.request 收录；会话不可见/已删除返回 undefined（不收录不推送）。 */
  add(meta: SessionMeta | undefined, env: EngineEventEnvelope): PendingApproval | undefined {
    const ev = env.event;
    if (ev.type !== 'permission.request') return undefined;
    if (!meta || !isRemoteVisible(meta)) return undefined;
    const card: PendingApproval = {
      sessionId: meta.id,
      requestId: ev.requestId,
      isQuestion: ev.isQuestion,
      multiSelect: ev.multiSelect,
      canBack: ev.canBack,
      planReview: ev.planReview,
      planReviewIntent: ev.planReviewIntent,
      ...(ev.allowFreeText !== undefined ? { allowFreeText: ev.allowFreeText } : {}),
      title: ev.title,
      body: ev.body,
      // 引擎扩展 UI 的原生形态（Pi `input.placeholder` / `editor.prefill`）：
      // 固定字段集漏拷 = 手机端提问卡丢失引擎给的占位提示与预填正文（桌面
      // PermissionSheet 已消费同两字段）。条件展开与适配器出口同形：缺省不带键。
      ...(ev.placeholder ? { placeholder: ev.placeholder } : {}),
      ...(ev.prefill ? { prefill: ev.prefill } : {}),
      toolCallId: ev.toolCallId,
      options: ev.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind, description: o.description })),
      origin: ev.origin ?? 'engine',
      browserAction: ev.browserAction,
      computerAction: ev.computerAction,
      dangerous: isDangerous(env),
      createdAt: Date.now(),
    };
    this.items.set(ApprovalTracker.key(meta.id, ev.requestId), card);
    return card;
  }

  /** opencode plan_exit 拦截产物：body=计划全文，唯一动作 Yes=按此计划实施（无拒绝按钮，同桌面）。 */
  addPlanDocument(meta: SessionMeta | undefined, questionRequestId: string, planText: string): PendingApproval | undefined {
    if (!meta || !isRemoteVisible(meta)) return undefined;
    const card: PendingApproval = {
      sessionId: meta.id,
      requestId: questionRequestId,
      isQuestion: true,
      planDocument: true,
      title: L('计划评审', 'Plan review'),
      body: planText,
      options: [{ optionId: 'Yes', name: L('按此计划实施', 'Implement this plan'), kind: 'allow_once' }],
      origin: 'engine',
      dangerous: false,
      createdAt: Date.now(),
    };
    this.items.set(ApprovalTracker.key(meta.id, questionRequestId), card);
    return card;
  }

  get(sessionId: string, requestId: string): PendingApproval | undefined {
    return this.items.get(ApprovalTracker.key(sessionId, requestId));
  }

  /** 移除单条（resolved）；返回被移除项供补发 approval.resolved，miss 返回 undefined。 */
  remove(sessionId: string, requestId: string): PendingApproval | undefined {
    const key = ApprovalTracker.key(sessionId, requestId);
    const removed = this.items.get(key);
    if (removed) this.items.delete(key);
    return removed;
  }

  /** 清除会话全部残留（turn.ended / contextLost）；返回被移除列表。 */
  clearSession(sessionId: string): PendingApproval[] {
    const removed: PendingApproval[] = [];
    for (const [key, card] of [...this.items]) {
      if (card.sessionId === sessionId) {
        this.items.delete(key);
        removed.push(card);
      }
    }
    return removed;
  }

  /**
   * opencode plan_exit 的 planDocument 卡在 modes.update(planMode=false) 时解除；
   * 只清该会话的 planDocument 卡并返回被移除项。
   */
  clearPlanDocument(sessionId: string): PendingApproval | undefined {
    for (const [key, card] of [...this.items]) {
      if (card.sessionId === sessionId && card.planDocument) {
        this.items.delete(key);
        return card;
      }
    }
    return undefined;
  }

  /** onMetasChanged 对账：删除不存在/已不可见会话的残留卡。 */
  reconcile(validMetas: SessionMeta[]): PendingApproval[] {
    const visibleIds = new Set(validMetas.filter((m) => isRemoteVisible(m)).map((m) => m.id));
    const removed: PendingApproval[] = [];
    for (const [key, card] of [...this.items]) {
      if (!visibleIds.has(card.sessionId)) {
        this.items.delete(key);
        removed.push(card);
      }
    }
    return removed;
  }

  /**
   * 工具类审批卡（origin browser / computer）的寿命上界。
   *
   * 这两个服务对挂起审批有 **120s 硬超时**（BrowserService / ComputerService 的
   * `APPROVAL_TIMEOUT_MS`），到点必然收尾并发 `permission.resolved` —— 但那条
   * 推送可能因手机断线 / 中继抖动丢失（真机事故：手机端首页横幅挂着两张早已
   * 超时的浏览器审批，点进去两端都没有卡，桌面上也没有「可以答的审批」）。
   * 清账不能全押在推送上，这里按「创建时刻 + 超时 + 10s 余量」兜底淘汰，
   * 保证 `approval.list` 不会长期返回幽灵卡。
   *
   * 引擎侧审批（origin engine / 缺省）**没有超时**、用户可能隔几小时才答，
   * 绝不按时间淘汰 —— 按时间清会让「慢慢看再答」变成永远答不了。
   */
  pruneExpiredToolCards(now: number = Date.now()): PendingApproval[] {
    const removed: PendingApproval[] = [];
    for (const [key, card] of [...this.items]) {
      if (card.origin !== 'browser' && card.origin !== 'computer') continue;
      if (now - card.createdAt <= TOOL_APPROVAL_MAX_AGE_MS) continue;
      this.items.delete(key);
      removed.push(card);
    }
    return removed;
  }

  /** 内存快照：先淘汰超过寿命上界的工具类审批卡，再按 createdAt 升序（最旧最急）。 */
  list(now: number = Date.now()): PendingApproval[] {
    this.pruneExpiredToolCards(now);
    return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
}
