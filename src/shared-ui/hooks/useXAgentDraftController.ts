import { useCallback, useMemo } from 'react';

import type { EngineId } from '@shared/types';
import {
  MAX_XAGENT_DISPATCH_TARGETS,
  sanitizeXAgentDispatch,
  withoutXAgentDispatchId,
  type XAgentDispatchSpec,
  type XAgentDispatchTarget,
} from '@shared/xagentDispatch';

export interface XAgentDraftChipViewModel {
  key: string;
  engine: EngineId;
  label: string;
  override?: string;
}

export interface UseXAgentDraftControllerOptions {
  spec?: XAgentDispatchSpec;
  onChange: (next: XAgentDispatchSpec | undefined) => void;
  engineLabel: (engine: EngineId) => string;
  modelLabel?: (target: XAgentDispatchTarget) => string | undefined;
  effortLabel?: (effort: string) => string;
}

export function useXAgentDraftController({
  spec,
  onChange,
  engineLabel,
  modelLabel,
  effortLabel,
}: UseXAgentDraftControllerOptions) {
  const normalized = useMemo(() => sanitizeXAgentDispatch(spec), [spec]);
  const targets = useMemo(() => normalized?.targets ?? [], [normalized]);
  const active = targets.length > 0;

  const update = useCallback((next: XAgentDispatchSpec | undefined) => {
    onChange(next ? withoutXAgentDispatchId(next) : undefined);
  }, [onChange]);

  const clear = useCallback(() => update(undefined), [update]);

  const toggleEngine = useCallback((engine: EngineId) => {
    if (targets.some((target) => target.engine === engine)) {
      const remaining = targets.filter((target) => target.engine !== engine);
      update(remaining.length ? { version: 1, targets: remaining } : undefined);
      return;
    }
    const next = targets.length === 0 ? [{ engine }] : [...targets, { engine }];
    if (next.length <= MAX_XAGENT_DISPATCH_TARGETS) update({ version: 1, targets: next });
  }, [targets, update]);

  const updateTarget = useCallback((engine: EngineId, patch: Partial<XAgentDispatchTarget>) => {
    update({
      version: 1,
      targets: targets.map((target) => target.engine === engine ? { ...target, ...patch } : target),
    });
  }, [targets, update]);

  const removeTarget = useCallback((engine: EngineId) => {
    const remaining = targets.filter((target) => target.engine !== engine);
    update(remaining.length ? { version: 1, targets: remaining } : undefined);
  }, [targets, update]);

  const chips = useMemo<XAgentDraftChipViewModel[]>(() => targets.map((target) => {
    const label = engineLabel(target.engine);
    const override = [
      target.modelId ? modelLabel?.(target) ?? target.modelId : undefined,
      target.effort ? effortLabel?.(target.effort) ?? target.effort : undefined,
      target.agentPreset,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0).join(' · ');
    return {
      key: target.engine,
      engine: target.engine,
      label,
      ...(override ? { override } : {}),
    };
  }), [effortLabel, engineLabel, modelLabel, targets]);

  return {
    spec: normalized,
    active,
    canAdd: targets.length < MAX_XAGENT_DISPATCH_TARGETS,
    chips,
    toggleEngine,
    updateTarget,
    removeTarget,
    clear,
  };
}
