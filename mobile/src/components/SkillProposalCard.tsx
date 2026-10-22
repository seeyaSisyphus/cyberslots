/**
 * SkillProposalCard — 移动端技能提案审核卡（桌面 SkillProposalCard 同构）。
 *
 * 引擎一次产出 1–3 条提案（`msg.skillProposals.items`），每条是完整 SKILL.md 原文 +
 * name/kind/description/evidence。本卡是手机端唯一审核入口：
 *   · 列表：名称 / 新建或改进 / improvement 的覆盖目标 / 用途 / 证据（info 图标 + 计数）；
 *   · 详情：贴底大抽屉（85vh、footer 吸底、safe-area），Preview 走 Markdown、
 *     Source 走 SKILL.md 原文（全文不截断，契约 225）；
 *   · 保存：走主进程权威 RPC `skill.proposalSave`（只传 messageId + index，提案正文由
 *     主进程回读消息库）；improvement 覆盖既有技能，故要求**两击确认**。
 *
 * 只读边界：赛马角色会话（无人值守泳道）通过 `MessageBodyFetcherContext` 识别
 * （泳道没有 session.messageBody），**隐藏保存按钮**；终态不是 completed 时同样禁用。
 * SKILL.md 超阈值时投影层只带 `skillMdDeferred`，展开详情时经 messageBody 取回全文。
 *
 * 不做的（v1 明确边界）：卡片内编辑、improvement diff、自动保存、账号/云端保存。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Info, Lightbulb, RefreshCw, Save, X } from 'lucide-react';

import type {
  RemoteSkillProposalItem,
  RemoteSkillProposalItemStatus,
  RemoteSkillProposalSaveResult,
  RemoteSkillProposalStatusResult,
  RemoteSkillProposalTargetInfo,
  SkillTargetId,
} from '../rpc/protocol';
import { rebuildSkillMd, splitSkillFrontmatter } from '@shared/skillProposal';
import { useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';
import { client, useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { Md } from './MdBody';
import { useMessageBodyFetcher, useSessionId } from './sessionScope';
import { Sheet } from './Sheet';
import { useMessageBody, type ToolCallMsg } from './useToolBody';

type DetailTab = 'preview' | 'source';

/** improvement 两击确认窗口（超时回到单击态，避免「第二次点击」被无限挂起）。 */
const ARM_TIMEOUT_MS = 4000;

/** 默认投影目标（与桌面默认一致；手机端 v1 不提供多目标勾选）。 */
const DEFAULT_TARGETS: SkillTargetId[] = ['claude'];

/** 卡片本地 UI 态：主进程状态 + 查询期/查询失败。 */
type ItemUiState =
  | { kind: 'loading' }
  | { kind: 'unknown' }
  | { kind: 'unavailable' }
  | { kind: 'status'; status: RemoteSkillProposalItemStatus };

/** 目标展示：托管显示技能名；发现技能显示项目/全局 + 技能名。 */
function targetDisplay(t: ReturnType<typeof useT>, target: RemoteSkillProposalTargetInfo | undefined): string {
  if (!target) return '';
  if (target.kind === 'managed') return `${t('skillProposalScopeManaged')} · ${target.name}`;
  const scope = target.scope === 'project' ? t('skillProposalScopeProject') : t('skillProposalScopeGlobal');
  return `${scope} · ${target.name}`;
}

function failureMessage(t: ReturnType<typeof useT>, res: RemoteSkillProposalSaveResult | undefined): string {
  if (!res) return t('skillProposalSaveFailed', { msg: 'no response' });
  if (res.ok) return t('skillProposalSaveFailed', { msg: 'unknown' });
  if (res.code === 'conflict-name') return t('skillProposalConflictName');
  if (res.code === 'manager-off' || res.code === 'skill-manager-off') return t('skillProposalManagerOff');
  if (res.code === 'stale-target') return t('skillProposalStaleTarget');
  if (res.code === 'not-writable') return t('skillProposalNotWritable');
  const failedTargets = (res.targets ?? [])
    .filter((r) => r.status === 'conflict' || r.status === 'error')
    .map((r) => (r.status === 'conflict' ? `${r.target}: conflict ${r.path}` : `${r.target}: ${r.error}`))
    .join(' · ');
  const base = t('skillProposalSaveFailed', { msg: res.error });
  return failedTargets ? `${base} · ${failedTargets}` : base;
}

