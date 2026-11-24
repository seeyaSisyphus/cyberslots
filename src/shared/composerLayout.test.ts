import { describe, expect, it } from 'vitest';

import {
  COMPOSER_ACTION_PRIORITY,
  COMPOSER_AUTO_PLACEMENT_ACTIONS,
  COMPOSER_PLATFORM_ACTIONS,
  DESKTOP_COMPOSER_BAR_METRICS,
  MOBILE_ACTIVE_SHORTCUTS_DEFAULT,
  buildComposerDeviceCopyPatch,
  composerPlacementOptions,
  estimateBarTextWidthPx,
  getComposerDefaultPlacement,
  mergeComposerLayout,
  resolveComposerActionAvailability,
  resolveComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerPlacement,
  resolveComposerSettingsActionState,
  sanitizeComposerLayout,
  sanitizeComposerLayoutPatch,
  type ComposerActionId,
  type ComposerLayout,
  type ComposerLayoutPatch,
} from './composerLayout';
import { ENGINE_IDS } from './engines';

const SEVEN = ['plan', 'permission', 'swarm', 'tower', 'race', 'xagent', 'goal'] as const;

function solveDesktop(
  cardWidth: number,
  overrides: Partial<Parameters<typeof resolveComposerBarLayout>[0]> = {},
) {
  return resolveComposerBarLayout({
    platform: 'desktop',
    engine: 'kimi',
    cardWidth,
    modelLabel: 'DeepSeek V4.1 Flash',
    effortLabel: 'Max',
    hasContextRing: true,
    ...overrides,
  });
}

function solveMobile(
  cardWidth: number,
  overrides: Partial<Parameters<typeof resolveComposerBarLayout>[0]> = {},
) {
  return resolveComposerBarLayout({
    platform: 'mobile',
    engine: 'kimi',
    cardWidth,
    modelLabel: 'DeepSeek V4.1 Flash',
    effortLabel: 'Max',
    hasContextRing: true,
    ...overrides,
  });
}

function hiddenSeven(result: ReturnType<typeof resolveComposerBarLayout>): ComposerActionId[] {
  return SEVEN.filter((id) => result.hide[id]);
}

describe('默认位置与 platform 动作面', () => {
  it('桌面七项 inline、files menu、expand auto；移动除 swarm 外均 menu，voice inline', () => {
    expect(COMPOSER_PLATFORM_ACTIONS.desktop).toEqual([
      'plan',
      'permission',
      'swarm',
      'tower',
      'race',
      'xagent',
      'goal',
      'files',
      'expand',
    ]);
    expect(COMPOSER_PLATFORM_ACTIONS.mobile).toEqual([
      'plan',
      'permission',
      'tower',
      'race',
      'xagent',
      'goal',
      'files',
      'photos',
      'voice',
      'expand',
    ]);

    for (const action of SEVEN) {
      expect(getComposerDefaultPlacement('desktop', action)).toBe('inline');
    }
    expect(getComposerDefaultPlacement('desktop', 'files')).toBe('menu');
    expect(getComposerDefaultPlacement('desktop', 'expand')).toBe('auto');
    expect(getComposerDefaultPlacement('desktop', 'photos')).toBeNull();
    expect(getComposerDefaultPlacement('desktop', 'voice')).toBeNull();

    for (const action of ['plan', 'permission', 'tower', 'race', 'xagent', 'goal'] as const) {
      expect(getComposerDefaultPlacement('mobile', action)).toBe('menu');
    }
    expect(getComposerDefaultPlacement('mobile', 'swarm')).toBeNull();
    expect(getComposerDefaultPlacement('mobile', 'files')).toBe('menu');
    expect(getComposerDefaultPlacement('mobile', 'photos')).toBe('menu');
    expect(getComposerDefaultPlacement('mobile', 'voice')).toBe('inline');
    expect(getComposerDefaultPlacement('mobile', 'expand')).toBe('auto');

    expect(MOBILE_ACTIVE_SHORTCUTS_DEFAULT).toBe(true);
    expect(COMPOSER_AUTO_PLACEMENT_ACTIONS).toEqual(['expand']);
    expect(COMPOSER_ACTION_PRIORITY.slice(0, 7)).toEqual(SEVEN);
  });

  it('availability 只表达平台与当前会话支持，不修改 placement', () => {
    const desktop = resolveComposerActionAvailability({
      platform: 'desktop',
      supported: { plan: false, swarm: true },
    });
    expect(desktop.plan).toBe(false);
    expect(desktop.swarm).toBe(true);
    expect(desktop.photos).toBe(false);
    expect(desktop.voice).toBe(false);

    const mobile = resolveComposerActionAvailability({ platform: 'mobile' });
    expect(mobile.swarm).toBe(false);
    expect(mobile.photos).toBe(true);
    expect(mobile.voice).toBe(true);
    expect(mobile.files).toBe(true);
  });
});

