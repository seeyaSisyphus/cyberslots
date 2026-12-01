import { memo } from 'react';

import { EngineBuiltinAgentsBlock as SharedEngineBuiltinAgentsBlock } from '@shared-ui/components/EngineBuiltinAgentsBlock';

import { useLocale, useT } from '../i18n';
import type { EngineId, PublicSettingsPatch } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { SettingGroup } from './SettingRow';

export const EngineBuiltinAgentsBlock = memo(function EngineBuiltinAgentsBlock({
  engine,
  commit,
  modelLabels,
}: {
  engine: EngineId;
  commit: (patch: PublicSettingsPatch) => void;
  modelLabels?: Record<string, string>;
}): JSX.Element {
  const t = useT();
  const [locale] = useLocale();
  const settings = useRemoteStore((s) => s.settings);
  const ev = useRemoteStore((s) => s.subagentApplyEvidence?.[engine]);
  const switches = settings?.builtinAgentSwitches ?? [];
  const takeovers = settings?.builtinAgentTakeovers ?? [];
  const storedRoles = settings?.subagentRoles?.[engine] ?? [];

  return (
    <SharedEngineBuiltinAgentsBlock
      engine={engine}
      lang={locale}
      switches={switches}
      takeovers={takeovers}
      storedRoles={storedRoles}
      modelLabels={modelLabels}
      compact
      evidence={ev ? { text: t(ev === 'ack' ? 'subagentEvidenceAck' : 'subagentEvidenceAssumed'), ack: ev === 'ack' } : null}
      onToggleSwitch={(k, on) => commit({ builtinAgentSwitches: on ? [...new Set([...switches, k])] : switches.filter((v) => v !== k) })}
      onToggleTakeover={(k, on) => commit({ builtinAgentTakeovers: on ? [...new Set([...takeovers, k])] : takeovers.filter((v) => v !== k) })}
      renderContainer={(children) => <SettingGroup><div className="px-4 py-3">{children}</div></SettingGroup>}
      labels={{
        title: t('engineBuiltinAgentsTitle'),
        readonlyBadge: t('engineBuiltinAgentsReadonly'),
        inherit: t('engineBuiltinAgentInherit'),
        aliasCap: (alias, actual) => t('engineBuiltinAgentAliasCap', { alias, actual }),
        escapeToggle: (env) => t('engineBuiltinAgentEscapeToggle', { env }),
        takeoverToggle: (agent, role) => t('engineBuiltinAgentTakeoverToggle', { agent, role }),
        takeoverNeedsRole: (role) => t('engineBuiltinAgentTakeoverNeedsRole', { role }),
        takeoverHint: t('engineBuiltinAgentTakeoverHint'),
        hint: (env) => t('engineBuiltinAgentsHint', { env }),
      }}
    />
  );
});