export function SkillProposalCard({ msg }: { msg: ToolCallMsg }): JSX.Element {
  const t = useT();
  const sessionId = useSessionId();
  // 赛马/无人值守泳道：MessageBodyFetcherContext 只在泳道内提供（race.messageBody）。
  // 该泳道不提供保存通道，卡片按只读呈现（隐藏保存按钮，不调用 RPC）。
  const laneFetch = useMessageBodyFetcher();
  const readOnly = !!laneFetch;
  const { body, loading: bodyLoading, ensure } = useMessageBody(msg);

  const [open, setOpen] = useState(true);
  const [detail, setDetail] = useState<number | null>(null);
  const [tab, setTab] = useState<DetailTab>('preview');
  const [armed, setArmed] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [statuses, setStatuses] = useState<Map<number, ItemUiState>>(() => new Map());
  const [rechecking, setRechecking] = useState(false);
  const [recheckToken, setRecheckToken] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [evidenceOpen, setEvidenceOpen] = useState<Set<number>>(() => new Set());
  const [bodyFailed, setBodyFailed] = useState(false);
  /** 已为哪个提案发起过正文取回（防 effect 在 lane fetch 未落库时反复触发）。 */
  const bodyRequestedFor = useRef<number | null>(null);
  const armTimer = useRef<ReturnType<typeof setTimeout>>();
  const statusSeq = useRef(0);
  const mounted = useRef(true);
  const busyRef = useRef<number | null>(null);
  /** 离场动画期间 detail 已置 null：留最后一帧内容防闪空。 */
  const lastDetail = useRef<number | null>(null);
  if (detail !== null) lastDetail.current = detail;

  const projected = msg.skillProposals?.items;
  /** 把 messageBody 取回的 `skillMd` 合回列表（投影层只 defer 正文，元数据恒内联）。 */
  const items = useMemo<RemoteSkillProposalItem[]>(() => {
    return (projected ?? []).map((p, index) => {
      if (!p.skillMd && p.skillMdDeferred) {
        const full = body?.skillProposals?.items?.[index];
        if (full?.skillMd) return { ...p, skillMd: full.skillMd };
      }
      return p;
    });
  }, [projected, body]);

  const active = msg.status === 'pending' || msg.status === 'in_progress';
  const failed = msg.status === 'failed';
  const canceled = msg.status === 'canceled';
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      statusSeq.current += 1;
      clearTimeout(armTimer.current);
    };
  }, []);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  // 状态/重查变化时清掉两击待确认，防止 drifted→ready 后单击直接保存。
  useEffect(() => {
    clearTimeout(armTimer.current);
    setArmed(null);
  }, [msg.status, recheckToken]);

  // 状态查询：挂载 / 工具完成 / 手动重查 / 回前台时触发。查询返回前按钮禁用。
  useEffect(() => {
    // 先失效所有在途查询：早退分支与保存中的新状态都不会被旧响应覆盖。
    const seq = ++statusSeq.current;
    if (busyRef.current !== null) return;
    // 早退分支（items 清空 / 只读 / 未完成 / 无 session）也要收掉在途 spinner。
    setRechecking(false);
    if (items.length === 0) {
      setStatuses(new Map());
      return;
    }
    if (readOnly) {
      setStatuses(
        new Map(
          items.map((_, index) => [
            index,
            {
              kind: 'status',
              status: { index, state: 'unsupported', reason: 'race-lane', message: t('skillProposalReadOnly') },
            } satisfies ItemUiState,
          ]),
        ),
      );
      return;
    }
    if (!sessionId) {
      setStatuses(new Map(items.map((_, index) => [index, { kind: 'unavailable' } satisfies ItemUiState])));
      return;
    }
    if (msg.status !== 'completed') {
      setStatuses(
        new Map(
          items.map((_, index) => [
            index,
            {
              kind: 'status',
              status: { index, state: 'unsupported', reason: 'not-completed', message: t('skillProposalNotCompleted') },
            } satisfies ItemUiState,
          ]),
        ),
      );
      return;
    }
    setStatuses((prev) => {
      const next = new Map(prev);
      for (let index = 0; index < items.length; index++) {
        if (!next.has(index)) next.set(index, { kind: 'loading' });
      }
      return next;
    });
    setRechecking(true);
    void (async () => {
      try {
        const res = await client.call<RemoteSkillProposalStatusResult>(
          'skill.proposalStatus',
          { sessionId, messageId: msg.id, indexes: items.map((_, index) => index) },
          30_000,
        );
        if (seq !== statusSeq.current) return;
        if (!res || res.ok !== true) {
          setStatuses(
            new Map(items.map((_, index) => [index, { kind: 'unknown' } satisfies ItemUiState])),
          );
          return;
        }
        const next = new Map<number, ItemUiState>();
        for (const item of res.items) next.set(item.index, { kind: 'status', status: item });
        for (let index = 0; index < items.length; index++) {
          if (!next.has(index)) next.set(index, { kind: 'unknown' });
        }
        setStatuses(next);
      } catch {
        if (seq === statusSeq.current) {
          setStatuses(
            new Map(items.map((_, index) => [index, { kind: 'unknown' } satisfies ItemUiState])),
          );
        }
      } finally {
        if (seq === statusSeq.current) setRechecking(false);
      }
    })();
    // t 只用于本地 unsupported 文案，不参与重查。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, msg.id, msg.status, items.length, recheckToken, readOnly]);

  // 回前台/窗口聚焦重查（500ms 去抖，避免 focus 与 visibilitychange 双触发）。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = (): void => {
      if (busyRef.current !== null) return;
      clearTimeout(timer);
      timer = setTimeout(() => setRecheckToken((v) => v + 1), 500);
    };
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') bump();
    };
    window.addEventListener('focus', bump);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', bump);
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(timer);
    };
  }, []);

  const recheck = (): void => setRecheckToken((v) => v + 1);
  const uiStateOf = (index: number): ItemUiState => statuses.get(index) ?? { kind: 'loading' };
  const statusOf = (index: number): RemoteSkillProposalItemStatus | undefined => {
    const state = uiStateOf(index);
    return state.kind === 'status' ? state.status : undefined;
  };
  const canSaveItem = (index: number): boolean => {
    if (readOnly || !sessionId || msg.status !== 'completed' || busy !== null || rechecking) return false;
    const state = statusOf(index);
    if (!state) return false;
    if (state.state === 'drifted') return items[index]?.kind === 'improvement';
    return state.state === 'ready';
  };

  const loadBody = async (): Promise<void> => {
    const ok = await ensure();
    setBodyFailed(!ok);
  };

  const openDetail = (index: number): void => {
    haptics.impact('light');
    setDetail(index);
    setTab('preview');
    setError(null);
    setBodyFailed(false);
  };

  // 详情打开期间按「正文仍未到手」重估取回：tool_use 阶段 skillMd 可能随帧内联，
  // 收卡后同一条提案会切换成 skillMdDeferred（超阈值）。若只在 openDetail 时取一次，
  // 这种在途切换会永久停在「正在取回 SKILL.md…」（没有请求在飞、也没有重试入口）。
  useEffect(() => {
    if (detail === null) return;
    const p = items[detail];
    if (!p || p.skillMd || !p.skillMdDeferred) return;
    if (bodyLoading || bodyFailed) return;
    if (bodyRequestedFor.current === detail) return;
    bodyRequestedFor.current = detail;
    void loadBody();
    // loadBody 依赖 ensure/body；只在「打开 + 正文缺失 + 非在途」时触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, items, bodyLoading, bodyFailed]);

  // 契约 42：详情贴底抽屉必须消费系统返回键；遮罩点击不得误关（dismissable=false）。
  useBackIntercept(detail !== null, () => setDetail(null), { modal: 'skill-proposal-detail' });

  const toggleEvidence = (index: number): void => {
    haptics.impact('light');
    setEvidenceOpen((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const doSave = async (index: number): Promise<void> => {
    const proposal = items[index];
    const status = statusOf(index);
    if (!proposal || !status || !canSaveItem(index) || !sessionId) return;
    if (status.state !== 'ready' && status.state !== 'drifted') return;
    setBusy(index);
    statusSeq.current += 1;
    setError(null);
    try {
      const expectedHash = proposal.kind === 'improvement' ? status.currentHash : undefined;
      const res = await client.call<RemoteSkillProposalSaveResult>(
        'skill.proposalSave',
        {
          sessionId,
          messageId: msg.id,
          index,
          targets: DEFAULT_TARGETS,
          ...(expectedHash ? { expectedHash } : {}),
        },
        120_000,
      );
      if (res?.ok === true) {
        const target: RemoteSkillProposalTargetInfo = res.inPlace
          ? {
              kind: 'discovered',
              name: res.inPlace.name,
              scope: res.inPlace.scope,
              engine: res.inPlace.engine,
              path: res.inPlace.path,
            }
          : status.target;
        setStatuses((prev) =>
          new Map(prev).set(index, {
            kind: 'status',
            status: {
              index,
              state: 'saved',
              target,
              currentHash: status.currentHash,
              savedAt: Date.now(),
            },
          }),
        );
        haptics.notification('success');
        useRemoteStore.getState().showToast(t('skillProposalSaved'));
        if (mounted.current) setTimeout(() => { if (mounted.current) setRecheckToken((v) => v + 1); }, 300);
        return;
      }
      const message = failureMessage(t, res);
      setError(message);
      useRemoteStore.getState().showToast(message);
      setStatuses((prev) => new Map(prev).set(index, { kind: 'unknown' }));
      if (mounted.current) setTimeout(() => setRecheckToken((v) => v + 1), 300);
    } catch (e) {
      const message = t('skillProposalSaveFailed', { msg: e instanceof Error ? e.message : String(e) });
      setError(message);
      useRemoteStore.getState().showToast(message);
      setStatuses((prev) => new Map(prev).set(index, { kind: 'unknown' }));
      if (mounted.current) setTimeout(() => setRecheckToken((v) => v + 1), 300);
    } finally {
      setBusy(null);
    }
  };

  /** improvement 覆盖既有技能：第一次点击进入待确认态，4s 内再点才执行。 */
  const onSaveClick = (index: number): void => {
    const proposal = items[index];
    if (!proposal || !canSaveItem(index)) return;
    const status = statusOf(index);
    if (!status) return;
    if (proposal.kind === 'improvement' && armed !== index) {
      clearTimeout(armTimer.current);
      setArmed(index);
      haptics.impact('light');
      armTimer.current = setTimeout(() => setArmed((a) => (a === index ? null : a)), ARM_TIMEOUT_MS);
      return;
    }
    clearTimeout(armTimer.current);
    setArmed(null);
    // 核心提交 / 覆盖确认：按契约 176 用 medium 级触觉。
    haptics.impact('medium');
    void doSave(index);
  };

  const saveLabel = (proposal: RemoteSkillProposalItem, index: number): string => {
    if (busy === index) return t('skillProposalSaving');
    const state = statusOf(index);
    if (!state) return t('skillProposalSave');
    if (state.state === 'saved') return t('skillProposalSaved');
    if (state.state === 'drifted') {
      const name = proposal.target ?? proposal.name;
      return armed === index ? t('skillProposalConfirmOverwrite', { name }) : t('skillProposalSaveAgain', { name });
    }
    if (state.state === 'ready' && proposal.kind === 'improvement') {
      const name = proposal.target ?? proposal.name;
      return armed === index ? t('skillProposalConfirmOverwrite', { name }) : t('skillProposalOverwrite', { name });
    }
    return t('skillProposalSave');
  };

  const statusHint = (index: number): { text: string; tone: 'muted' | 'warn' | 'err' } | null => {
    const state = uiStateOf(index);
    if (state.kind === 'loading') return { text: t('skillProposalChecking'), tone: 'muted' };
    if (state.kind === 'unknown') return { text: t('skillProposalStateUnknown'), tone: 'muted' };
    if (state.kind === 'unavailable') return { text: t('skillProposalStatusUnavailable'), tone: 'muted' };
    const status = state.status;
    if (status.state === 'saved') {
      return { text: t('skillProposalSavedTo', { path: targetDisplay(t, status.target) }), tone: 'muted' };
    }
    if (status.state === 'drifted') return { text: t('skillProposalDriftWarning'), tone: 'warn' };
    if (status.state === 'conflict') {
      const text =
        status.code === 'conflict-name'
          ? t('skillProposalConflictName')
          : status.code === 'managed-projection'
            ? t('skillProposalManagedProjection')
            : status.code === 'not-writable'
              ? t('skillProposalNotWritable')
              : status.code === 'not-found'
                ? t('skillProposalNotFound')
                : status.code === 'target-missing'
                  ? t('skillProposalTargetMissing')
                  : status.code === 'invalid-proposal'
                    ? t('skillProposalInvalidProposal')
                    : status.message;
      return { text, tone: 'err' };
    }
    if (status.state === 'unsupported') {
      const text =
        status.reason === 'race-lane'
          ? t('skillProposalReadOnly')
          : status.reason === 'manager-off'
            ? t('skillProposalManagerOff')
            : status.reason === 'not-completed'
              ? t('skillProposalNotCompleted')
              : status.reason === 'tool-failed'
                ? t('skillProposalFailed')
                : status.reason === 'invalid-proposal'
                  ? t('skillProposalInvalidProposal')
                  : status.message;
      return { text, tone: 'muted' };
    }
    if (status.state === 'unknown') return { text: t('skillProposalStateUnknown'), tone: 'muted' };
    return null;
  };

  const headerChip = ((): { text: string; tone: 'ok' | 'warn' | 'muted' } | null => {
    if (items.length === 0 || active || failed || canceled || readOnly) return null;
    const states = items.map((_, index) => uiStateOf(index));
    if (states.every((state) => state.kind === 'status' && state.status.state === 'saved')) {
      return { text: t('skillProposalSaved'), tone: 'ok' };
    }
    if (
      states.some(
        (state) =>
          state.kind === 'status' && (state.status.state === 'conflict' || state.status.state === 'drifted'),
      )
    ) {
      return { text: t('skillProposalStateConflict'), tone: 'warn' };
    }
    if (states.some((state) => state.kind === 'status' && state.status.state === 'ready')) {
      return { text: t('skillProposalStateReady'), tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'loading')) {
      return { text: t('skillProposalStateChecking'), tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'unknown')) {
      return { text: t('skillProposalStateUnknownChip'), tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'unavailable')) {
      return { text: t('skillProposalStatusUnavailable'), tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'status' && state.status.state === 'unsupported')) {
      return { text: t('skillProposalStateUnsupported'), tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'status' && state.status.state === 'unknown')) {
      return { text: t('skillProposalStateUnknownChip'), tone: 'muted' };
    }
    return null;
  })();

  const shownIndex = detail ?? lastDetail.current;
  const detailProposal = shownIndex !== null ? items[shownIndex] : undefined;
  const detailSkillMd = detailProposal?.skillMd ?? '';
  // `|| skillMd` 回退会把「只有 frontmatter」的原文当正文渲染；split 在无 frontmatter
  // 时本来就返回全文，空正文应走空态提示。
  const detailBody = detailSkillMd ? splitSkillFrontmatter(detailSkillMd).body.trim() : '';
  const detailSource = detailProposal && detailSkillMd
    ? rebuildSkillMd(detailProposal.name, detailProposal.description, detailSkillMd)
    : '';
  const detailHint = shownIndex !== null ? statusHint(shownIndex) : null;
  /** 失败正文同样可能被投影层 defer（终态超阈值只带 detailDeferred）。 */
  const failureDetail = msg.detail ?? body?.detail;
  const failureDeferred = !!msg.detailDeferred && !failureDetail;

  return (
    <div
      className={`overflow-hidden rounded-xl border transition-all duration-200 ${
        active ? 'border-accent/30 bg-bg-panel' : 'border-line bg-bg-panel/60'
      }`}
    >
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setOpen((v) => !v);
          }}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${active ? 'bg-accent/10 text-accent' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'}`}>
            {active ? <BrandSpinner size={12} /> : <Lightbulb size={12} />}
          </span>
          <span className="truncate text-[13px] font-semibold leading-tight text-ink">{t('skillProposalTitle')}</span>
          {items.length > 0 && (
            <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
              {t('skillProposalCount', { n: items.length })}
            </span>
          )}
          {headerChip && (
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] leading-[14px] ${
                headerChip.tone === 'ok'
                  ? 'bg-ok/10 text-ok'
                  : headerChip.tone === 'warn'
                    ? 'bg-warn/10 text-warn'
                    : 'bg-bg-active/70 text-ink-faint'
              }`}
            >
              {headerChip.text}
            </span>
          )}
          {failed && <span className="shrink-0 text-[10.5px] text-err">{t('skillProposalFailed')}</span>}
          {canceled && <span className="shrink-0 text-[10.5px] text-ink-faint">{t('skillProposalCanceled')}</span>}
        </button>
        {!readOnly && msg.status === 'completed' && items.length > 0 && (
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              recheck();
            }}
            disabled={rechecking || busy !== null}
            aria-label={t('skillProposalRecheck')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover disabled:opacity-40"
          >
            <RefreshCw size={14} className={rechecking ? 'animate-spin' : ''} />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setOpen((v) => !v);
          }}
          aria-label={open ? t('collapse') : t('expand')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint active:bg-bg-hover"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      </div>

      {open && (
        <div className="space-y-2 border-t border-line/60 bg-bg-panel/40 px-3 py-2.5">
          {items.length === 0 ? (
            <div className="whitespace-pre-wrap break-words py-1 text-[11.5px] leading-[17px] text-ink-faint">
              {active ? t('skillProposalLoading') : failed || canceled ? msg.detail || t('skillProposalFailed') : t('skillProposalEmpty')}
            </div>
          ) : (
            items.map((proposal, index) => {
              const disabled = !canSaveItem(index);
              const state = statusOf(index);
              const hint = statusHint(index);
              const toneClass =
                hint?.tone === 'err' ? 'text-err' : hint?.tone === 'warn' ? 'text-warn' : 'text-ink-faint';
              const evOpen = evidenceOpen.has(index);
              return (
                <div key={`${proposal.name}:${index}`} className="rounded-lg bg-bg-panel/50 px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] leading-[18px] text-ink">{proposal.name}</span>
                    <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 text-[9.5px] leading-[11px] text-ink-faint">
                      {proposal.kind === 'improvement' ? t('skillProposalImprove') : t('skillProposalNew')}
                    </span>
                    {proposal.kind === 'improvement' && proposal.target && (
                      <span className="min-w-0 max-w-[45%] shrink truncate font-mono text-[10px] leading-[14px] text-ink-faint">→ {proposal.target}</span>
                    )}
                    {!!proposal.evidence?.length && (
                      <button
                        type="button"
                        onClick={() => toggleEvidence(index)}
                        aria-expanded={evOpen}
                        className="flex shrink-0 items-center gap-1 self-center rounded-md px-1.5 py-1 text-[10px] leading-[14px] text-ink-faint active:bg-bg-hover"
                      >
                        <Info size={11} />
                        {t('skillProposalEvidence', { n: proposal.evidence.length })}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => openDetail(index)}
                      className="shrink-0 self-center rounded-md px-2 py-1.5 text-[11.5px] leading-[16px] text-ink-soft active:bg-bg-hover"
                    >
                      {t('skillProposalPreview')}
                    </button>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => onSaveClick(index)}
                        disabled={disabled}
                        className={`flex shrink-0 items-center gap-1 self-center rounded-md px-2 py-1.5 text-[11.5px] leading-[16px] transition disabled:cursor-not-allowed disabled:opacity-40 ${
                          armed === index
                            ? 'bg-warn/10 text-warn active:bg-warn/20'
                            : state?.state === 'saved'
                              ? 'text-ok'
                              : state?.state === 'drifted' || state?.state === 'conflict'
                                ? 'text-warn'
                                : 'text-ink-soft active:bg-bg-hover'
                        }`}
                      >
                        {busy === index ? (
                          <BrandSpinner size={11} />
                        ) : state?.state === 'saved' ? (
                          <Check size={11} />
                        ) : state?.state === 'drifted' || state?.state === 'conflict' ? (
                          <AlertTriangle size={11} />
                        ) : (
                          <Save size={11} />
                        )}
                        {saveLabel(proposal, index)}
                      </button>
                    )}
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-[17px] text-ink-soft">{proposal.description}</div>
                  {hint && <div className={`mt-0.5 whitespace-pre-wrap break-words text-[10.5px] leading-4 ${toneClass}`}>{hint.text}</div>}
                  {evOpen && !!proposal.evidence?.length && (
                    <div className="mt-1.5 space-y-1 rounded-md bg-bg-input/50 px-2 py-1.5">
                      <div className="text-[10px] font-semibold text-ink-faint">{t('skillProposalEvidenceTitle')}</div>
                      {proposal.evidence.map((path) => (
                        <div key={path} className="break-all font-mono text-[10.5px] leading-4 text-ink-faint">
                          {path}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
          {failed && items.length > 0 && (failureDetail || failureDeferred) && (
            <div className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md bg-err/5 px-2 py-1.5 font-mono text-[10.5px] leading-4 text-err">
              {failureDetail ?? (
                <button type="button" onClick={() => void loadBody()} className="rounded-md px-1.5 py-0.5 active:bg-bg-hover">
                  {bodyLoading ? t('skillProposalBodyLoading') : t('skillProposalRetry')}
                </button>
              )}
            </div>
          )}
          {error && <div className="whitespace-pre-wrap break-words text-[11px] leading-4 text-err">{error}</div>}
          {readOnly && items.length > 0 && <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalReadOnly')}</div>}
          {!readOnly && items.length > 0 && msg.status !== 'completed' && !active && (
            <div className="text-[10.5px] leading-4 text-ink-faint">{t('skillProposalSaveDisabled')}</div>
          )}
        </div>
      )}

      <Sheet
        open={detail !== null}
        onClose={() => setDetail(null)}
        dismissable={false}
        dock
        portal
        cardClassName="h-[85vh] max-h-[88vh] flex flex-col p-0"
      >
        {detailProposal && shownIndex !== null && (
          <>
            <div className="shrink-0 border-b border-line/60 px-4 pb-2.5 pt-3">
              <div className="flex items-start gap-2">
                <Lightbulb size={16} className="mt-0.5 shrink-0 text-accent" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="break-all font-mono text-[13px] font-semibold text-ink">{detailProposal.name}</span>
                    <span className="rounded-full border border-line px-1.5 py-0.5 text-[9.5px] leading-[11px] text-ink-faint">
                      {detailProposal.kind === 'improvement'
                        ? t('skillProposalImproveTarget', { name: detailProposal.target ?? detailProposal.name })
                        : t('skillProposalNew')}
                    </span>
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words text-[11.5px] leading-[17px] text-ink-soft">{detailProposal.description}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setDetail(null)}
                  aria-label={t('skillProposalClose')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 px-4 py-2">
              {(['preview', 'source'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => {
                    haptics.selection();
                    setTab(k);
                  }}
                  aria-pressed={tab === k}
                  className={`rounded-full px-3 py-1 text-[11.5px] leading-[16px] transition ${
                    tab === k ? 'bg-bg-active text-ink' : 'text-ink-faint active:bg-bg-hover'
                  }`}
                >
                  {k === 'preview' ? t('skillProposalPreview') : t('skillProposalSource')}
                </button>
              ))}
              <span className="min-w-0 flex-1" />
              <span className="truncate text-[10px] leading-4 text-ink-faint">{t('skillProposalFrontmatterHint')}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-3 scroll-quiet">
              {!detailSkillMd ? (
                <div className="flex flex-col items-center gap-2 py-8 text-[11.5px] text-ink-faint">
                  {bodyLoading ? (
                    <>
                      <BrandSpinner size={14} />
                      {t('skillProposalBodyLoading')}
                    </>
                  ) : bodyFailed ? (
                    <>
                      {t('skillProposalBodyFailed')}
                      <button
                        type="button"
                        onClick={() => {
                          setBodyFailed(false);
                          void loadBody();
                        }}
                        className="flex items-center gap-1 rounded-md bg-bg-hover px-2.5 py-1 text-ink-soft active:bg-bg-active"
                      >
                        <RefreshCw size={11} />
                        {t('skillProposalRetry')}
                      </button>
                    </>
                  ) : (
                    t('skillProposalBodyLoading')
                  )}
                </div>
              ) : tab === 'preview' ? (
                detailBody ? (
                  <Md text={detailBody} />
                ) : (
                  <div className="text-[11.5px] text-ink-faint">{t('skillProposalEmptyBody')}</div>
                )
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[17px] text-ink-soft">{detailSource}</pre>
              )}
            </div>

            {!!detailProposal.evidence?.length && (
              <div className="shrink-0 border-t border-line/60 px-4 py-2">
                <div className="mb-1 text-[10px] font-semibold text-ink-faint">{t('skillProposalEvidenceTitle')}</div>
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  {detailProposal.evidence.map((path) => (
                    <span key={path} className="break-all font-mono text-[10.5px] leading-4 text-ink-faint">
                      {path}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="shrink-0 border-t border-line/60 px-4 py-3">
              {error && <div className="mb-2 whitespace-pre-wrap break-words text-[11px] leading-4 text-err">{error}</div>}
              <div className="flex items-center gap-2">
                {readOnly ? (
                  <span className="min-w-0 flex-1 text-[10.5px] leading-4 text-ink-faint">{t('skillProposalReadOnly')}</span>
                ) : (
                  <span
                    className={`min-w-0 flex-1 text-[10.5px] leading-4 ${
                      detailHint?.tone === 'err'
                        ? 'text-err'
                        : detailHint?.tone === 'warn'
                          ? 'text-warn'
                          : 'text-ink-faint'
                    }`}
                  >
                    {detailHint?.text ?? ''}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setDetail(null)}
                  className="rounded-lg px-3 py-2 text-[12px] text-ink-soft active:bg-bg-hover"
                >
                  {t('skillProposalClose')}
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() => onSaveClick(shownIndex)}
                    disabled={!canSaveItem(shownIndex) || busy !== null}
                    className={`flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-[12px] font-medium text-white transition active:opacity-80 disabled:cursor-not-allowed disabled:opacity-40 ${
                      armed === shownIndex ? 'bg-warn' : 'bg-accent'
                    }`}
                  >
                    {busy === shownIndex ? (
                      <BrandSpinner size={12} />
                    ) : statusOf(shownIndex)?.state === 'saved' ? (
                      <Check size={12} />
                    ) : statusOf(shownIndex)?.state === 'drifted' || statusOf(shownIndex)?.state === 'conflict' ? (
                      <AlertTriangle size={12} />
                    ) : (
                      <Save size={12} />
                    )}
                    {saveLabel(detailProposal, shownIndex)}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </Sheet>
    </div>
  );
}
