import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';

import type { CompatAuditKind } from '@shared/types';

import { kapRecord } from './dialect/wireParse';
import { errorMessage, isKapApiError } from './kapCommon';
import type { KapSteerApiCall } from './kapSteerCancel';

export const KAP_PROMPT_ID_CONFLICT = 40927;
export const KAP_VALIDATION_FAILED = 40001;
export const KAP_PROMPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_TRACKED_STEERS = 128;
const MAX_ACCEPTED_AS_LOG_LEN = 64;

export type KapPutSteerAcceptedAs = 'turn' | 'steer' | 'queue';

export type KapPutSteerDecision =
  | {
      readonly kind: 'accepted';
      readonly promptId: string;
      readonly acceptedAs: KapPutSteerAcceptedAs | 'unknown';
      readonly rawAcceptedAs?: string;
      readonly status: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: 'legacy-admitted';
      readonly promptId: string;
      readonly status: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: 'terminal-rejected';
      readonly promptId: string;
      readonly acceptedAs?: KapPutSteerAcceptedAs;
      readonly status: 'blocked' | 'failed';
      readonly turnId?: string;
    };

export interface KapSteerAttempt {
  readonly attemptId: string;
  readonly retryKey?: string;
}

interface TrackedPromptMeta {
  readonly retryKey?: string;
  readonly siblings: Set<string>;
}

/**
 * 追踪同一排队项的 steer 尝试代际与双键别名：
 *  - 仅在「结果未知（网络错误 / 超时 / 5xx）的同回合立即重试」时复用 `attemptId`，
 *    命中 kimi-code 2.10.1 的 `promptAttempts` 幂等回放避免重复投递；
 *  - 任何已落定终态（消费确认 / `prompt.aborted` / `cancel()` / `turn.ended` / `blocked`/`failed` /
 *    `40927` / 确定性 4xx 拒收 / 降级旧路由）均释放 `retryKey`，下次不改稿重发必铸造新 `prompt_id`，
 *    避免撞上服务端不随 abort 清理的 256 条 `promptAttempts` 缓存而静默吞消息。
 */
export class KapSteerAttemptTracker {
  private readonly retries = new Map<string, string>();
  /** 结果未知（preserveRetry）时摘除 promptMeta 但保留 promptId → retryKey 映射，
   *  使同回合随后抵达的 prompt.aborted / 迟到 user_message 仍能清掉陈旧重试键。 */
  private readonly preservedRetryKeys = new Map<string, string>();
  private readonly promptMeta = new Map<string, TrackedPromptMeta>();
  private readonly abortedPromptIds = new Set<string>();
  private readonly turnErrorCancelledPromptIds = new Set<string>();

  beginAttempt(messageId: string | undefined, contentKey: string): KapSteerAttempt {
    if (!messageId) return { attemptId: randomBytes(4).toString('hex') };
    const retryKey = `${messageId}\0${contentKey}`;
    const existing = this.retries.get(retryKey);
    if (existing) return { attemptId: existing, retryKey };
    const attemptId = randomBytes(4).toString('hex');
    this.rememberMapEntry(this.retries, retryKey, attemptId);
    return { attemptId, retryKey };
  }

  trackPrompt(promptId: string, retryKey?: string): void {
    this.abortedPromptIds.delete(promptId);
    this.turnErrorCancelledPromptIds.delete(promptId);
    this.preservedRetryKeys.delete(promptId);
    this.rememberMapEntry(this.promptMeta, promptId, {
      retryKey,
      siblings: new Set([promptId]),
    });
  }

  isTracked(promptId: string): boolean {
    return this.promptMeta.has(promptId) || this.preservedRetryKeys.has(promptId);
  }

  linkAlias(clientPromptId: string, serverPromptId: string): void {
    if (!clientPromptId || !serverPromptId || clientPromptId === serverPromptId) return;
    const base = this.promptMeta.get(clientPromptId);
    const other = this.promptMeta.get(serverPromptId);
    const siblings = new Set<string>([clientPromptId, serverPromptId]);
    for (const id of base?.siblings ?? []) siblings.add(id);
    for (const id of other?.siblings ?? []) siblings.add(id);
    const merged: TrackedPromptMeta = {
      retryKey: base?.retryKey ?? other?.retryKey,
      siblings,
    };
    for (const id of siblings) this.rememberMapEntry(this.promptMeta, id, merged);
  }