describe('sanitize：非法配置安全剔除', () => {
  it('保留合法项，剔除非 expand 的 auto、未知平台/引擎/动作与非法形状', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: {
        kimi: {
          plan: 'menu',
          files: 'auto',
          unknown: 'inline',
          goal: { placement: 'menu' },
          race: null,
          swarm: 'inline',
          photos: 'inline',
        },
        'omp-rpc': { tower: 'menu' },
        codex: null,
        omp: ['plan'],
        bogus: { plan: 'menu' },
      },
      mobile: {
        kimi: { swarm: 'menu', photos: 'inline', voice: 'menu', plan: 'auto' },
      },
      tablet: { kimi: { plan: 'menu' } },
    });

    expect(cleaned).toEqual({
      desktop: {
        kimi: { plan: 'menu', race: null, swarm: 'inline' },
        omp: { tower: 'menu' },
      },
      mobile: {
        kimi: { photos: 'inline', voice: 'menu' },
      },
    });
    expect(cleaned.desktop?.kimi?.files).toBeUndefined();
    expect(cleaned.mobile?.kimi?.plan).toBeUndefined();
  });

  it('非对象输入返回空档案', () => {
    expect(sanitizeComposerLayout(null)).toEqual({});
    expect(sanitizeComposerLayout('desktop')).toEqual({});
    expect(sanitizeComposerLayout([{ desktop: {} }])).toEqual({});
    expect(sanitizeComposerLayout(undefined)).toEqual({});
  });

  it('patch 清洗保留引擎与开关清除语义，位置选项只有 expand 含 auto', () => {
    expect(sanitizeComposerLayoutPatch({
      mobile: { kimi: null, codex: { goal: null } },
      mobileActiveShortcuts: null,
    })).toEqual({
      mobile: { kimi: null, codex: { goal: null } },
      mobileActiveShortcuts: null,
    });
    expect(composerPlacementOptions('expand')).toEqual(['auto', 'inline', 'menu']);
    expect(composerPlacementOptions('goal')).toEqual(['inline', 'menu']);
  });

  it('auto 只对 expand 合法；非法 auto 不覆盖默认，合法 expand auto 保留', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: { kimi: { goal: 'auto', expand: 'auto' } },
      mobile: { kimi: { goal: 'auto', expand: 'auto' } },
    });
    expect(cleaned).toEqual({
      desktop: { kimi: { expand: 'auto' } },
      mobile: { kimi: { expand: 'auto' } },
    });
    expect(resolveComposerPlacement(cleaned, 'desktop', 'kimi', 'goal')).toBe('inline');
    expect(resolveComposerPlacement(cleaned, 'desktop', 'kimi', 'expand')).toBe('auto');

    const rawAuto: ComposerLayout = {
      desktop: { kimi: { goal: 'auto' } },
    } as unknown as ComposerLayout;
    expect(resolveComposerPlacement(rawAuto, 'desktop', 'kimi', 'goal')).toBe('inline');
    expect(solveDesktop(2000, { layout: rawAuto }).hide.goal).toBe(false);
  });

  it('合法但当前会话不可用的偏好不会被清洗逻辑删除', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: { kimi: { plan: 'menu', swarm: 'menu' } },
    });
    expect(cleaned.desktop?.kimi).toEqual({ plan: 'menu', swarm: 'menu' });

    const availability = resolveComposerActionAvailability({
      platform: 'desktop',
      supported: { plan: false, swarm: false },
    });
    expect(availability.plan).toBe(false);
    expect(availability.swarm).toBe(false);
    expect(resolveComposerPlacement(cleaned, 'desktop', 'kimi', 'plan')).toBe('menu');

    const solved = solveDesktop(1000, { layout: cleaned, supported: { plan: false, swarm: false } });
    expect(solved.hide.plan).toBe(true);
    expect(solved.hide.swarm).toBe(true);
    expect(resolveComposerMenuActions({
      platform: 'desktop',
      engine: 'kimi',
      layout: cleaned,
      supported: { plan: false, swarm: false },
    })).not.toContain('plan');
  });
});

