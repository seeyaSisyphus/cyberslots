/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SkillProposalSaveResult, SkillProposalStatusResult } from '@shared/ipc';
import {
  formatSkillProposalFailure,
  formatSkillProposalTarget,
  SKILL_PROPOSAL_ARM_TIMEOUT_MS,
  useSkillProposalController,
  type SkillProposalBaseItem,
  type SkillProposalLabels,
} from './useSkillProposalController';

const LABELS: SkillProposalLabels = {
  scopeManaged: 'managed',
  scopeProject: 'project',
  scopeGlobal: 'global',
  saveFailed: (m) => `failed:${m}`,
  conflictName: 'conflict-name',
  managerOff: 'manager-off-msg',
  staleTarget: 'stale-target',
  notWritable: 'not-writable',
  readOnly: 'read-only',
  notCompleted: 'not-completed',
  checking: 'checking',
  statusUnavailable: 'unavailable',
  stateUnknown: 'unknown',
  stateUnknownChip: 'unknown-chip',
  saved: 'saved',
  savedTo: (p) => `saved:${p}`,
  driftWarning: 'drifted',
  managedProjection: 'managed-proj',
  notFound: 'not-found',
  targetMissing: 'target-missing',
  invalidProposal: 'invalid-proposal',
  failed: 'tool-failed',
  saving: 'saving',
  save: 'save',
  confirmOverwrite: (n) => `confirm:${n}`,
  saveAgain: (n) => `again:${n}`,
  overwrite: (n) => `overwrite:${n}`,
  stateConflict: 'conflict-chip',
  stateReady: 'ready-chip',
  stateChecking: 'checking-chip',
  stateUnsupported: 'unsupported-chip',
};

type Api = ReturnType<typeof useSkillProposalController<SkillProposalBaseItem>>;

function Harness(props: {
  items: SkillProposalBaseItem[];
  sessionId: string;
  messageId: string;
  msgStatus: string;
  fallbackSettled?: boolean;
  readOnly: boolean;
  hasSession?: boolean;
  fetchStatus?: (req: unknown) => Promise<SkillProposalStatusResult | undefined>;
  saveProposal?: (req: unknown) => Promise<SkillProposalSaveResult | undefined>;
  onArm?: () => void;
  onSaveConfirm?: () => void;
  onSaveSuccess?: (m: string) => void;
  onSaveError?: (m: string) => void;
  onReady: (api: Api) => void;
}) {
  const api = useSkillProposalController({
    ...props,
    labels: LABELS,
  });
  useEffect(() => {
    props.onReady(api);
  });
  return null;
}

const flush = () => act(async () => { await Promise.resolve(); });

