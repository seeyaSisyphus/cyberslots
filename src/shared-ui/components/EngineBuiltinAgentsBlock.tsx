/**
 * EngineBuiltinAgentsBlock — 引擎编译期内置代理台账块（桌面/手机共享纯表现视图）。
 *
 * 唯一数据来源 `@shared/subagentPresets`（`engineBuiltinAgents` / `builtinAgentSwitchKey`）。
 * 保持纯表现、零 `useT`、零原生 `title=`、零平台全局；双端通过包装器注入文案、
 * 边框壳（`renderContainer`）与描述节点（桌面 `<Tip>` / 手机截断文本 `renderDescription`）。
 */

import { memo, type ReactNode } from 'react';

import { builtinAgentSwitchKey, engineBuiltinAgents, localizedEngineBuiltinAgentDescription } from '@shared/subagentPresets';
import type { EngineId, SubagentRole } from '@shared/types';

export interface EngineBuiltinAgentsLabels {
  readonly title: string;
  readonly readonlyBadge: string;
  readonly inherit: string;
  readonly aliasCap: (alias: string, actual: string) => string;
  readonly escapeToggle: (env: string) => string;
  readonly takeoverToggle: (agent: string, role: string) => string;
  readonly takeoverNeedsRole: (role: string) => string;
  readonly takeoverHint: string;
  readonly hint: (env: string) => string;
}

export interface EngineBuiltinAgentsBlockProps {
  readonly engine: EngineId | (string & {});
  readonly switches: readonly string[];
  readonly takeovers: readonly string[];
  readonly storedRoles: readonly Pick<SubagentRole, 'slug' | 'displayName'>[];
  readonly modelLabels?: Record<string, string>;
  readonly onToggleSwitch: (key: string, on: boolean) => void;
  readonly onToggleTakeover: (key: string, on: boolean) => void;
  readonly labels: EngineBuiltinAgentsLabels;
  readonly lang?: 'zh' | 'en';
  readonly compact?: boolean;
  readonly evidence?: { readonly text: string; readonly ack: boolean } | null;
  readonly renderDescription?: (description: string) => ReactNode;
  readonly renderContainer?: (children: ReactNode) => ReactNode;
}