describe('merge：按设备/引擎/动作增量', () => {
  const base: ComposerLayout = {
    desktop: {
      kimi: { plan: 'menu', goal: 'inline' },
      codex: { race: 'menu' },
    },
    mobile: {
      kimi: { goal: 'inline' },
    },
  };

  it('只改补丁命中的引擎/动作，其他设备与引擎原样保留', () => {
    const merged = mergeComposerLayout(base, {
      desktop: { kimi: { goal: 'menu', plan: null } },
    });

    expect(merged.desktop?.kimi).toEqual({ goal: 'menu' });
    expect(merged.desktop?.codex).toEqual({ race: 'menu' });
    expect(merged.mobile).toEqual({ kimi: { goal: 'inline' } });
    expect(base.desktop?.kimi).toEqual({ plan: 'menu', goal: 'inline' });
  });

  it('动作值 null 只清指定动作；引擎值 null 清整引擎覆盖', () => {
    const clearedAction = mergeComposerLayout(base, {
      desktop: { kimi: { goal: null } },
    });
    expect(clearedAction.desktop?.kimi).toEqual({ plan: 'menu' });

    const clearedEngine = mergeComposerLayout(base, {
      desktop: { codex: null },
    });
    expect(clearedEngine.desktop?.codex).toBeUndefined();
    expect(clearedEngine.desktop?.kimi).toEqual({ plan: 'menu', goal: 'inline' });
    expect(clearedEngine.mobile).toEqual({ kimi: { goal: 'inline' } });
  });

  it('非法 auto/未知动作/平台不支持动作静默忽略，且不动既有值', () => {
    const invalidPatch = {
      desktop: {
        kimi: { plan: 'auto', files: 'auto', unknown: 'menu', goal: 'menu' },
        codex: { race: 'bogus' },
      },
      mobile: {
        kimi: { swarm: 'menu', plan: 'auto' },
      },
    } as unknown as ComposerLayoutPatch;
    const merged = mergeComposerLayout(base, invalidPatch);

    expect(merged.desktop?.kimi).toEqual({ plan: 'menu', goal: 'menu' });
    expect(merged.desktop?.codex).toEqual({ race: 'menu' });
    expect(merged.mobile).toEqual({ kimi: { goal: 'inline' } });
  });

  it('合并结果不与 base/patch 共享引用', () => {
    const patch = { desktop: { kimi: { goal: 'menu' as const } } };
    const merged = mergeComposerLayout(base, patch);

    expect(merged).not.toBe(base);
    expect(merged.desktop).not.toBe(base.desktop);
    expect(merged.desktop?.kimi).not.toBe(base.desktop?.kimi);

    merged.desktop!.codex!.race = 'inline';
    expect(base.desktop?.codex?.race).toBe('menu');
    expect(patch.desktop.kimi.goal).toBe('menu');
  });
});

describe('buildComposerDeviceCopyPatch：复制设备档案', () => {
  const source: ComposerLayout = {
    desktop: {
      kimi: { files: 'inline', goal: 'menu', expand: 'inline' },
    },
    mobile: {
      codex: { goal: 'inline', voice: 'menu' },
    },
  };

  it('共有动作复制到目标端，目标平台独有动作与偏好保留', () => {
    const patch = buildComposerDeviceCopyPatch(source, 'desktop', 'mobile');
    expect(Object.keys(patch.mobile ?? {}).sort()).toEqual([...ENGINE_IDS].sort());

    expect(patch.mobile?.kimi?.files).toBe('inline');
    expect(patch.mobile?.kimi?.goal).toBeNull();
    expect(patch.mobile?.kimi?.expand).toBe('inline');
    expect(patch.mobile?.kimi?.voice).toBeUndefined();
    expect(patch.mobile?.kimi?.photos).toBeUndefined();
    expect(patch.mobile?.codex?.files).toBeNull();

    const copied = mergeComposerLayout(source, patch);
    expect(resolveComposerPlacement(copied, 'mobile', 'kimi', 'files')).toBe('inline');
    expect(resolveComposerPlacement(copied, 'mobile', 'kimi', 'goal')).toBe('menu');
    expect(resolveComposerPlacement(copied, 'mobile', 'kimi', 'expand')).toBe('inline');
    expect(resolveComposerPlacement(copied, 'mobile', 'kimi', 'voice')).toBe('inline');
    expect(resolveComposerPlacement(copied, 'mobile', 'kimi', 'photos')).toBe('menu');

    expect(resolveComposerPlacement(copied, 'mobile', 'codex', 'plan')).toBe('inline');
    expect(resolveComposerPlacement(copied, 'mobile', 'codex', 'voice')).toBe('menu');
  });

  it('补丁对象不与源 layout 共享引用', () => {
    const patch = buildComposerDeviceCopyPatch(source, 'desktop', 'mobile');
    expect(patch.mobile?.kimi).not.toBe(source.desktop?.kimi);
    patch.mobile!.kimi!.files = 'menu';
    expect(source.desktop?.kimi?.files).toBe('inline');
  });
});

