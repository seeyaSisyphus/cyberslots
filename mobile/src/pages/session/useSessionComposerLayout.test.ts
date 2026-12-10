/**
 * @vitest-environment jsdom
 *
 * useSessionComposerLayout 单测：
 * - 默认移动档案（menu + voice inline + expand auto）不因接线改变；
 * - activeShortcuts 开关只影响 plan/goal/xagent 的 menu→内联提升，菜单双入口保留；
 * - placement inline 直显、expand 三态、能力过滤（plan/permission/tower/xagent/goal/voice）；
 * - ResizeObserver 宽度回写与 ±6px 迟滞；
 * - 旧宿主 composerLayout=undefined 只读、空档案 `{}` 可编辑。
 */

import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);

import type { ComposerLayout } from '@shared/composerLayout';

import { useI18nStore } from '../../i18n';
import type { PublicSettings, SessionRuntimeView } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import {
  MOBILE_DEFAULT_CARD_WIDTH,
  readMobileComposerLayout,
  useSessionComposerLayout,
  type SessionComposerLayoutInput,
  type SessionComposerLayoutView,
} from './useSessionComposerLayout';

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    FakeResizeObserver.instances.push(this);
  }
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
  trigger(): void {
    this.cb([], this as unknown as ResizeObserver);
  }
}

function runtime(over: Partial<SessionRuntimeView> = {}): SessionRuntimeView {
  return {
    models: { current: 'kimi-k2', available: ['kimi-k2'], labels: { 'kimi-k2': 'Kimi K2' } },
    thinking: { current: 'high', available: ['low', 'high'] },
    modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
    usage: { used: 1200, size: 100_000 },
    capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true },
    ...over,
  };
}

function baseSettings(
  composerLayout?: ComposerLayout,
  defaultPermissionMode: PublicSettings['defaultPermissionMode'] = 'default',
): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode,
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces: [],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: true, mode: 'builtin' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 60,
    engineDefaults: {},
    ...(composerLayout !== undefined ? { composerLayout } : {}),
  } as unknown as PublicSettings;
}

const BASE_INPUT: Omit<SessionComposerLayoutInput, 'cardRef'> = {
  engine: 'kimi',
  runtime: runtime(),
  isPlan: false,
  planCapable: true,
  goalCapable: true,
  goalMode: false,
  towerCapable: true,
  towerActive: false,
  raceActive: false,
  xagentCapable: true,
  xagentActive: false,
  sttEnabled: true,
  sttActive: false,
  isOverThreeLines: false,
  showExpandedInput: false,
};

interface Harness {
  result: () => SessionComposerLayoutView;
  setWidth: (width: number) => Promise<void>;
  unmount: () => Promise<void>;
}

const roots: Root[] = [];
const realSettings = useRemoteStore.getState().settings;

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  useRemoteStore.setState({ settings: realSettings });
  FakeResizeObserver.instances = [];
  vi.clearAllMocks();
});

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver;
});