  siblingsOf(promptId: string): string[] {
    const meta = this.promptMeta.get(promptId);
    return meta ? [...meta.siblings] : [promptId];
  }

  releasePrompt(promptId: string, options: { readonly preserveRetry?: boolean } = {}): string[] {
    const meta = this.promptMeta.get(promptId);
    const preservedRetryKey = this.preservedRetryKeys.get(promptId);
    const retryKey = meta?.retryKey ?? preservedRetryKey;
    const siblings = meta ? [...meta.siblings] : [promptId];
    if (options.preserveRetry) {
      if (retryKey) {
        for (const id of siblings) this.rememberMapEntry(this.preservedRetryKeys, id, retryKey);
      }
    } else if (retryKey) {
      this.retries.delete(retryKey);
      for (const [id, key] of this.preservedRetryKeys) {
        if (key === retryKey) this.preservedRetryKeys.delete(id);
      }
    }
    if (!meta) {
      if (!options.preserveRetry) this.preservedRetryKeys.delete(promptId);
      return [promptId];
    }
    for (const id of siblings) this.promptMeta.delete(id);
    return siblings;
  }

  releaseRetryKey(retryKey: string | undefined): void {
    if (!retryKey) return;
    this.retries.delete(retryKey);
    for (const [id, key] of this.preservedRetryKeys) {
      if (key === retryKey) this.preservedRetryKeys.delete(id);
    }
  }

  markAborted(promptId: string, options: { readonly recordIfUntracked?: boolean } = {}): string[] {
    const tracked = this.isTracked(promptId);
    const siblings = this.releasePrompt(promptId);
    if (tracked || options.recordIfUntracked) {
      for (const id of siblings) this.rememberSetEntry(this.abortedPromptIds, id);
    }
    return siblings;
  }

  markTurnErrorCancelled(promptId: string): string[] {
    const siblings = this.releasePrompt(promptId);
    for (const id of siblings) this.rememberSetEntry(this.turnErrorCancelledPromptIds, id);
    return siblings;
  }

  wasAborted(promptId: string): boolean {
    return this.abortedPromptIds.has(promptId);
  }

  wasTurnErrorCancelled(promptId: string): boolean {
    return this.turnErrorCancelledPromptIds.has(promptId);
  }

  clearRetries(): void {
    this.retries.clear();
    this.preservedRetryKeys.clear();
  }

  /** 清空活跃跟踪与重试键，保留有界 `abortedPromptIds` 供仍在途的 PUT 响应感知引擎侧取消。 */
  clearActive(): void {
    this.retries.clear();
    this.preservedRetryKeys.clear();
    this.promptMeta.clear();
  }

  clearAll(): void {
    this.retries.clear();
    this.preservedRetryKeys.clear();
    this.promptMeta.clear();
    this.abortedPromptIds.clear();
    this.turnErrorCancelledPromptIds.clear();
  }

  private rememberSetEntry(set: Set<string>, value: string): void {
    if (set.has(value)) return;
    if (set.size >= MAX_TRACKED_STEERS) {
      const oldest = set.values().next().value as string | undefined;
      if (oldest) set.delete(oldest);
    }
    set.add(value);
  }

  private rememberMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
    if (!map.has(key) && map.size >= MAX_TRACKED_STEERS) {
      const oldest = map.keys().next().value as K | undefined;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }
}