export const EngineBuiltinAgentsBlock = memo(function EngineBuiltinAgentsBlock({
  engine,
  switches,
  takeovers,
  storedRoles,
  modelLabels = {},
  onToggleSwitch,
  onToggleTakeover,
  labels,
  lang = 'zh',
  compact = false,
  evidence = null,
  renderDescription,
  renderContainer,
}: EngineBuiltinAgentsBlockProps): JSX.Element | null {
  const agents = engineBuiltinAgents(engine);
  if (agents.length === 0) return null;

  const escapeEnvs = agents.map((a) => a.escapeEnv?.name).filter((v): v is string => !!v);
  const hasTakeover = agents.some((a) => !!a.takeover);
  const checkboxCls = compact ? 'mt-0.5 h-4 w-4 shrink-0' : 'mt-0.5';

  const body = (
    <>
      <div className={compact ? 'flex items-center gap-2' : 'mb-1.5 flex items-center gap-2'}>
        <span className={`${compact ? 'text-[12px]' : 'text-[11.5px]'} font-medium text-ink-soft`}>
          {labels.title}
        </span>
        <span className="ml-auto shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
          {labels.readonlyBadge}
        </span>
      </div>

      <div className={compact ? undefined : 'space-y-1'}>
        {agents.map((a) => {
          const switchKey = builtinAgentSwitchKey(engine, a.id);
          const policyText =
            a.modelPolicy.kind === 'inherit'
              ? labels.inherit
              : labels.aliasCap(
                  a.modelPolicy.alias,
                  modelLabels[a.modelPolicy.alias] ?? a.modelPolicy.alias,
                );
          const roleSlug = a.takeover?.appRoleSlug ?? '';
          const roleReady = !!roleSlug && storedRoles.some((r) => r.slug === roleSlug);
          const roleName = storedRoles.find((r) => r.slug === roleSlug)?.displayName ?? roleSlug;
          const takeoverOn = takeovers.includes(switchKey);

          const escapeControl = a.escapeEnv ? (
            <label
              className={
                compact
                  ? 'mt-1 flex items-start gap-2 py-0.5 text-[10.5px] leading-4 text-ink-faint'
                  : 'mt-0.5 flex items-start gap-1.5 pl-5 text-[10.5px] leading-4 text-ink-faint'
              }
            >
              <input
                type="checkbox"
                className={checkboxCls}
                style={compact ? { accentColor: 'var(--accent)' } : undefined}
                checked={switches.includes(switchKey)}
                onChange={(e) => onToggleSwitch(switchKey, e.target.checked)}
              />
              <span className="min-w-0">{labels.escapeToggle(a.escapeEnv.name)}</span>
            </label>
          ) : null;

          const takeoverControl = a.takeover ? (
            compact ? (
              <>
                <label className="mt-1 flex items-start gap-2 py-0.5 text-[10.5px] leading-4 text-ink-faint">
                  <input
                    type="checkbox"
                    className={`${checkboxCls} disabled:opacity-50`}
                    style={{ accentColor: 'var(--accent)' }}
                    disabled={!roleReady && !takeoverOn}
                    checked={takeoverOn}
                    onChange={(e) => onToggleTakeover(switchKey, e.target.checked)}
                  />
                  <span className="min-w-0">{labels.takeoverToggle(a.id, roleName)}</span>
                </label>
                {!roleReady && (
                  <p className="mt-0.5 text-[10.5px] leading-4 text-warn">
                    {labels.takeoverNeedsRole(roleName)}
                  </p>
                )}
              </>
            ) : (
              <div className="mt-0.5 pl-5 text-[10.5px] leading-4 text-ink-faint">
                <label className="flex items-start gap-1.5">
                  <input
                    type="checkbox"
                    className={checkboxCls}
                    disabled={!roleReady && !takeoverOn}
                    checked={takeoverOn}
                    onChange={(e) => onToggleTakeover(switchKey, e.target.checked)}
                  />
                  <span className="min-w-0">{labels.takeoverToggle(a.id, roleName)}</span>
                </label>
                {!roleReady && (
                  <p className="pl-5 text-warn">{labels.takeoverNeedsRole(roleName)}</p>
                )}
              </div>
            )
          ) : null;

          const description = localizedEngineBuiltinAgentDescription(engine, a.id, a.description, lang);
          const descNode = renderDescription ? (
            renderDescription(description)
          ) : (
            <div className="truncate text-[10.5px] leading-4 text-ink-faint">
              {description}
            </div>
          );

          if (compact) {
            return (
              <div key={a.id} className="mt-2 flex items-start gap-2">
                <span className="shrink-0 text-[12px] leading-5">{a.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 font-mono text-[11.5px] leading-5 text-ink-soft">
                      {a.id}
                    </span>
                    <span className="ml-auto shrink-0 whitespace-nowrap text-[10.5px] leading-5 text-ink-soft">
                      {policyText}
                    </span>
                  </div>
                  {descNode}
                  {escapeControl}
                  {takeoverControl}
                </div>
              </div>
            );
          }

          return (
            <div key={a.id}>
              <div className="flex items-baseline gap-2 text-[11px] leading-5">
                <span className="shrink-0">{a.icon}</span>
                <span className="shrink-0 font-mono text-ink-soft">{a.id}</span>
                {descNode}
                <span className="shrink-0 text-ink-soft">{policyText}</span>
              </div>
              {escapeControl}
              {takeoverControl}
            </div>
          );
        })}
      </div>

      {hasTakeover && (
        <p className={`${compact ? 'mt-2' : 'mt-1'} text-[10.5px] leading-4 text-ink-faint`}>
          {labels.takeoverHint}
        </p>
      )}
      {evidence && (
        <p className="mt-2 flex items-center gap-1.5 text-[10px] leading-4 text-ink-faint">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${evidence.ack ? 'bg-accent' : 'bg-warn'}`}
          />
          {evidence.text}
        </p>
      )}
      {escapeEnvs.length > 0 && (
        <p className={`${compact ? 'mt-2' : 'mt-1.5'} text-[10.5px] leading-4 text-ink-faint`}>
          {labels.hint(escapeEnvs.join(' / '))}
        </p>
      )}
    </>
  );

  if (renderContainer) return <>{renderContainer(body)}</>;
  return <div className="mb-3 rounded-lg border border-line/70 bg-bg-input/40 px-3 py-2.5">{body}</div>;
});