async function mount(
  input: Partial<Omit<SessionComposerLayoutInput, 'cardRef'>> = {},
  opts: {
    layout?: ComposerLayout;
    width?: number;
    defaultPermissionMode?: PublicSettings['defaultPermissionMode'] | null;
  } = {},
): Promise<Harness> {
  useRemoteStore.setState({
    settings:
      opts.defaultPermissionMode === null
        ? null
        : baseSettings(opts.layout, opts.defaultPermissionMode ?? 'default'),
  });
  const props = { ...BASE_INPUT, ...input };
  const widthRef = { current: opts.width ?? MOBILE_DEFAULT_CARD_WIDTH };
  let latest: SessionComposerLayoutView | null = null;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);

  function Probe(): JSX.Element {
    const ref = useRef<HTMLDivElement | null>(null);
    const result = useSessionComposerLayout({ ...props, cardRef: ref });
    latest = result;
    return React.createElement('div', {
      ref: (el: HTMLDivElement | null) => {
        ref.current = el;
        if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => widthRef.current });
      },
    }) as unknown as JSX.Element;
  }

  await act(async () => root.render(React.createElement(Probe)));
  await act(async () => {
    await Promise.resolve();
  });
  return {
    result: () => {
      if (!latest) throw new Error('hook result missing');
      return latest;
    },
    setWidth: async (width) => {
      widthRef.current = width;
      await act(async () => {
        FakeResizeObserver.instances.at(-1)?.trigger();
        await Promise.resolve();
      });
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

describe('readMobileComposerLayout / 旧宿主', () => {
  it('undefined = 旧宿主只读；{} = 新宿主可编辑；非法值回落 undefined', () => {
    expect(readMobileComposerLayout({})).toBeUndefined();
    expect(readMobileComposerLayout(null)).toBeUndefined();
    expect(readMobileComposerLayout({ composerLayout: [] })).toBeUndefined();
    expect(readMobileComposerLayout({ composerLayout: {} })).toEqual({});
    const layout: ComposerLayout = { mobile: { placements: { goal: 'inline' } } };
    expect(readMobileComposerLayout({ composerLayout: layout })).toBe(layout);
  });
});

describe('默认档案与菜单归属', () => {
  it('默认 Option B 下全动作进 menu、voiceCapable 随 sttEnabled 显隐；模型/思考/上下文不被退避', async () => {
    const h = await mount();
    const r = h.result();
    expect(r.cardWidth).toBe(MOBILE_DEFAULT_CARD_WIDTH);
    expect(r.mobileActiveShortcuts).toBe(true);
    expect(r.voiceCapable).toBe(true);
    for (const id of ['photos', 'files', 'plan', 'permission', 'tower', 'race', 'xagent', 'goal', 'swarm'] as const) {
      expect(r.hide[id]).toBe(true);
    }
    expect(r.hide.expand).toBe(true);
    expect(r.hideEffort).toBe(false);
    expect(r.hideContextRing).toBe(false);
    expect(r.menuActions).toEqual([
      'photos',
      'files',
      'expand',
      'permission',
      'plan',
      'goal',
      'tower',
      'race',
      'xagent',
      'sessionLink',
    ]);
    expect(r.menuActive).toBe(false);
    expect(r.expandVisible).toBe(false);
    await h.unmount();

    const voiceOff = await mount({ sttEnabled: false });
    expect(voiceOff.result().voiceCapable).toBe(false);
    await voiceOff.unmount();
  });

  it('Kimi KAP（capabilities.swarm）与 Antigravity 都支持 Swarm 且默认进菜单', async () => {
    const kimiKap = await mount({
      engine: 'kimi',
      runtime: runtime({
        capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true },
        swarm: true,
      }),
    });
    expect(kimiKap.result().swarmCapable).toBe(true);
    expect(kimiKap.result().active.swarm).toBe(true);
    expect(kimiKap.result().menuActions).toContain('swarm');
    await kimiKap.unmount();

    const agy = await mount({
      engine: 'antigravity',
      swarmMode: true,
      runtime: runtime({ capabilities: { goal: false, steer: true, fork: true, compact: true } }),
    });
    expect(agy.result().swarmCapable).toBe(true);
    expect(agy.result().active.swarm).toBe(true);
    expect(agy.result().menuActions).toContain('swarm');
    await agy.unmount();
  });

  it('激活 6 种模式（plan/goal/swarm/tower/race/xagent）均走 activeShortcut 内联并保留菜单；关闭开关后回到 menu', async () => {
    const h = await mount(
      {
        isPlan: true,
        goalMode: true,
        swarmMode: true,
        towerActive: true,
        raceActive: true,
        xagentActive: true,
        runtime: runtime({
          capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true },
          swarm: true,
        }),
      },
      { width: 600 },
    );
    let r = h.result();
    for (const id of ['plan', 'goal', 'swarm', 'tower', 'race', 'xagent'] as const) {
      expect(r.hide[id]).toBe(false);
      expect(r.menuActions).toContain(id);
    }
    expect(r.menuActive).toBe(true);
    await h.unmount();

    const off = await mount(
      {
        isPlan: true,
        goalMode: true,
        swarmMode: true,
        towerActive: true,
        raceActive: true,
        xagentActive: true,
        runtime: runtime({
          capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true },
          swarm: true,
        }),
      },
      { layout: { mobileActiveShortcuts: false }, width: 600 },
    );
    r = off.result();
    for (const id of ['plan', 'goal', 'swarm', 'tower', 'race', 'xagent'] as const) {
      expect(r.hide[id]).toBe(true);
      expect(r.menuActions).toContain(id);
    }
    expect(r.mobileActiveShortcuts).toBe(false);
    await off.unmount();
  });

  it('权限模式偏离全局默认时才置 active 与 menuActive，与默认一致（如默认 yolo）不高亮', async () => {
    const sameYolo = await mount(
      { runtime: runtime({ modes: { current: 'yolo', available: ['default', 'auto', 'yolo'], planMode: false } }) },
      { defaultPermissionMode: 'yolo' },
    );
    expect(sameYolo.result().active.permission).toBe(false);
    expect(sameYolo.result().menuActive).toBe(false);
    await sameYolo.unmount();

    const diffAuto = await mount(
      { runtime: runtime({ modes: { current: 'auto', available: ['default', 'auto', 'yolo'], planMode: false } }) },
      { defaultPermissionMode: 'yolo' },
    );
    expect(diffAuto.result().active.permission).toBe(true);
    expect(diffAuto.result().menuActive).toBe(true);
    await diffAuto.unmount();

    const diffDefault = await mount(
      { runtime: runtime({ modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false } }) },
      { defaultPermissionMode: 'yolo' },
    );
    expect(diffDefault.result().active.permission).toBe(true);
    expect(diffDefault.result().menuActive).toBe(true);
    await diffDefault.unmount();

    // settings 尚未拉取前不提前把 yolo 误判为偏离默认。
    const coldBoot = await mount(
      { runtime: runtime({ modes: { current: 'yolo', available: ['default', 'auto', 'yolo'], planMode: false } }) },
      { defaultPermissionMode: null },
    );
    expect(coldBoot.result().active.permission).toBe(false);
    expect(coldBoot.result().menuActive).toBe(false);
    await coldBoot.unmount();
  });
});