export interface KapSteerSubmitDeps {
  readonly sessionId: string;
  readonly acceptedTurnId: number;
  readonly canSteer: (acceptedTurnId: number) => boolean;
  readonly currentCancelSeq: () => number;
  readonly wasCancelled: (cancelSeqBefore: number, acceptedTurnId: number) => boolean;
  readonly wasPromptAborted: (promptId: string) => boolean;
  readonly wasPromptTurnErrorCancelled: (promptId: string) => boolean;
  readonly restoreContinuationPrompt: (clientPromptId: string, serverPromptId: string) => void;
  readonly isPutSteerUnsupported: () => boolean;
  readonly markPutSteerUnsupported: () => void;
  readonly beginAttempt: (messageId: string | undefined, contentKey: string) => KapSteerAttempt;
  readonly releaseRetryKey: (retryKey: string | undefined) => void;
  readonly releasePrompt: (promptId: string) => void;
  readonly buildContent: (text: string, attachments?: string[], spillCacheKey?: string) => Promise<unknown>;
  readonly api: KapSteerApiCall;
  readonly registerPending: (
    promptId: string,
    messageId: string | undefined,
    acceptedTurnId: number,
    retryKey?: string,
  ) => void;
  readonly aliasPending: (clientPromptId: string, messageId: string | undefined, serverPromptId: string) => void;
  readonly dropUserSteerId: (promptId: string) => void;
  readonly cancelPending: (promptId: string) => void;
  readonly cancelPendingNoLateConfirm: (promptId: string, options?: { readonly preserveRetry?: boolean }) => void;
  readonly abortPromptBestEffort: (promptId: string) => Promise<void>;
  readonly logInfo: (msg: string, data: Record<string, unknown>) => void;
  readonly logWarn: (msg: string, data: Record<string, unknown>) => void;
  readonly audit: (kind: CompatAuditKind, subject: string, detail: string) => void;
}

/** 构造附件本地指纹：保留路径与 size/mtimeMs，刻意不哈希上传后可能变化的 `file_id`。 */
export function buildKapSteerContentKey(text?: string, attachments?: readonly string[]): string {
  const attachmentParts = (attachments ?? []).map((filePath) => {
    try {
      const st = statSync(filePath);
      return `${filePath}:${st.size}:${Math.trunc(st.mtimeMs)}`;
    } catch {
      return filePath;
    }
  });
  return createHash('sha256')
    .update(JSON.stringify([text ?? '', attachmentParts]))
    .digest('hex');
}

/**
 * 构造符合 KAP 2.7+ `promptIdSchema`（`/^[A-Za-z0-9_-]{1,128}$/`）的 steer `prompt_id`：
 *  - 带 `messageId` 时纳入 `[messageId, contentKey, attemptId]` 的完整 SHA-256；
 *    最长 `9 + 24 + 1 + 8 + 1 + 64 = 107` 字符，严格满足 schema。
 *  - 无 `messageId` 时退回随机 ID。
 */
export function buildKapSteerPromptId(
  messageId?: string,
  text?: string,
  attachments?: readonly string[],
  attemptId?: string,
  precomputedContentKey?: string,
): string {
  if (!messageId) return `cs_steer_${randomUUID().replace(/-/g, '')}`;
  const effectiveAttempt = attemptId ?? '0';
  const contentKey = precomputedContentKey ?? buildKapSteerContentKey(text, attachments);
  const digest = createHash('sha256')
    .update(JSON.stringify([messageId, contentKey, effectiveAttempt]))
    .digest('hex');
  const safePrefix = messageId
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 24)
    .replace(/^_+|_+$/g, '');
  const safeAttempt = effectiveAttempt.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || '0';
  return safePrefix
    ? `cs_steer_${safePrefix}_${safeAttempt}_${digest}`
    : `cs_steer_${safeAttempt}_${digest}`;
}

/**
 * 仅在服务端**明确证明**不支持 `PUT /prompts/{prompt_id}` 或 `delivery` 字段时才允许降级旧两段式：
 *  - HTTP 405 Method Not Allowed；
 *  - JSON HTTP 404 且非业务 `40401 session not found`（`code === 404` 或消息明确指向路由缺失；
 *    非 JSON 的代理 HTML 404 不降级）；
 *  - HTTP 400 / `40001` 且消息明确拒绝未知字段 `delivery`。
 */
export function isKapPutSteerUnsupportedError(err: unknown): boolean {
  if (!isKapApiError(err)) return false;
  if (err.httpStatus === 405 || err.code === 405) return true;
  if (
    err.httpStatus === 404 &&
    !/非 JSON|non-JSON/i.test(err.msg) &&
    (err.code === 404 || /route.*not found|has no route/i.test(err.msg))
  ) {
    return true;
  }
  if (
    (err.code === KAP_VALIDATION_FAILED || err.httpStatus === 400) &&
    /unrecognized key.*delivery|unknown (?:field|property).*delivery|(?:"delivery"|delivery)\s+(?:is\s+)?not allowed|additional propert.*delivery/i.test(
      err.msg,
    )
  ) {
    return true;
  }
  return false;
}