describe('桌面宽度退避：保留既有口径', () => {
  it('宽卡片全保留', () => {
    const res = solveDesktop(720);
    expect(hiddenSeven(res)).toEqual([]);
    expect(res.hideEffort).toBe(false);
    expect(res.hideContextRing).toBe(false);
  });

  it('按优先级从 goal 向 plan 渐进收起', () => {
    let prevCount = 0;
    for (let width = 660; width >= 340; width -= 10) {
      const hidden = hiddenSeven(solveDesktop(width));
      expect(hidden.length).toBeGreaterThanOrEqual(prevCount);
      prevCount = hidden.length;
      expect(hidden).toEqual(SEVEN.slice(SEVEN.length - hidden.length));
    }
    expect(prevCount).toBe(7);
  });

  it('只给 present 支持项分配槽位；不支持项不占位也不进菜单', () => {
    const fullAt510 = solveDesktop(510);
    const sparseAt510 = solveDesktop(510, {
      supported: { plan: false, swarm: false, tower: false, xagent: false },
    });

    expect(fullAt510.hide.goal).toBe(true);
    expect(sparseAt510.hide.goal).toBe(false);
    expect(sparseAt510.hide.plan).toBe(true);
    expect(sparseAt510.hide.swarm).toBe(true);
    expect(sparseAt510.hide.tower).toBe(true);

    const menu = resolveComposerMenuActions({
      platform: 'desktop',
      engine: 'kimi',
      supported: { plan: false, swarm: false, tower: false, xagent: false },
      hide: sparseAt510.hide,
    });
    expect(menu).not.toContain('plan');
    expect(menu).not.toContain('swarm');
    expect(menu).not.toContain('tower');
  });

  it('active pin 让已开启项优先留在底栏', () => {
    const defaultRes = solveDesktop(465);
    expect(defaultRes.hide.goal).toBe(true);
    expect(defaultRes.hide.race).toBe(true);
    expect(defaultRes.hide.plan).toBe(false);

    const activeRes = solveDesktop(465, { active: { goal: true, race: true } });
    expect(activeRes.hide.goal).toBe(false);
    expect(activeRes.hide.race).toBe(false);
    expect(activeRes.hide.plan).toBe(true);
    expect(activeRes.hide.permission).toBe(true);
  });

  it('长模型名先挤左栏开关；中等窄宽先收思考深度，极窄再收上下文环', () => {
    const shortModel = solveDesktop(600, { modelLabel: 'o3', effortLabel: 'High' });
    const longModel = solveDesktop(600);
    expect(shortModel.hide.goal).toBe(false);
    expect(longModel.hide.goal).toBe(true);

    const midNarrow = solveDesktop(350);
    expect(midNarrow.hideEffort).toBe(true);
    expect(midNarrow.hideContextRing).toBe(false);

    const extremeNarrow = solveDesktop(295);
    expect(extremeNarrow.hideEffort).toBe(true);
    expect(extremeNarrow.hideContextRing).toBe(true);
  });

  it('±6px 迟滞：收起后回拉未过阈值不闪烁，过了才恢复', () => {
    const solve = (cardWidth: number, prev?: ReturnType<typeof solveDesktop>) =>
      solveDesktop(cardWidth, { modelLabel: 'GPT-5', effortLabel: 'High', hasContextRing: false, prev });

    let threshold = 500;
    for (let width = 400; width <= 700; width++) {
      if (!solve(width).hide.goal) {
        threshold = width;
        break;
      }
    }

    const collapsed = solve(threshold - 1);
    expect(collapsed.hide.goal).toBe(true);

    const withinHysteresis = solve(threshold + 4, collapsed);
    expect(withinHysteresis.hide.goal).toBe(true);

    const pastHysteresis = solve(threshold + 6, withinHysteresis);
    expect(pastHysteresis.hide.goal).toBe(false);
  });

  it('桌面默认 metrics 与旧实现逐位一致（宽/模型/active/长文展开网格对照）', () => {
    const widths = [700, 640, 600, 560, 520, 510, 480, 465, 430, 380, 350, 320, 295];
    const models = ['o3', 'DeepSeek V4.1 Flash'];
    const efforts = ['High', 'Max'];
    const activeStates = [{}, { goal: true, race: true }];
    const corners = [false, true];

    for (const cardWidth of widths) {
      for (const modelLabel of models) {
        for (const effortLabel of efforts) {
          for (const active of activeStates) {
            for (const showCornerToggle of corners) {
              const legacy = legacyDesktopSolve({
                cardWidth,
                modelLabel,
                effortLabel,
                hasContextRing: true,
                active,
                showCornerToggle,
              });
              const next = solveDesktop(cardWidth, { modelLabel, effortLabel, active, showCornerToggle });
              for (const id of SEVEN) {
                expect(next.hide[id], `${cardWidth}/${modelLabel}/${effortLabel}/${id}`).toBe(legacy[id]);
              }
              expect(next.hideEffort).toBe(legacy.hideEffort);
              expect(next.hideContextRing).toBe(legacy.hideContextRing);
            }
          }
        }
      }
    }
  });

  it('设备 metrics 可注入并真实改变结果', () => {
    const normal = solveDesktop(800);
    const heavy = solveDesktop(800, { metrics: { baseFixedPx: 500 } });
    expect(normal.hide.goal).toBe(false);
    expect(heavy.hide.goal).toBe(true);
    expect(DESKTOP_COMPOSER_BAR_METRICS.baseFixedPx).toBe(140);
  });
});