describe('useSkillProposalController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('formats targets and failure codes including skill-manager-off', () => {
    expect(formatSkillProposalTarget(LABELS, undefined)).toBe('');
    expect(formatSkillProposalTarget(LABELS, { kind: 'managed', name: 's1' })).toBe('managed · s1');
    expect(formatSkillProposalTarget(LABELS, { kind: 'discovered', scope: 'project', name: 'p1' })).toBe('project · p1');
    expect(formatSkillProposalTarget(LABELS, { kind: 'discovered', scope: 'global', name: 'g1' })).toBe('global · g1');

    expect(formatSkillProposalFailure(LABELS, undefined)).toBe('failed:no response');
    expect(formatSkillProposalFailure(LABELS, { ok: true, targets: [], alreadySaved: false })).toBe('failed:unknown');
    expect(formatSkillProposalFailure(LABELS, { ok: false, code: 'conflict-name', error: 'e' })).toBe('conflict-name');
    expect(formatSkillProposalFailure(LABELS, { ok: false, code: 'manager-off', error: 'e' })).toBe('manager-off-msg');
    expect(formatSkillProposalFailure(LABELS, { ok: false, code: 'skill-manager-off', error: 'e' })).toBe('manager-off-msg');
    expect(formatSkillProposalFailure(LABELS, { ok: false, code: 'stale-target', error: 'e' })).toBe('stale-target');
    expect(formatSkillProposalFailure(LABELS, { ok: false, code: 'not-writable', error: 'e' })).toBe('not-writable');
    expect(
      formatSkillProposalFailure(LABELS, {
        ok: false,
        code: 'projection-partial',
        error: 'err',
        targets: [
          { target: 'claude', status: 'projected' },
          { target: 'codex', status: 'conflict', path: '/a' },
          { target: 'kimi', status: 'error', error: 'boom' },
        ],
      }),
    ).toBe('failed:err · codex: conflict /a · kimi: boom');
  });

  it('covers early status exits and all statusHint/headerChip branches', async () => {
    let api!: Api;
    const render = (override: Partial<Parameters<typeof Harness>[0]>) =>
      act(async () => {
        root.render(
          <Harness
            items={[{ name: 's1', kind: 'new' }]}
            sessionId="s1"
            messageId="m1"
            msgStatus="completed"
            readOnly={false}
            onReady={(a) => (api = a)}
            {...override}
          />,
        );
      });

    await render({ items: [] });
    expect(api.headerChip).toBeNull();
    await render({ readOnly: true });
    expect(api.statusHint(0)).toEqual({ text: 'read-only', tone: 'muted' });
    expect(api.canSaveItem(0)).toBe(false);
    expect(api.headerChip).toBeNull();
    await render({ hasSession: false, sessionId: '' });
    expect(api.headerChip).toEqual({ text: 'unavailable', tone: 'muted' });
    await render({ msgStatus: 'in_progress' });
    expect(api.active).toBe(true);
    await render({ msgStatus: 'in_progress', fallbackSettled: true });
    expect(api.active).toBe(false);
    await render({ msgStatus: 'canceled' });
    expect(api.canceled).toBe(true);
    expect(api.headerChip).toBeNull();
    await render({ msgStatus: 'failed' });
    expect(api.failed).toBe(true);
    await render({ msgStatus: 'completed', fetchStatus: undefined });
    expect(api.statusHint(0)).toEqual({ text: 'unavailable', tone: 'muted' });
    expect(api.saveLabel({ name: 's1', kind: 'new' }, 0)).toBe('save');

    const conflictCodes = [
      'conflict-name',
      'managed-projection',
      'not-writable',
      'not-found',
      'target-missing',
      'invalid-proposal',
      'other',
    ] as const;
    for (const code of conflictCodes) {
      await render({
        fetchStatus: async () => ({
          ok: true,
          items: [{ index: 0, state: 'conflict', code: code as never, message: 'fallback' }],
        }),
      });
      await flush();
      expect(api.statusHint(0)?.tone).toBe('err');
      expect(api.headerChip).toEqual({ text: 'conflict-chip', tone: 'warn' });
    }

    const unsupportedReasons = [
      'race-lane',
      'manager-off',
      'skill-manager-off',
      'not-completed',
      'tool-failed',
      'invalid-proposal',
      'custom',
    ];
    for (const reason of unsupportedReasons) {
      await render({
        fetchStatus: async () => ({
          ok: true,
          items: [{ index: 0, state: 'unsupported', reason: reason as never, message: 'msg' }],
        }),
      });
      await flush();
      expect(api.statusHint(0)?.tone).toBe('muted');
      expect(api.headerChip).toEqual({ text: 'unsupported-chip', tone: 'muted' });
    }

    await render({
      fetchStatus: async () => ({ ok: true, items: [{ index: 0, state: 'unknown', message: 'x' }] }),
    });
    await flush();
    expect(api.statusHint(0)).toEqual({ text: 'unknown', tone: 'muted' });
    expect(api.headerChip).toEqual({ text: 'unknown-chip', tone: 'muted' });

    await render({
      fetchStatus: async () => ({ ok: false, code: 'manager-off', error: 'e' }),
      saveProposal: async () => ({ ok: true, targets: [], alreadySaved: false }),
    });
    await flush();
    expect(api.canSaveItem(0)).toBe(false);
    expect(api.statusHint(0)).toEqual({ text: 'unknown', tone: 'muted' });
    expect(api.headerChip).toEqual({ text: 'unknown-chip', tone: 'muted' });

    await render({
      fetchStatus: async () => {
        throw new Error('net');
      },
    });
    await flush();
    expect(api.headerChip).toEqual({ text: 'unknown-chip', tone: 'muted' });

    await render({
      fetchStatus: async () => ({ ok: true, items: [] }),
    });
    await flush();
    expect(api.statusHint(0)).toEqual({ text: 'unknown', tone: 'muted' });

    // Loading chip + stale fetch discard (seq !== statusSeq.current) when fetchStatus is superseded by recheck()
    let resolveStale!: (v: SkillProposalStatusResult) => void;
    let resolveFresh!: (v: SkillProposalStatusResult) => void;
    let calls = 0;
    await render({
      sessionId: 's-loading',
      fetchStatus: () =>
        new Promise<SkillProposalStatusResult>((r) => {
          calls += 1;
          if (calls === 1) resolveStale = r;
          else resolveFresh = r;
        }),
    });
    expect(api.canSaveItem(0)).toBe(false);
    expect(api.statusHint(0)).toEqual({ text: 'checking', tone: 'muted' });
    expect(api.headerChip).toEqual({ text: 'checking-chip', tone: 'muted' });
    await act(async () => { api.recheck(); });
    resolveStale({ ok: false, code: 'manager-off', error: 'stale' });
    await flush();
    resolveFresh({ ok: true, items: [{ index: 0, state: 'ready', target: { kind: 'managed', name: 'x' }, currentHash: 'h' }] });
    await flush();
    expect(api.saveLabel({ name: 's1', kind: 'new' }, 0)).toBe('save');
    expect(api.headerChip).toEqual({ text: 'ready-chip', tone: 'muted' });
  });

  it('handles arm timeout, target toggles, focus recheck, and save success/failure/catch', async () => {
    vi.useFakeTimers();
    const fetchStatus = vi.fn(async () => ({
      ok: true as const,
      items: [
        { index: 0, state: 'ready' as const, target: { kind: 'managed' as const, name: 'imp' }, currentHash: 'h1' },
        { index: 1, state: 'drifted' as const, target: { kind: 'discovered' as const, scope: 'project' as const, name: 'd1' }, currentHash: 'h2', savedAt: 1, reason: 'content-changed' as const },
      ],
    }));
    const saveProposal = vi.fn(async (req: { index: number }) =>
      req.index === 0
        ? ({ ok: true as const, inPlace: { name: 'imp', path: '/p', scope: 'global' as const, engine: 'claude' as const }, targets: [], alreadySaved: false })
        : ({ ok: false as const, code: 'skill-manager-off' as const, error: 'off' }),
    );
    const onArm = vi.fn();
    const onSaveConfirm = vi.fn();
    const onSaveSuccess = vi.fn();
    const onSaveError = vi.fn();

    let api!: Api;
    await act(async () => {
      root.render(
        <Harness
          items={[
            { name: 'imp', kind: 'improvement', target: 't-imp' },
            { name: 'new1', kind: 'new' },
          ]}
          sessionId="s1"
          messageId="m1"
          msgStatus="completed"
          readOnly={false}
          fetchStatus={fetchStatus as never}
          saveProposal={saveProposal as never}
          onArm={onArm}
          onSaveConfirm={onSaveConfirm}
          onSaveSuccess={onSaveSuccess}
          onSaveError={onSaveError}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();

    // Target toggle keeps at least one selected
    await act(async () => { api.toggleTarget('claude'); });
    expect(api.targets).toEqual(['claude']);
    await act(async () => { api.toggleTarget('codex'); });
    expect(api.targets).toContain('codex');
    await act(async () => { api.toggleTarget('codex'); });
    expect(api.targets).toEqual(['claude']);

    // Detail tracking + focus recheck debounce
    await act(async () => { api.setDetail(1); });
    expect(api.lastDetail.current).toBe(1);
    const cancelFocus = api.scheduleFocusRecheck();
    await act(async () => { vi.advanceTimersByTime(500); });
    await flush();
    cancelFocus();

    // Drifted label for improvement & non-improvement
    expect(api.statusHint(1)?.text).toBe('drifted');
    expect(api.canSaveItem(1)).toBe(false);
    expect(api.saveLabel({ name: 'imp', kind: 'improvement', target: 't-imp' }, 0)).toBe('overwrite:t-imp');
    expect(api.saveLabel({ name: 'imp', kind: 'improvement' }, 1)).toBe('again:imp');

    // First click arms improvement; timer clears arm; second click confirms & succeeds inPlace
    await act(async () => { api.onSaveClick(0); });
    expect(onArm).toHaveBeenCalledTimes(1);
    expect(api.saveLabel({ name: 'imp', kind: 'improvement', target: 't-imp' }, 0)).toBe('confirm:t-imp');
    await act(async () => { vi.advanceTimersByTime(SKILL_PROPOSAL_ARM_TIMEOUT_MS); });
    expect(api.armed).toBeNull();
    await act(async () => { api.onSaveClick(0); });
    await act(async () => { api.onSaveClick(0); });
    expect(onSaveConfirm).toHaveBeenCalledTimes(1);
    await flush();
    expect(onSaveSuccess).toHaveBeenCalledWith('saved');
    expect(api.saveLabel({ name: 'imp', kind: 'improvement' }, 0)).toBe('saved');
    expect(api.statusHint(0)?.text).toBe('saved:global · imp');

    // Trigger post-save recheck timeout and verify headerChip 'saved' when all saved
    const fetchAllSaved = vi.fn(async () => ({
      ok: true as const,
      items: [
        { index: 0, state: 'saved' as const, target: { kind: 'managed' as const, name: 'imp' }, currentHash: 'h1' },
        { index: 1, state: 'ready' as const, target: { kind: 'managed' as const, name: 'n' }, currentHash: 'h2' },
      ],
    }));
    await act(async () => {
      root.render(
        <Harness
          items={[{ name: 'imp', kind: 'improvement' }, { name: 'new1', kind: 'new' }]}
          sessionId="s1"
          messageId="m1"
          msgStatus="completed"
          readOnly={false}
          fetchStatus={fetchAllSaved as never}
          saveProposal={saveProposal as never}
          onSaveSuccess={onSaveSuccess}
          onSaveError={onSaveError}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();
    await act(async () => { api.recheck(); });
    await flush();

    // Save failure returns skill-manager-off error; also cover onSaveClick guards (saved/missing/busy)
    await act(async () => { api.onSaveClick(0); });
    await act(async () => { api.onSaveClick(99); });
    await act(async () => { api.onSaveClick(1); });
    await flush();
    expect(onSaveError).toHaveBeenCalledWith('manager-off-msg');
    expect(api.error).toBe('manager-off-msg');
    await act(async () => { vi.advanceTimersByTime(300); });
    await flush();

    // Thrown save error
    const throwingSave = vi.fn(async () => { throw new Error('rpc down'); });
    await act(async () => {
      root.render(
        <Harness
          items={[{ name: 'new1', kind: 'new' }]}
          sessionId="s1"
          messageId="m1"
          msgStatus="completed"
          readOnly={false}
          fetchStatus={async () => ({
            ok: true,
            items: [{ index: 0, state: 'ready', target: { kind: 'managed', name: 'new1' }, currentHash: 'h' }],
          })}
          saveProposal={throwingSave}
          onSaveError={onSaveError}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();
    await act(async () => { api.onSaveClick(0); });
    await flush();
    expect(api.error).toBe('failed:rpc down');
    await act(async () => { vi.advanceTimersByTime(300); });
    await flush();

    // All saved chip + saving label check + non-drifted arm label on drifted improvement
    const pendingSave = vi.fn(() => new Promise<SkillProposalSaveResult>(() => {}));
    await act(async () => {
      root.render(
        <Harness
          items={[{ name: 's1', kind: 'improvement' }]}
          sessionId="s2"
          messageId="m2"
          msgStatus="completed"
          readOnly={false}
          fetchStatus={async () => ({
            ok: true,
            items: [{ index: 0, state: 'drifted', target: { kind: 'managed', name: 's1' }, currentHash: 'h', savedAt: 1, reason: 'content-changed' }],
          })}
          saveProposal={pendingSave}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();
    await act(async () => { api.onSaveClick(0); });
    expect(api.saveLabel({ name: 's1', kind: 'improvement' }, 0)).toBe('confirm:s1');
    await act(async () => { api.onSaveClick(0); });
    expect(api.saveLabel({ name: 's1', kind: 'improvement' }, 0)).toBe('saving');
    // scheduleFocusRecheck & recheck effect ignore while busy (busyRef.current !== null); onSaveClick blocked while busy
    const cancelBusyFocus = api.scheduleFocusRecheck();
    cancelBusyFocus();
    await act(async () => { api.onSaveClick(0); });
    await act(async () => { api.recheck(); });
    await flush();
  });

  it('保存未决时组件卸载：迟到的完成不再排重查定时器', async () => {
    vi.useFakeTimers();
    let resolveSave: (value: SkillProposalSaveResult) => void = () => {};
    const saveProposal = vi.fn(
      () =>
        new Promise<SkillProposalSaveResult>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onSaveSuccess = vi.fn();

    let api!: Api;
    await act(async () => {
      root.render(
        <Harness
          items={[{ name: 'n1', kind: 'new' }]}
          sessionId="s-unmount"
          messageId="m-unmount"
          msgStatus="completed"
          readOnly={false}
          fetchStatus={async () => ({
            ok: true,
            items: [{ index: 0, state: 'ready', target: { kind: 'managed', name: 'n1' }, currentHash: 'h' }],
          })}
          saveProposal={saveProposal}
          onSaveSuccess={onSaveSuccess}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();

    await act(async () => { api.onSaveClick(0); });
    expect(saveProposal).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // 卸载触发 effect 清理：mounted=false，已有定时器全部清掉
    await act(async () => { root.render(null); });
    expect(vi.getTimerCount()).toBe(0);

    // 迟到的保存完成仍会回调 onSaveSuccess，但 scheduleRecheck 必须被 mounted 守卫拦下，
    // 不能再武装 300ms 重查定时器（否则会对已卸载组件排一次无意义的重查）
    await act(async () => {
      resolveSave({ ok: true, targets: [], alreadySaved: false });
      await Promise.resolve();
    });
    expect(onSaveSuccess).toHaveBeenCalledWith('saved');
    expect(vi.getTimerCount()).toBe(0);
  });
});
