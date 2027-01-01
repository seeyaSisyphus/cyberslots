// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../../i18n';
import type { RemoteRaceRole, RemoteRaceRoleConfig } from '../../rpc/protocol';
import { RaceRoleConfigList } from './RaceRoleConfigList';

const ROLE_VALUES: Partial<Record<RemoteRaceRole, RemoteRaceRoleConfig>> = {
  builder: { engine: 'dsh', modelId: 'deepseek-v4.1-flash', effort: 'max' },
  auditor: { engine: 'dsh', modelId: 'deepseek-v4.1-flash', effort: 'max' },
};

describe('RaceRoleConfigList · 窄屏角色列与 DSH 审计槽位', () => {
  let root: Root;
  let container: HTMLDivElement;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('含内联审计职责时执行者与审计统一首列宽，待补全分行，DSH 标准模式说明可触屏展开', async () => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <RaceRoleConfigList
          roles={['builder', 'auditor']}
          values={ROLE_VALUES}
          engines={[]}
          catalog={{}}
          showAgentPreset
          inlineAuditRole
          noDividers
          auditRolePicker={{
            auditor: {
              label: '综合审计',
              value: 'builtin:general',
              incomplete: true,
              options: [],
              onChange: vi.fn(),
            },
          }}
          onChangeRole={vi.fn()}
        />,
      );
    });

    const builderRow = container.querySelector('[data-race-role="builder"]')!;
    const auditorRow = container.querySelector('[data-race-role="auditor"]')!;
    expect(builderRow.getElementsByClassName('w-[88px]').length).toBeGreaterThan(0);
    expect(builderRow.getElementsByClassName('w-[56px]').length).toBe(0);
    expect(auditorRow.getElementsByClassName('w-[88px]').length).toBeGreaterThan(0);
    const incomplete = container.querySelector('[data-mobile-audit-picker-incomplete]');
    expect(incomplete?.textContent).toBe('待补全');
    expect(incomplete?.parentElement?.className).toContain('flex-col');
    expect(incomplete?.previousElementSibling).toBe(container.querySelector('[data-mobile-audit-picker-main]'));

    const hint = container.querySelector('[data-dsh-preset-hint="auditor"]') as HTMLButtonElement;
    expect(hint).not.toBeNull();
    await act(async () => {
      hint.click();
    });
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain('固定标准模式');
  });

  it('无内联审计职责时角色首列保持窄宽 56px', async () => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <RaceRoleConfigList
          roles={['builder']}
          values={ROLE_VALUES}
          engines={[]}
          catalog={{}}
          showAgentPreset
          noDividers
          onChangeRole={vi.fn()}
        />,
      );
    });

    expect(container.getElementsByClassName('w-[56px]').length).toBeGreaterThan(0);
    expect(container.getElementsByClassName('w-[88px]').length).toBe(0);
  });
});