describe('placement menu 永不因宽度或 active 自动内联', () => {
  it('桌面 goal 设为 menu 后，即使超宽且 active 也只在菜单', () => {
    const layout: ComposerLayout = { desktop: { kimi: { goal: 'menu' } } };
    const res = solveDesktop(2000, { layout, active: { goal: true } });
    expect(res.hide.goal).toBe(true);

    const menu = resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', layout, hide: res.hide });
    expect(menu).toContain('goal');
  });

  it('移动默认七项 menu：关闭激活快捷入口后超宽也不内联，全部从菜单可达', () => {
    const res = solveMobile(2000, {
      mobileActiveShortcuts: false,
      active: { plan: true, goal: true, xagent: true, race: true },
    });
    for (const id of ['plan', 'permission', 'tower', 'race', 'xagent', 'goal'] as const) {
      expect(res.hide[id]).toBe(true);
    }
    const menu = resolveComposerMenuActions({ platform: 'mobile', engine: 'kimi', hide: res.hide });
    expect(menu).toEqual(['plan', 'permission', 'tower', 'race', 'xagent', 'goal', 'files', 'photos', 'expand']);
  });

  it('激活快捷入口默认开启：仅 plan/goal/xagent 可从 menu 临时内联，菜单双入口保留', () => {
    const active = { plan: true, goal: true, xagent: true, permission: true, race: true };
    const wide = solveMobile(2000, { active });
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      expect(wide.hide[id]).toBe(false);
    }
    // permission / race 不在激活快捷入口名单内，仍是 menu-only。
    expect(wide.hide.permission).toBe(true);
    expect(wide.hide.race).toBe(true);

    const menu = resolveComposerMenuActions({ platform: 'mobile', engine: 'kimi', hide: wide.hide });
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      expect(menu).toContain(id);
    }

    // 窄卡片放不下时回落到菜单，hide 恢复 true。
    const narrow = solveMobile(120, { active });
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      expect(narrow.hide[id]).toBe(true);
    }
  });

  it('激活快捷入口可显式关闭；inline 偏好不受该开关影响', () => {
    const active = { plan: true, goal: true, xagent: true };
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      const disabled = solveMobile(2000, { active, mobileActiveShortcuts: false });
      expect(disabled.hide[id]).toBe(true);
      const enabled = solveMobile(2000, { active, mobileActiveShortcuts: true });
      expect(enabled.hide[id]).toBe(false);
    }

    const layout: ComposerLayout = { mobile: { kimi: { goal: 'inline' } }, mobileActiveShortcuts: false };
    expect(solveMobile(2000, { layout }).hide.goal).toBe(false);
  });

  it('未激活的 menu 项不会被提升为内联', () => {
    const res = solveMobile(2000, { active: { plan: false, goal: false, xagent: false } });
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      expect(res.hide[id]).toBe(true);
    }
    const menu = resolveComposerMenuActions({ platform: 'mobile', engine: 'kimi', hide: res.hide });
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      expect(menu).toContain(id);
    }
  });

  it('inline 项被宽度收纳后菜单可达；宽时不在菜单重复出现', () => {
    const wide = solveDesktop(2000);
    const narrow = solveDesktop(300);
    expect(wide.hide.goal).toBe(false);
    expect(narrow.hide.goal).toBe(true);

    const wideMenu = resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', hide: wide.hide });
    const narrowMenu = resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', hide: narrow.hide });
    expect(wideMenu).not.toContain('goal');
    expect(narrowMenu).toContain('goal');
  });
});