/** 网络错误 / 超时（含 408）/ 5xx 属于「结果未知」——保留重试 attemptId 防重投。 */
export function isKapOutcomeUnknownError(err: unknown): boolean {
  if (!isKapApiError(err)) return true;
  return err.httpStatus === 408 || err.httpStatus >= 500 || err.code >= 50000;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 分类 `PUT /sessions/{id}/prompts/{prompt_id}` 的 `code: 0` 响应 `data`：
 *  - `code: 0` 一律视为服务端可能已受理，绝不补发 `POST /prompts`（包括空 `{}` / `null` 异常响应）。
 *  - 缺 `accepted_as` 但含 `prompt_id` 时走 `legacy-admitted`，仅在 `queued` 时调 `prompts:steer`。
 */
export function classifyKapPutSteerResponse(
  data: unknown,
  fallbackPromptId: string,
): KapPutSteerDecision {
  const rec = kapRecord(data);
  const rawPromptId = nonEmptyString(rec?.prompt_id);
  const rawStatus = nonEmptyString(rec?.status) ?? '';
  const rawAcceptedAs = nonEmptyString(rec?.accepted_as);
  const turnId = nonEmptyString(rec?.turn_id);
  const promptId = rawPromptId ?? fallbackPromptId;

  if (rawAcceptedAs === 'turn' || rawAcceptedAs === 'steer' || rawAcceptedAs === 'queue') {
    if (rawStatus === 'blocked' || rawStatus === 'failed') {
      return { kind: 'terminal-rejected', promptId, acceptedAs: rawAcceptedAs, status: rawStatus, turnId };
    }
    return {
      kind: 'accepted',
      promptId,
      acceptedAs: rawAcceptedAs,
      status: rawStatus || (rawAcceptedAs === 'queue' ? 'queued' : 'running'),
      turnId,
    };
  }

  if (rawStatus === 'blocked' || rawStatus === 'failed') {
    return { kind: 'terminal-rejected', promptId, status: rawStatus, turnId };
  }

  if (!rawAcceptedAs && rawPromptId) {
    return { kind: 'legacy-admitted', promptId: rawPromptId, status: rawStatus, turnId };
  }

  return {
    kind: 'accepted',
    promptId,
    acceptedAs: 'unknown',
    ...(rawAcceptedAs ? { rawAcceptedAs } : {}),
    status: rawStatus,
    turnId,
  };
}

async function promoteLegacyQueuedSteer(
  deps: KapSteerSubmitDeps,
  promptId: string,
  cancelSeqBefore: number,
): Promise<boolean> {
  // 回合刚结束的竞态：steer 失败时排队项会自成一回合 — 消息未丢，仍算送达。
  await deps
    .api('POST', `/sessions/${deps.sessionId}/prompts:steer`, { prompt_ids: [promptId] })
    .catch((err) => {
      const detail = errorMessage(err);
      deps.logWarn('kap prompts:steer failed', { sessionId: deps.sessionId, promptId, detail });
      deps.audit('rejected-method', 'kap prompts:steer', detail);
    });
  if (deps.wasCancelled(cancelSeqBefore, deps.acceptedTurnId)) {
    void deps.abortPromptBestEffort(promptId);
    deps.cancelPending(promptId);
    return false;
  }
  return !deps.wasPromptAborted(promptId);
}

async function submitLegacyKapSteer(
  deps: KapSteerSubmitDeps,
  content: unknown,
  messageId: string | undefined,
  cancelSeqBefore: number,
  replacePromptId?: string,
): Promise<boolean> {
  let submittedRaw: unknown;
  try {
    submittedRaw = await deps.api('POST', `/sessions/${deps.sessionId}/prompts`, { content });
  } catch (err) {
    if (replacePromptId) {
      deps.dropUserSteerId(replacePromptId);
      deps.cancelPendingNoLateConfirm(replacePromptId);
    }
    throw err;
  }
  const submitted = kapRecord(submittedRaw);
  const promptId = nonEmptyString(submitted?.prompt_id) ?? '';
  if (deps.wasCancelled(cancelSeqBefore, deps.acceptedTurnId)) {
    if (replacePromptId) {
      deps.dropUserSteerId(replacePromptId);
      deps.cancelPendingNoLateConfirm(replacePromptId);
    }
    if (promptId) void deps.abortPromptBestEffort(promptId);
    return false;
  }
  if (replacePromptId) {
    deps.dropUserSteerId(replacePromptId);
    deps.releasePrompt(replacePromptId);
  }
  if (promptId) {
    deps.registerPending(promptId, messageId, deps.acceptedTurnId);
  } else {
    // 缺 prompt_id 时服务端已入队但无法跟踪；不发 steer.cancelled 以保持与 return true 一致
    //（残留 pre-registered externalKey 随 turn.ended 自然收口，cancel 误发 :abort 为幂等 40402）。
    deps.logWarn('kap legacy steer POST returned no prompt_id', { sessionId: deps.sessionId });
    return true;
  }
  if (String(submitted?.status ?? '') === 'queued') {
    return promoteLegacyQueuedSteer(deps, promptId, cancelSeqBefore);
  }
  return !deps.wasPromptAborted(promptId);
}

export async function submitKapSteer(
  deps: KapSteerSubmitDeps,
  text: string,
  attachments?: string[],
  messageId?: string,
): Promise<boolean> {
  if (!deps.canSteer(deps.acceptedTurnId)) return false;
  const cancelSeqBefore = deps.currentCancelSeq();
  const contentKey = buildKapSteerContentKey(text, attachments);
  const attempt = deps.isPutSteerUnsupported()
    ? undefined
    : deps.beginAttempt(messageId, contentKey);

  let content: unknown;
  try {
    content = await deps.buildContent(text, attachments, attempt?.attemptId);
  } catch (err) {
    deps.releaseRetryKey(attempt?.retryKey);
    throw err;
  }
  if (deps.wasCancelled(cancelSeqBefore, deps.acceptedTurnId)) {
    deps.releaseRetryKey(attempt?.retryKey);
    return false;
  }

  if (deps.isPutSteerUnsupported() || !attempt) {
    return submitLegacyKapSteer(deps, content, messageId, cancelSeqBefore);
  }

  const clientPromptId = buildKapSteerPromptId(messageId, text, attachments, attempt.attemptId, contentKey);
  // PUT 前先登记 clientPromptId：服务端一受理即可在 HTTP 响应返回前推送 WS user_message 或 prompt.aborted。
  deps.registerPending(clientPromptId, messageId, deps.acceptedTurnId, attempt.retryKey);

  let rawData: unknown;
  try {
    rawData = await deps.api('PUT', `/sessions/${deps.sessionId}/prompts/${clientPromptId}`, {
      content,
      delivery: 'steer',
    });
  } catch (err) {
    const detail = errorMessage(err);
    if (isKapPutSteerUnsupportedError(err)) {
      deps.markPutSteerUnsupported();
      deps.logWarn('kap PUT steer unsupported; falling back to legacy prompts:steer', {
        sessionId: deps.sessionId,
        promptId: clientPromptId,
        detail,
      });
      deps.audit('rejected-method', 'kap PUT steer', detail);
      if (deps.wasCancelled(cancelSeqBefore, deps.acceptedTurnId)) {
        deps.dropUserSteerId(clientPromptId);
        deps.cancelPendingNoLateConfirm(clientPromptId);
        return false;
      }
      deps.releaseRetryKey(attempt.retryKey);
      return submitLegacyKapSteer(deps, content, messageId, cancelSeqBefore, clientPromptId);
    }
    if (isKapApiError(err) && err.code === KAP_PROMPT_ID_CONFLICT) {
      // 40927 表示该 prompt_id 已被不同请求占用：绝不降级重投，也绝不误撤对方请求。
      deps.dropUserSteerId(clientPromptId);
      deps.cancelPendingNoLateConfirm(clientPromptId);
      deps.logWarn('kap PUT steer prompt_id conflict', {
        sessionId: deps.sessionId,
        promptId: clientPromptId,
        detail,
      });
      deps.audit('rejected-method', 'kap PUT steer', detail);
      throw err;
    }
    // 宿主 catch/finally 会用 preserveLateConfirmation=false 清理回显台账，
    // 因此内核同步走 allowLateConfirm=false 避免状态分裂；
    // 仅结果未知（网络/超时/5xx）保留 retryKey 供同回合立即重试命中幂等缓存。
    const preserveRetry = isKapOutcomeUnknownError(err);
    deps.cancelPendingNoLateConfirm(clientPromptId, { preserveRetry });
    throw err;
  }

  const decision = classifyKapPutSteerResponse(rawData, clientPromptId);
  if (decision.kind === 'terminal-rejected') {
    deps.logWarn('kap PUT steer rejected terminally', {
      sessionId: deps.sessionId,
      promptId: decision.promptId,
      ...(decision.acceptedAs ? { acceptedAs: decision.acceptedAs } : {}),
      status: decision.status,
      ...(decision.turnId ? { turnId: decision.turnId } : {}),
    });
    deps.audit(
      'rejected-method',
      'kap PUT steer',
      `${decision.status}:${decision.acceptedAs ?? 'unknown'}`,
    );
    deps.dropUserSteerId(clientPromptId);
    if (decision.promptId !== clientPromptId) deps.dropUserSteerId(decision.promptId);
    deps.cancelPendingNoLateConfirm(clientPromptId);
    return false;
  }

  if (deps.wasCancelled(cancelSeqBefore, deps.acceptedTurnId)) {
    const targetPromptId = decision.promptId;
    if (targetPromptId !== clientPromptId) {
      deps.aliasPending(clientPromptId, messageId, targetPromptId);
    }
    void deps.abortPromptBestEffort(targetPromptId);
    deps.cancelPending(targetPromptId);
    return false;
  }

  if (deps.wasPromptAborted(clientPromptId) || deps.wasPromptAborted(decision.promptId)) {
    deps.releasePrompt(clientPromptId);
    if (decision.promptId !== clientPromptId) {
      deps.dropUserSteerId(decision.promptId);
      deps.releasePrompt(decision.promptId);
    }
    return false;
  }

  const turnErrorCancelled =
    deps.wasPromptTurnErrorCancelled(clientPromptId) || deps.wasPromptTurnErrorCancelled(decision.promptId);
  if (turnErrorCancelled) {
    if (
      decision.kind === 'accepted' &&
      (decision.acceptedAs === 'queue' || decision.acceptedAs === 'turn')
    ) {
      // turn.ended(error) 已提前触发 turn-only 取消，但服务端仍受理为 queue/turn（后续会开新回合执行）：
      // 返回 true 防客户端重复投递，并恢复双键供续跑 opener 标记 steerContinuation + late-confirm。
      deps.restoreContinuationPrompt(clientPromptId, decision.promptId);
      deps.logWarn('kap steer accepted as continuation after turn error', {
        sessionId: deps.sessionId,
        promptId: decision.promptId,
        acceptedAs: decision.acceptedAs,
        status: decision.status,
        ...(decision.turnId ? { turnId: decision.turnId } : {}),
      });
      return true;
    }
    deps.releasePrompt(clientPromptId);
    if (decision.promptId !== clientPromptId) {
      deps.dropUserSteerId(decision.promptId);
      deps.releasePrompt(decision.promptId);
    }
    return false;
  }

  if (decision.promptId !== clientPromptId) {
    deps.aliasPending(clientPromptId, messageId, decision.promptId);
  }

  if (decision.kind === 'legacy-admitted') {
    if (decision.status === 'queued') {
      return promoteLegacyQueuedSteer(deps, decision.promptId, cancelSeqBefore);
    }
    return true;
  }

  if (decision.acceptedAs === 'unknown') {
    const safeAcceptedAs = decision.rawAcceptedAs?.slice(0, MAX_ACCEPTED_AS_LOG_LEN);
    deps.logWarn('kap PUT steer unexpected accepted_as', {
      sessionId: deps.sessionId,
      promptId: decision.promptId,
      ...(safeAcceptedAs ? { acceptedAs: safeAcceptedAs } : {}),
      status: decision.status,
    });
    deps.audit(
      'protocol-mismatch',
      'kap PUT steer',
      `accepted_as=${safeAcceptedAs ?? 'missing'}`,
    );
    return true;
  }

  deps.logInfo('kap steer accepted', {
    sessionId: deps.sessionId,
    promptId: decision.promptId,
    acceptedAs: decision.acceptedAs,
    status: decision.status,
    ...(decision.turnId ? { turnId: decision.turnId } : {}),
  });
  return true;
}
