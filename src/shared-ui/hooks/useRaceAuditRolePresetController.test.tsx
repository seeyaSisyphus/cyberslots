// @vitest-environment jsdom
/**
 * useRaceAuditRolePresetController 单元测试：
 *  - 内置预设编辑文案后「恢复默认」仅清除文案覆写，完整保留模型绑定；
 *  - 新建自定义生成空白条目并立即落盘；已存在完全空白条目时直接复用聚焦；
 *  - 文本修改防抖实时保存，切换/卸载/flushPending 立即落盘；模型修改立即落盘；
 *  - 删除自定义预设会取消该条目的待发防抖并下发 deleteAuditRolePresetIds。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_CUSTOM_AUDIT_ROLE_PRESETS,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import {
  AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS,
  toPersistedAuditRolePreset,
  useRaceAuditRolePresetController,
  type AuditRolePresetCommitPatch,
} from './useRaceAuditRolePresetController';

describe('useRaceAuditRolePresetController', () => {
  const roots: Root[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function mount(
    rawPresets: readonly RaceAuditRolePreset[] | undefined,
    onCommit: (patch: AuditRolePresetCommitPatch) => void,
    idFactory: () => string = () => 'custom:new-1',
  ) {
    let latest!: ReturnType<typeof useRaceAuditRolePresetController>;
    function Harness({ presets }: { presets?: readonly RaceAuditRolePreset[] }) {
      latest = useRaceAuditRolePresetController({
        rawPresets: presets,
        lang: 'zh',
        onCommit,
        idFactory,
      });
      return null;
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push(root);
    act(() => root.render(<Harness presets={rawPresets} />));
    return {
      get: () => latest,
      rerender: (presets?: readonly RaceAuditRolePreset[]) =>
        act(() => root.render(<Harness presets={presets} />)),
    };
  }

  it('resetCopy clears built-in copy overrides while preserving model binding', () => {
    const onCommit = vi.fn();
    const raw: RaceAuditRolePreset[] = [
      {
        id: 'builtin:general',
        builtin: true,
        name: '我的综合审计',
        focusPrompt: '自定义检查项',
        defaultEngine: 'claude',
        defaultModelId: 'sonnet',
        defaultEffort: 'high',
      },
    ];
    const { get } = mount(raw, onCommit);
    expect(get().selectedPreset?.hasCopyOverride).toBe(true);

    act(() => {
      get().resetCopy('builtin:general');
    });

    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [
        {
          id: 'builtin:general',
          builtin: true,
          defaultEngine: 'claude',
          defaultModelId: 'sonnet',
          defaultEffort: 'high',
        },
      ],
    });
  });

  it('toPersistedAuditRolePreset omits default built-in fields and empty custom fields', () => {
    expect(
      toPersistedAuditRolePreset(
        {
          id: 'builtin:general',
          isNew: false,
          builtin: true,
          name: '综合审计',
          description: '对照最终方案检查功能完整度、正确性与交付质量。',
          focusPrompt: '请以全面均衡的视角逐项核对实现与最终方案：确认核心需求已落地、逻辑正确、无明显回归或遗漏的测试/验证问题。',
          defaultEngine: 'codex',
          defaultModelId: 'gpt-5',
          defaultEffort: '',
        },
        'zh',
      ),
    ).toEqual({
      id: 'builtin:general',
      builtin: true,
      defaultEngine: 'codex',
      defaultModelId: 'gpt-5',
    });

    expect(
      toPersistedAuditRolePreset(
        {
          id: 'custom:empty',
          isNew: false,
          builtin: false,
          name: '   ',
          description: '',
          focusPrompt: '   ',
          defaultModelId: '',
          defaultEffort: '',
        },
        'zh',
      ),
    ).toEqual({ id: 'custom:empty' });
  });

  it('enforces custom preset limit and emits deleteAuditRolePresetIds while cancelling pending autosave', () => {
    const onCommit = vi.fn();
    const fullCustoms: RaceAuditRolePreset[] = Array.from(
      { length: MAX_CUSTOM_AUDIT_ROLE_PRESETS },
      (_, i) => ({ id: `custom:c${i}`, name: `C${i}`, focusPrompt: `P${i}` }),
    );
    const { get } = mount(fullCustoms, onCommit);
    expect(get().canCreate).toBe(false);
    expect(get().startCreate()).toBeNull();

    act(() => {
      get().selectPreset('custom:c0');
      get().patchDraft({ name: '临时修改' });
    });
    act(() => {
      get().deleteCustom('custom:c0');
    });
    act(() => {
      vi.advanceTimersByTime(AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS + 50);
    });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ deleteAuditRolePresetIds: ['custom:c0'] });
  });

  it('creates a blank custom preset immediately and reuses an existing completely blank preset', () => {
    const onCommit = vi.fn();
    const ids = ['custom:new-1', 'custom:new-2'];
    const { get } = mount(undefined, onCommit, () => ids.shift() ?? 'custom:overflow');

    act(() => {
      expect(get().startCreate()).toBe('custom:new-1');
    });
    expect(get().draft).toMatchObject({
      id: 'custom:new-1',
      name: '',
      description: '',
      focusPrompt: '',
    });
    expect(get().activeDraftComplete).toBe(false);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ auditRolePresets: [{ id: 'custom:new-1' }] });

    act(() => {
      get().selectPreset('builtin:general');
    });
    act(() => {
      expect(get().startCreate()).toBe('custom:new-1');
    });
    expect(get().customCount).toBe(1);
    expect(onCommit).toHaveBeenCalledTimes(1);

    act(() => {
      get().patchDraft({ name: '性能审计' });
    });
    act(() => {
      expect(get().startCreate()).toBe('custom:new-2');
    });
    expect(get().customCount).toBe(2);
    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [{ id: 'custom:new-1', name: '性能审计' }],
    });
    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [{ id: 'custom:new-2' }],
    });
  });

  it('debounces text edits, persists incomplete presets, flushes on preset switch, and commits model changes immediately', () => {
    const onCommit = vi.fn();
    const { get } = mount(undefined, onCommit);

    act(() => {
      get().startCreate();
    });
    onCommit.mockClear();

    act(() => {
      get().patchDraft({ name: '半成品标题' });
    });
    expect(onCommit).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(AUDIT_ROLE_AUTOSAVE_DEBOUNCE_MS);
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [{ id: 'custom:new-1', name: '半成品标题' }],
    });
    expect(get().activeDraftComplete).toBe(false);

    onCommit.mockClear();
    act(() => {
      get().patchDraft({ focusPrompt: '补全提示词' });
    });
    expect(get().activeDraftComplete).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();

    act(() => {
      get().selectPreset('builtin:general');
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [{ id: 'custom:new-1', name: '半成品标题', focusPrompt: '补全提示词' }],
    });

    onCommit.mockClear();
    act(() => {
      get().patchDraft({ defaultEngine: 'claude', defaultModelId: 'sonnet' });
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [
        {
          id: 'builtin:general',
          builtin: true,
          defaultEngine: 'claude',
          defaultModelId: 'sonnet',
        },
      ],
    });
  });

  it('does not clobber pending local edits when stale parent props re-render', () => {
    const onCommit = vi.fn();
    const initial: RaceAuditRolePreset[] = [
      { id: 'custom:a', name: '旧标题', focusPrompt: '旧提示词' },
    ];
    const { get, rerender } = mount(initial, onCommit);

    act(() => {
      get().selectPreset('custom:a');
      get().patchDraft({ name: '新标题' });
    });
    rerender([
      { id: 'custom:a', name: '旧标题', focusPrompt: '旧提示词' },
      { id: 'custom:b', name: '外部新增', focusPrompt: '提示词' },
    ]);

    expect(get().draft.name).toBe('新标题');
    expect(get().presets.some((p) => p.id === 'custom:b')).toBe(true);
  });
});