describe('Option B placement 约束与能力过滤', () => {
  it('移动端忽略伪造 inline 偏好（非激活态一律归回 menu）', async () => {
    const layout: ComposerLayout = { mobile: { placements: { goal: 'inline', files: 'inline', photos: 'inline' } } };
    const h = await mount({}, { layout });
    const r = h.result();
    expect(r.hide.goal).toBe(true);
    expect(r.hide.files).toBe(true);
    expect(r.hide.photos).toBe(true);
    expect(r.menuActions).toContain('goal');
    expect(r.menuActions).toContain('files');
    expect(r.menuActions).toContain('photos');
    await h.unmount();
  });

  it('能力不支持的动作不占内联也不进菜单；sttEnabled=false 时 voiceCapable=false', async () => {
    const h = await mount({
      planCapable: false,
      goalCapable: false,
      xagentCapable: false,
      towerCapable: false,
      sttEnabled: false,
      runtime: runtime({ modes: { current: 'default', available: ['default'], planMode: false } }),
    });
    const r = h.result();
    expect(r.voiceCapable).toBe(false);
    for (const id of ['plan', 'goal', 'xagent', 'tower', 'permission'] as const) {
      expect(r.hide[id]).toBe(true);
      expect(r.menuActions).not.toContain(id);
    }
    await h.unmount();
  });

  it('runtime.goal 存在时即使 goalCapable=false 也保留 Goal 菜单入口并点亮激活态', async () => {
    const rtGoal = runtime({
      goal: { objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 },
    });
    const h = await mount({ goalCapable: false, runtime: rtGoal });
    const r = h.result();
    expect(r.active.goal).toBe(true);
    expect(r.hide.goal).toBe(false);
    expect(r.menuActions).toContain('goal');
    await h.unmount();

    const hidden = await mount(
      { goalCapable: false, runtime: rtGoal },
      { layout: { mobileActiveShortcuts: false } },
    );
    expect(hidden.result().active.goal).toBe(true);
    expect(hidden.result().hide.goal).toBe(true);
    expect(hidden.result().menuActions).toContain('goal');
    expect(hidden.result().menuActive).toBe(true);
    await hidden.unmount();
  });
});

