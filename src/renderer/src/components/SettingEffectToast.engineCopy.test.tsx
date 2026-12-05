// @vitest-environment jsdom
/**
 * 设置生效提示的**按引擎文案**回归（2026-09-20 门禁借款清理带出）。
 *
 * 事故：`effectBodyKey` 的 switch 缺 `dsh` 分支 → 落到 default，显示的是 **codex** 的
 * 权限文案（「已热同步线程策略…」）—— 用户以为改了别的引擎。门禁的
 * `fallback.settingEffectToast` 面把它记成借款，本次补了 `settingEffectPermDsh`
 * （文案按 `DshAdapter.setMode` 的真语义写：热切权限预设 + auto/yolo 自动放行挂起审批）。
 *
 * 本用例逐引擎钉住「权限项」的文案键，防再次落到别家分支。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { zh } from '../i18n/domains/settings';
import SettingEffectToast from './SettingEffectToast';
import { sysPromptHintKey } from './SettingsView';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({ settings: { language: 'zh' } as never });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

/** 渲染一条「权限项」提示，返回可见文本。 */
function renderPermissionToast(engine: EngineId): string {
  useChatStore.setState({
    settingEffectNotice: { id: Date.now(), engine, item: 'permission' } as never,
  });
  act(() => root.render(<SettingEffectToast />));
  return container.textContent ?? '';
}

const NO_TERMS = ['停止', '中止', '中断', '解除', '等待', '已热同步线程策略'];

describe('SettingEffectToast 按引擎文案', () => {
  it('★ dsh 显示自己的文案，不再显示 codex 的（事故回归）', () => {
    const text = renderPermissionToast('dsh');
    expect(text).toContain(zh.settingEffectPermDsh);
    expect(text).not.toContain(zh.settingEffectPermCodex);
  });

  it('八引擎各显其文案，且互不串台', () => {
    const expected: Array<[EngineId, string]> = [
      ['codex', zh.settingEffectPermCodex],
      ['opencode', zh.settingEffectPermOpencode],
      ['claude', zh.settingEffectPermClaude],
      ['kimi', zh.settingEffectPermKimi],
      ['omp', zh.settingEffectPermOmp],
      ['dsh', zh.settingEffectPermDsh],
      ['pi', zh.settingEffectPermPi],
      ['antigravity', zh.settingEffectPermAntigravity],
    ];
    for (const [engine, copy] of expected) {
      const text = renderPermissionToast(engine);
      expect(text, engine).toContain(copy);
      for (const [other, otherCopy] of expected) {
        if (other === engine) continue;
        expect(text, `${engine} 不应显示 ${other} 的文案`).not.toContain(otherCopy);
      }
    }
  });

  it('★ opencode / dsh 降回 default（live-pending）走通用手动确认文案，不再谎报自动放行（契约 489）', () => {
    for (const engine of ['opencode', 'dsh'] as const) {
      useChatStore.setState({
        settingEffectNotice: {
          id: Date.now(),
          engine,
          item: 'permission',
          effect: { axis: 'permission', timing: 'live-pending' },
        },
      });
      act(() => root.render(<SettingEffectToast />));
      const text = container.textContent ?? '';
      expect(text, engine).toContain(zh.settingEffectPermLivePending);
      expect(text, engine).not.toContain(zh.settingEffectPermOpencode);
      expect(text, engine).not.toContain(zh.settingEffectPermDsh);
    }
  });

  it('新引擎接入必须具名：未知引擎落 default（显示 codex 文案）是**已知且被门禁盯着**的兜底', () => {
    // 这条不是在认可兜底 —— 而是把它的存在显式化：门禁的 fallback.settingEffectToast
    // 面要求新引擎在该 switch 里显式具名，落 default 会被判「静默套用别家语义」。
    const text = renderPermissionToast('brand-new-engine' as EngineId);
    expect(text).toContain(zh.settingEffectPermCodex);
  });

  it('P2-5: permission 六种 timing（live / live-pending / omp-yolo / turn-end / next-turn / none）跨引擎与未知引擎均精确路由', () => {
    const timingCases = [
      ['brand-new-engine', 'live', zh.settingEffectPermLive],
      ['opencode', 'live-pending', zh.settingEffectPermLivePending],
      ['omp', 'omp-yolo', zh.settingEffectPermOmpYolo],
      ['brand-new-engine', 'turn-end', zh.settingEffectPermTurnEnd],
      ['brand-new-engine', 'next-turn', zh.settingEffectPermNextTurn],
      ['brand-new-engine', 'none', zh.settingEffectPermNone],
    ] as const;
    for (const [engine, timing, expectedCopy] of timingCases) {
      useChatStore.setState({
        settingEffectNotice: {
          id: Date.now(),
          engine: engine as EngineId,
          item: 'permission',
          effect: { axis: 'permission', timing },
        },
      });
      act(() => root.render(<SettingEffectToast />));
      expect(container.textContent ?? '', `${engine}:${timing}`).toContain(expectedCopy);
    }
  });
});

/**
 * 「模型项」文案的逐引擎取值 —— 2026-10-07 手机端同款通知收口时补的机器化锚点。
 *
 * 事故形态：该分派此前在渲染层就地硬编码 `engine === 'claude' || 'omp' || 'kimi'`
 * （契约 311 点名的静默退化形态）。现判定下沉 `@shared/modelSwitchEffect`，
 * 本段同时钉住「逐引擎文案」与「渲染层不得再出现引擎名比较」两件事 ——
 * 手机端复用的正是同一份判定，改坏任一端这里先红。
 */
