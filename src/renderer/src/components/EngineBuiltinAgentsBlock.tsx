import { memo } from 'react';

import { EngineBuiltinAgentsBlock as SharedEngineBuiltinAgentsBlock } from '@shared-ui/components/EngineBuiltinAgentsBlock';
import type { EngineId } from '@shared/types';

import { useLang, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { Tip } from './Tip';

export const EngineBuiltinAgentsBlock = memo(function EngineBuiltinAgentsBlock({
  engine,
}: {
  engine: EngineId;
}): JSX.Element {
  const t = useT();
  const lang = useLang();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels) ?? {};
  const switches = settings?.builtinAgentSwitches ?? [];
  const takeovers = settings?.builtinAgentTakeovers ?? [];
  const storedRoles = settings?.subagentRoles?.[engine] ?? [];

  return (
    <SharedEngineBuiltinAgentsBlock
      engine={engine}
      lang={lang}
      switches={switches}
      takeovers={takeovers}
      storedRoles={storedRoles}
      modelLabels={claudeLabels}
      onToggleSwitch={(k, on) =>
        void saveSettings({
          builtinAgentSwitches: on ? [...new Set([...switches, k])] : switches.filter((v) => v !== k),
        })
      }
      onToggleTakeover={(k, on) =>
        void saveSettings({
          builtinAgentTakeovers: on ? [...new Set([...takeovers, k])] : takeovers.filter((v) => v !== k),
        })
      }
      renderDescription={(d) => (
        <Tip content={d}>
          <span className="min-w-0 flex-1 truncate text-ink-faint">{d}</span>
        </Tip>
      )}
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