describe('expand Option B（auto / menu）', () => {
  it('auto：无长文只进菜单；长文内联且菜单仍保留；展开后不误点亮加号；伪造 inline 退回 auto', async () => {
    const short = await mount();
    expect(short.result().expandVisible).toBe(false);
    expect(short.result().menuActions).toContain('expand');
    await short.unmount();

    const long = await mount({ isOverThreeLines: true });
    expect(long.result().expandVisible).toBe(true);
    expect(long.result().hide.expand).toBe(false);
    expect(long.result().menuActions).toContain('expand');
    await long.unmount();

    const expandedAuto = await mount({ showExpandedInput: true });
    expect(expandedAuto.result().expandVisible).toBe(true);
    expect(expandedAuto.result().hide.expand).toBe(false);
    expect(expandedAuto.result().active.expand).toBe(true);
    expect(expandedAuto.result().menuActive).toBe(false);
    await expandedAuto.unmount();

    const legacyInline = await mount({}, { layout: { mobile: { placements: { expand: 'inline' } } } });
    expect(legacyInline.result().expandVisible).toBe(false);
    expect(legacyInline.result().menuActions).toContain('expand');
    await legacyInline.unmount();
  });

  it('menu：展开后仍只走菜单并点亮加号', async () => {
    const menu = await mount({}, { layout: { mobile: { placements: { expand: 'menu' } } } });
    expect(menu.result().expandVisible).toBe(false);
    expect(menu.result().menuActions).toContain('expand');
    expect(menu.result().menuActive).toBe(false);
    await menu.unmount();

    const expanded = await mount(
      { showExpandedInput: true },
      { layout: { mobile: { placements: { expand: 'menu' } } } },
    );
    expect(expanded.result().expandVisible).toBe(false);
    expect(expanded.result().hide.expand).toBe(true);
    expect(expanded.result().active.expand).toBe(true);
    expect(expanded.result().menuActions).toContain('expand');
    expect(expanded.result().menuActive).toBe(true);
    await expanded.unmount();
  });
});

describe('宽度回写、语音占位与迟滞', () => {
  it('ResizeObserver 回写宽度：窄屏先收思考深度与上下文环', async () => {
    const h = await mount();
    expect(h.result().hideEffort).toBe(false);
    expect(h.result().hideContextRing).toBe(false);
    await h.setWidth(250);
    expect(h.result().cardWidth).toBe(250);
    expect(h.result().hideEffort).toBe(true);
    expect(h.result().hideContextRing).toBe(true);
    await h.unmount();
  });

  it('激活快捷入口与 voiceSlotPx 共享宽度预算；扩宽恢复需要越过 ±6px 迟滞', async () => {
    const h = await mount({ isPlan: true, goalMode: true }, { width: 294 });
    expect(h.result().hide.goal).toBe(false);
    await h.setWidth(285);
    expect(h.result().hide.goal).toBe(true);
    expect(h.result().menuActions).toContain('goal');

    // 未越过 292 + 6 迟滞阈值：保持收纳
    await h.setWidth(295);
    expect(h.result().hide.goal).toBe(true);
    await h.setWidth(300);
    expect(h.result().hide.goal).toBe(false);
    await h.unmount();

    // 关闭语音输入后省出 voiceSlotPx(30px)，285px 下也能放得下 goal
    const voiceOff = await mount({ isPlan: true, goalMode: true, sttEnabled: false }, { width: 285 });
    expect(voiceOff.result().hide.goal).toBe(false);
    await voiceOff.unmount();
  });
});