describe('SettingEffectToast 模型项文案（共享生效判定）', () => {
  /** 渲染一条「模型项」提示，返回可见文本。 */
  function renderModelToast(engine: EngineId): string {
    useChatStore.setState({
      settingEffectNotice: { id: Date.now(), engine, item: 'model' } as never,
    });
    act(() => root.render(<SettingEffectToast />));
    return container.textContent ?? '';
  }

  it('★ 热切引擎（claude / omp / kimi / pi / antigravity）显示「已热切」文案', () => {
    // pi 1.4.0 的 set_model 是会话级热切（不重启、下一回合即生效），与 claude/omp/kimi/antigravity 同组。
    for (const engine of ['claude', 'omp', 'kimi', 'pi', 'antigravity'] as const) {
      expect(renderModelToast(engine), engine).toContain(zh.settingEffectModelHot);
      expect(renderModelToast(engine), engine).not.toContain(zh.settingEffectModelNextTurn);
    }
  });

  it('★ 无热切换引擎（codex / opencode / dsh）显示「下次提问生效」', () => {
    for (const engine of ['codex', 'opencode', 'dsh'] as const) {
      expect(renderModelToast(engine), engine).toContain(zh.settingEffectModelNextTurn);
      expect(renderModelToast(engine), engine).not.toContain(zh.settingEffectModelHot);
    }
  });

  it('★ 未知引擎保守落「下次提问生效」（绝不谎报已热切）', () => {
    const text = renderModelToast('brand-new-engine' as EngineId);
    expect(text).toContain(zh.settingEffectModelNextTurn);
  });

  it('★ 契约 311：判定走共享表 @shared/settingSwitchEffect，渲染层不得再出现引擎名比较', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync('src/renderer/src/components/SettingEffectToast.tsx', 'utf8');
    expect(src).toContain('@shared/settingSwitchEffect');
    expect(src).not.toMatch(/engine\s*===\s*'(claude|omp|kimi|pi|codex|opencode|antigravity|dsh)'/);
  });

  it('★ 思考深度（effort）提示：全八引擎（含 codex/antigravity）统一显示 settingEffectEffortNextTurn', () => {
    const engines: EngineId[] = ['codex', 'opencode', 'claude', 'kimi', 'omp', 'dsh', 'pi', 'antigravity'];
    for (const engine of engines) {
      useChatStore.setState({
        settingEffectNotice: {
          id: Date.now(),
          engine,
          item: 'effort',
          effect: { axis: 'effort', timing: 'next-turn' },
        },
      });
      act(() => root.render(<SettingEffectToast />));
      expect(container.textContent ?? '', `${engine} with effect`).toContain(zh.settingEffectEffortNextTurn);

      useChatStore.setState({
        settingEffectNotice: {
          id: Date.now(),
          engine,
          item: 'effort',
        },
      });
      act(() => root.render(<SettingEffectToast />));
      expect(container.textContent ?? '', `${engine} fallback`).toContain(zh.settingEffectEffortNextTurn);
    }
  });
});

/**
 * 权限项文案的**时机口径**必须与真实实现一致（判定见 @shared/permissionSwitchEffect）。
 *
 * 事故形态：omp 文案写「切换会取消当前回合并重启引擎续接」，而实现是回合**收尾后**
 * 才重启（`OmpApprovalMode.turnSettled`）—— 用户会以为回合被打断；codex 文案让人以为
 * 本回合就翻转，而审批策略在 `turn/start` 时随回合固定。
 */
describe('权限项生效时机文案（与真实实现对齐）', () => {
  it('★ omp 不得声称取消当前回合；必须点明「回合结束」与 YOLO 即时放行', () => {
    expect(zh.settingEffectPermOmp).not.toContain('取消当前回合');
    expect(zh.settingEffectPermOmp).toContain('回合结束');
    expect(zh.settingEffectPermOmp).toContain('YOLO');
  });

  it('★ codex 明示「本回合仍按旧策略」（审批策略随 turn/start 固定）', () => {
    expect(zh.settingEffectPermCodex).toContain('本回合仍按旧策略');
  });
});

/**
 * 「系统提示词注入方式」说明的逐引擎取值（同一次借款清理带出）。
 *
 * dsh 曾落到尾支 `engineSystemPromptAppend`（「以追加方式注入引擎 system prompt」）——
 * 而 dsh 是 **contextSeed-only**（在 `systemPromptSeed.CONTEXT_SEED_SYSTEM_PROMPT_ENGINES`
 * 名单内），设置页等于对它撒谎。已改为显式具名 contextSeed 分支。
 */
describe('SettingsView 系统提示词说明的逐引擎取值', () => {
  it('★ dsh 走 contextSeed 文案，不走「真追加」尾支', () => {
    expect(sysPromptHintKey('dsh')).toBe('engineSystemPromptContextSeed');
  });

  it('与主进程真注入面逐引擎对齐（CONTEXT_SEED 名单内 → contextSeed；codex → developer；其余 → 真追加）', () => {
    expect(sysPromptHintKey('codex')).toBe('engineSystemPromptCodex');
    for (const e of ['kimi', 'opencode', 'dsh'] as const) {
      expect(sysPromptHintKey(e), e).toBe('engineSystemPromptContextSeed');
    }
    for (const e of ['claude', 'omp', 'pi'] as const) {
      expect(sysPromptHintKey(e), e).toBe('engineSystemPromptAppend');
    }
  });
});