describe('expand 三态与菜单可达', () => {
  it('auto 由 showCornerToggle 驱动临时内联，且始终保留菜单入口', () => {
    const withoutContent = solveDesktop(1000, { layout: { desktop: { kimi: { expand: 'auto' } } } });
    expect(withoutContent.hide.expand).toBe(true);
    expect(
      resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', hide: withoutContent.hide }),
    ).toContain('expand');

    const withContent = solveDesktop(1000, {
      layout: { desktop: { kimi: { expand: 'auto' } } },
      showCornerToggle: true,
    });
    expect(withContent.hide.expand).toBe(false);
    expect(
      resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', hide: withContent.hide }),
    ).toContain('expand');
  });

  it('inline 由偏好驱动且菜单不重复；menu 永不自动内联', () => {
    const inlineLayout: ComposerLayout = { desktop: { kimi: { expand: 'inline' } } };
    const inlineRes = solveDesktop(1000, { layout: inlineLayout });
    expect(inlineRes.hide.expand).toBe(false);
    expect(
      resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', layout: inlineLayout, hide: inlineRes.hide }),
    ).not.toContain('expand');

    const inlineNarrow = solveDesktop(200, { layout: inlineLayout });
    expect(inlineNarrow.hide.expand).toBe(true);
    expect(
      resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', layout: inlineLayout, hide: inlineNarrow.hide }),
    ).toContain('expand');

    const menuLayout: ComposerLayout = { desktop: { kimi: { expand: 'menu' } } };
    const menuRes = solveDesktop(1000, { layout: menuLayout, showCornerToggle: true });
    expect(menuRes.hide.expand).toBe(true);
    expect(
      resolveComposerMenuActions({ platform: 'desktop', engine: 'kimi', layout: menuLayout, hide: menuRes.hide }),
    ).toContain('expand');
  });

  it('expand 不支持时不内联也不进菜单', () => {
    const res = solveDesktop(1000, {
      layout: { desktop: { kimi: { expand: 'inline' } } },
      supported: { expand: false },
      showCornerToggle: true,
    });
    expect(res.hide.expand).toBe(true);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        engine: 'kimi',
        layout: { desktop: { kimi: { expand: 'inline' } } },
        supported: { expand: false },
        hide: res.hide,
      }),
    ).not.toContain('expand');
  });

  it('sanitize/merge 会剔除桌面七个动作上的非法 auto', () => {
    const merged = mergeComposerLayout({ desktop: { kimi: { goal: 'inline' } } }, {
      desktop: { kimi: { goal: 'auto' } },
    });
    expect(merged.desktop?.kimi?.goal).toBe('inline');

    const cleaned = sanitizeComposerLayout({ desktop: { kimi: { race: 'auto' } } });
    expect(cleaned).toEqual({});
  });
});

describe('移动 voice / photos', () => {
  it('默认 voice inline、photos menu；photos 不会因 active 或宽度提升为内联', () => {
    const res = solveMobile(2000, { active: { photos: true } });
    expect(res.hide.voice).toBe(false);
    expect(res.hide.photos).toBe(true);

    const menu = resolveComposerMenuActions({
      platform: 'mobile',
      engine: 'kimi',
      hide: res.hide,
      supported: { photos: true },
    });
    expect(menu).toContain('photos');
    expect(menu).not.toContain('voice');
  });

  it('voice 可改为 menu；photos 可改为 inline 并参与宽度收纳', () => {
    const layout: ComposerLayout = { mobile: { kimi: { voice: 'menu', photos: 'inline' } } };
    const wide = solveMobile(1200, { layout });
    expect(wide.hide.voice).toBe(true);
    expect(wide.hide.photos).toBe(false);

    const wideMenu = resolveComposerMenuActions({ platform: 'mobile', engine: 'kimi', layout, hide: wide.hide });
    expect(wideMenu).toContain('voice');
    expect(wideMenu).not.toContain('photos');

    const narrow = solveMobile(200, { layout });
    expect(narrow.hide.photos).toBe(true);
    const narrowMenu = resolveComposerMenuActions({ platform: 'mobile', engine: 'kimi', layout, hide: narrow.hide });
    expect(narrowMenu).toContain('photos');
  });

  it('移动端 swarm 非法：清洗剔除、查询返回 null、菜单不占位', () => {
    expect(sanitizeComposerLayout({ mobile: { kimi: { swarm: 'menu' } } })).toEqual({});
    expect(resolveComposerPlacement(undefined, 'mobile', 'kimi', 'swarm')).toBeNull();

    const availability = resolveComposerActionAvailability({ platform: 'mobile' });
    expect(availability.swarm).toBe(false);
    expect(
      resolveComposerMenuActions({ platform: 'mobile', engine: 'kimi', supported: { swarm: true } }),
    ).not.toContain('swarm');
  });
});

