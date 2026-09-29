// @vitest-environment jsdom
/**
 * AuditCard 三态行为测试（完成页交互契约）：
 * - done + 通过：退化为单行标识卡（shrink-0），无正文、无 ⤢
 * - done + 未通过：弹性占据剩余高度，结论行 + 正文卡内滚动 + ⤢ 放大
 * - ⤢ 打开 ArtifactZoom 全屏全文（issues 无 body 时以 md 列表兜底），Esc 关闭
 * - dock 现场态：审计中 BrandHero 等待无 ⤢；未通过出放行按钮；通过仅一行
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';

import { AuditCard } from './RaceView';
import { useChatStore } from '../../store/chatStore';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function race(partial: {
  stage?: RaceGroup['stage'];
  audit?: RaceGroup['audit'];
  delivered?: boolean;
  roles?: RaceGroup['roles'];
}): RaceGroup {
  return {
    id: 'r1',
    stage: partial.stage ?? 'done',
    roles: partial.roles ?? {},
    sessions: {},
    audit: partial.audit,
    delivered: partial.delivered ?? false,
  } as unknown as RaceGroup;
}

const failedAudit = { passed: false, issues: ['问题一', '问题二'], body: '# 审计报告\n\n零写盘被违反。' };
const passedAudit = { passed: true, issues: [], body: '一切正常。' };

describe('AuditCard · 完成页三态', () => {
  it('done + 通过：单行标识卡，无正文无放大按钮', async () => {
    const c = await mount(<AuditCard race={race({ audit: passedAudit })} layout="done" />);
    const card = c.firstElementChild as HTMLElement;
    expect(card.className).toContain('shrink-0');
    expect(card.className).not.toContain('flex-1');
    expect(c.textContent).toContain('审计通过');
    expect(c.querySelector('svg.lucide-maximize2')).toBeNull();
    expect(c.textContent).not.toContain('一切正常');
  });

  it('done + 未通过：弹性占位 + 卡内滚动正文 + ⤢ 放大全文，Esc 关闭', async () => {
    const c = await mount(<AuditCard race={race({ audit: failedAudit })} layout="done" />);
    const card = c.firstElementChild as HTMLElement;
    expect(card.className).toContain('min-h-0 flex-1');
    expect(c.textContent).toContain('✗ 未通过 · 2 处问题');
    expect(c.textContent).toContain('零写盘被违反');
    expect(c.querySelector('svg.lucide-maximize2')).not.toBeNull();
    // 放行按钮**出现在完成页**（2026-09-26 语义变更）：修复预算耗尽未交付的
    // 场次此前在终态零可达动作（用户点进来什么也做不了），放行门卫已按终局
    // 性质放开 —— 见 RaceOrchestrator.overrideAudit 与 rpcHandler 的同口径门卫。
    expect(c.textContent).toContain('接受当前实现并交付');

    await act(async () => {
      (c.querySelector('svg.lucide-maximize2')!.closest('button') as HTMLElement).click();
    });
    const overlay = document.querySelector('div.fixed.z-50');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('零写盘被违反');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('div.fixed.z-50')).toBeNull();
  });

  it('done + 未通过但无 body：⤢ 兜底为 issues 的 markdown 列表', async () => {
    const c = await mount(
      <AuditCard race={race({ audit: { passed: false, issues: ['越权写入'], body: undefined } })} layout="done" />,
    );
    await act(async () => {
      (c.querySelector('svg.lucide-maximize2')!.closest('button') as HTMLElement).click();
    });
    const overlay = document.querySelector('div.fixed.z-50');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('越权写入');
  });
  it('dock 现场：审计中显示等待态且无放大按钮；未通过出放行按钮', async () => {
    const waiting = await mount(
      <AuditCard race={race({ stage: 'auditing' })} layout="dock" />,
    );
    expect(waiting.textContent).toContain('对照最终方案复查执行改动');
    expect(waiting.querySelector('svg.lucide-maximize2')).toBeNull();

    const failedLive = await mount(
      <AuditCard race={race({ stage: 'repairing', audit: failedAudit })} layout="dock" />,
    );
    const card = failedLive.firstElementChild as HTMLElement;
    expect(card.className).toContain('max-h-[60vh]');
    expect(failedLive.textContent).toContain('接受当前实现并交付');

    const delivered = await mount(
      <AuditCard race={race({ stage: 'repairing', audit: failedAudit, delivered: true })} layout="dock" />,
    );
    expect(delivered.textContent).not.toContain('接受当前实现并交付');
  });

  it('claude 审计角色被网关转接时，标题位显示真实模型名而不是裸槽位名', async () => {
    // 用户配了 ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4-pro：审计卡副标题必须
    // 显示 deepseek-v4-pro。显示裸 sonnet 会被读成「跑的就是 Sonnet」——与真实
    // 下发的网关模型不符（本用例锁的就是这条）。
    useChatStore.setState({ claudeModelLabels: { sonnet: 'deepseek-v4-pro' } });
    const c = await mount(
      <AuditCard
        race={race({ audit: passedAudit, roles: { auditor: { engine: 'claude', modelId: 'sonnet' } } as RaceGroup['roles'] })}
        layout="done"
      />,
    );
    expect(c.textContent).toContain('deepseek-v4-pro');
    expect(c.textContent).not.toContain('sonnet');
  });

  it('claude 审计角色未配映射时回落内置友好名', async () => {
    useChatStore.setState({ claudeModelLabels: null });
    const c = await mount(
      <AuditCard
        race={race({ audit: passedAudit, roles: { auditor: { engine: 'claude', modelId: 'sonnet' } } as RaceGroup['roles'] })}
        layout="done"
      />,
    );
    expect(c.textContent).toContain('Claude Sonnet');
  });

  it('full 回看态：通过也展示正文与放大按钮', async () => {
    const c = await mount(<AuditCard race={race({ audit: passedAudit })} review layout="full" />);
    expect((c.firstElementChild as HTMLElement).className).toContain('min-h-0 flex-1');
    expect(c.textContent).toContain('一切正常');
    expect(c.querySelector('svg.lucide-maximize2')).not.toBeNull();
  });

});