const LEGACY_BASE_FIXED_PX = 140;
const LEGACY_ITEM_SLOT_PX = 39;
const LEGACY_CORNER_EXPAND_SLOT_PX = 38;
const LEGACY_CONTEXT_RING_SLOT_PX = 34;
const LEGACY_PRIORITY = ['plan', 'permission', 'swarm', 'tower', 'race', 'xagent', 'goal'] as const;
type LegacyId = (typeof LEGACY_PRIORITY)[number];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function legacyTextWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x2e7f) width += 13;
    else if (' |·.,:;!iIl1'.includes(text[i]!)) width += 4.5;
    else width += 7.4;
  }
  return Math.ceil(width);
}

/** 迁移前桌面算法的独立副本，作为「默认结果不能变」的对照。 */
function legacyDesktopSolve(input: {
  cardWidth: number;
  modelLabel: string;
  effortLabel: string;
  hasContextRing: boolean;
  active: Partial<Record<LegacyId, boolean>>;
  showCornerToggle: boolean;
}): Record<LegacyId, boolean> & { hideEffort: boolean; hideContextRing: boolean } {
  const modelTextPx = input.modelLabel ? legacyTextWidth(input.modelLabel) : 96;
  const naturalModelOnlyPx = clamp(24 + modelTextPx, 92, 240);
  const effortSuffixPx = input.effortLabel ? 17 + legacyTextWidth(input.effortLabel) : 0;
  const naturalFullPillPx = input.effortLabel
    ? clamp(naturalModelOnlyPx + effortSuffixPx, 120, 280)
    : naturalModelOnlyPx;

  const cornerPx = input.showCornerToggle ? LEGACY_CORNER_EXPAND_SLOT_PX : 0;
  const ringPx = input.hasContextRing ? LEGACY_CONTEXT_RING_SLOT_PX : 0;
  const sortedIds = [...LEGACY_PRIORITY].sort((a, b) => {
    const aOn = input.active[a] ? 1 : 0;
    const bOn = input.active[b] ? 1 : 0;
    if (aOn !== bOn) return bOn - aOn;
    return LEGACY_PRIORITY.indexOf(a) - LEGACY_PRIORITY.indexOf(b);
  });

  const hidden: Record<LegacyId, boolean> = {
    plan: false,
    permission: false,
    swarm: false,
    tower: false,
    race: false,
    xagent: false,
    goal: false,
  };

  let keptCount = 0;
  for (const id of sortedIds) {
    const reservedPillPx = input.active[id]
      ? Math.min(naturalModelOnlyPx, 148)
      : Math.min(naturalFullPillPx, 210);
    const requiredWidth =
      LEGACY_BASE_FIXED_PX + cornerPx + (keptCount + 1) * LEGACY_ITEM_SLOT_PX + ringPx + reservedPillPx;

    if (input.cardWidth >= requiredWidth) {
      hidden[id] = false;
      keptCount++;
    } else {
      hidden[id] = true;
    }
  }

  const rightAvailPx = input.cardWidth - LEGACY_BASE_FIXED_PX - cornerPx - keptCount * LEGACY_ITEM_SLOT_PX;
  const hideContextRing =
    input.hasContextRing &&
    (rightAvailPx < 96 + LEGACY_CONTEXT_RING_SLOT_PX || input.cardWidth < 320);
  const effectiveRingPx = input.hasContextRing && !hideContextRing ? LEGACY_CONTEXT_RING_SLOT_PX : 0;
  const pillAvailPx = rightAvailPx - effectiveRingPx;
  const hideEffort =
    !!input.effortLabel &&
    (pillAvailPx < Math.min(naturalFullPillPx, 220) || input.cardWidth < 285);

  return { ...hidden, hideEffort, hideContextRing };
}

describe('移动端激活快捷入口偏好', () => {
  it('默认开启，可独立更新与复位，不影响设备档案', () => {
    expect(resolveComposerMobileActiveShortcuts(undefined)).toBe(MOBILE_ACTIVE_SHORTCUTS_DEFAULT);
    const disabled = mergeComposerLayout(
      { mobile: { kimi: { goal: 'inline' } } },
      { mobileActiveShortcuts: false },
    );
    expect(resolveComposerMobileActiveShortcuts(disabled)).toBe(false);
    expect(disabled.mobile?.kimi?.goal).toBe('inline');
    const copied = buildComposerDeviceCopyPatch(disabled, 'desktop', 'mobile');
    expect(copied.mobileActiveShortcuts).toBeUndefined();
    const restored = mergeComposerLayout(disabled, { mobileActiveShortcuts: null });
    expect(resolveComposerMobileActiveShortcuts(restored)).toBe(true);
    expect(restored.mobile?.kimi?.goal).toBe('inline');
  });
});

describe('estimateBarTextWidthPx', () => {
  it('CJK 全角 > 常规拉丁 > 窄标点，空串为 0', () => {
    expect(estimateBarTextWidthPx('深度思考')).toBeGreaterThan(estimateBarTextWidthPx('Deep'));
    expect(estimateBarTextWidthPx('Deep')).toBeGreaterThan(estimateBarTextWidthPx(' | '));
    expect(estimateBarTextWidthPx('')).toBe(0);
  });
});

describe('设置页动作可用性（共享过滤 helper）', () => {
  it('平台动作面优先：桌面不暴露 photos/voice，手机不暴露 swarm', () => {
    expect(resolveComposerSettingsActionState('desktop', 'kimi', 'photos')).toBe('unsupported');
    expect(resolveComposerSettingsActionState('desktop', 'kimi', 'voice')).toBe('unsupported');
    expect(resolveComposerSettingsActionState('desktop', 'kimi', 'swarm')).toBe('available');
    expect(resolveComposerSettingsActionState('mobile', 'kimi', 'swarm')).toBe('unsupported');
    expect(resolveComposerSettingsActionState('mobile', 'kimi', 'photos')).toBe('available');
    expect(resolveComposerSettingsActionState('mobile', 'kimi', 'voice')).toBe('available');
  });

  it('goal/swarm/tower 只认 native：codex 不展示 swarm/tower，kimi 三者可配置', () => {
    expect(resolveComposerSettingsActionState('desktop', 'codex', 'goal')).toBe('available');
    expect(resolveComposerSettingsActionState('desktop', 'codex', 'swarm')).toBe('unsupported');
    expect(resolveComposerSettingsActionState('desktop', 'codex', 'tower')).toBe('unsupported');

    expect(resolveComposerSettingsActionState('desktop', 'kimi', 'goal')).toBe('available');
    expect(resolveComposerSettingsActionState('desktop', 'kimi', 'swarm')).toBe('available');
    expect(resolveComposerSettingsActionState('desktop', 'kimi', 'tower')).toBe('available');
  });

  it('permission 走 hasPermissionAxis：Pi 无审批轴 → 不展示', () => {
    expect(resolveComposerSettingsActionState('desktop', 'pi', 'permission')).toBe('unsupported');
    expect(resolveComposerSettingsActionState('desktop', 'codex', 'permission')).toBe('available');
  });

  it('DSH 的 plan 不因 preset 差异被隐藏，标为 conditional', () => {
    expect(resolveComposerSettingsActionState('desktop', 'dsh', 'plan')).toBe('conditional');
    expect(resolveComposerSettingsActionState('desktop', 'dsh', 'goal')).toBe('available');
    // 不依赖 preset 的引擎仍是普通可用态。
    expect(resolveComposerSettingsActionState('desktop', 'codex', 'plan')).toBe('available');
  });

  it('其余动作按平台支持：files/expand/race/xagent 在两端可用', () => {
    for (const action of ['files', 'expand', 'race', 'xagent'] as const) {
      expect(resolveComposerSettingsActionState('desktop', 'codex', action)).toBe('available');
      expect(resolveComposerSettingsActionState('mobile', 'codex', action)).toBe('available');
    }
  });
});
