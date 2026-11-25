import { describe, expect, it } from 'vitest';

import {
  COMPOSER_ACTION_IDS,
  COMPOSER_ACTION_PRIORITY,
  COMPOSER_AUTO_PLACEMENT_ACTIONS,
  COMPOSER_PLATFORM_ACTIONS,
  DESKTOP_COMPOSER_BAR_METRICS,
  DESKTOP_PREVIEW_CARD_WIDTH,
  MOBILE_ACTIVE_SHORTCUTS_DEFAULT,
  MOBILE_PREVIEW_CARD_WIDTH,
  applySwarmSlashPrefix,
  buildComposerDeviceCopyPatch,
  composerPlacementOptions,
  composerSwarmKind,
  estimateBarTextWidthPx,
  formatComposerActionEngineNote,
  getComposerDefaultPlacement,
  isComposerPermissionActive,
  mergeComposerLayout,
  migrateLegacyComposerLayout,
  moveComposerActionInOrder,
  resolveComposerActionAvailability,
  resolveComposerActionEngineSupport,
  resolveComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerOrderedActions,
  resolveComposerPlacement,
  sanitizeComposerLayout,
  sanitizeComposerLayoutPatch,
  type ComposerActionId,
  type ComposerLayout,
} from './composerLayout';

const DESKTOP_SEVEN: readonly ComposerActionId[] = ['race', 'xagent', 'permission', 'plan', 'goal', 'swarm', 'tower'];

function solveDesktop(
  cardWidth: number,
  overrides: Partial<Parameters<typeof resolveComposerBarLayout>[0]> = {},
) {
  return resolveComposerBarLayout({
    platform: 'desktop',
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
    cardWidth,
    modelLabel: 'DeepSeek V4.1 Flash',
    effortLabel: 'Max',
    hasContextRing: true,
    ...overrides,
  });
}

describe('默认位置、通用优先顺序与 platform 动作面', () => {
  it('通用动作排在前、特定引擎动作在后；mobile 支持 swarm 且除 voice 外均默认 menu', () => {
    expect(COMPOSER_ACTION_IDS).toEqual([
      'race',
      'xagent',
      'files',
      'photos',
      'voice',
      'expand',
      'permission',
      'plan',
      'goal',
      'swarm',
      'tower',
    ]);
    expect(COMPOSER_PLATFORM_ACTIONS.desktop).toEqual([
      'race',
      'xagent',
      'files',
      'expand',
      'permission',
      'plan',
      'goal',
      'swarm',
      'tower',
    ]);
    expect(COMPOSER_PLATFORM_ACTIONS.mobile).toEqual([
      'race',
      'xagent',
      'files',
      'photos',
      'voice',
      'expand',
      'permission',
      'plan',
      'goal',
      'swarm',
      'tower',
    ]);

    for (const action of DESKTOP_SEVEN) {
      expect(getComposerDefaultPlacement('desktop', action)).toBe('inline');
    }
    expect(getComposerDefaultPlacement('desktop', 'files')).toBe('menu');
    expect(getComposerDefaultPlacement('desktop', 'expand')).toBe('auto');
    expect(getComposerDefaultPlacement('desktop', 'photos')).toBeNull();
    expect(getComposerDefaultPlacement('desktop', 'voice')).toBeNull();

    for (const action of ['race', 'xagent', 'files', 'photos', 'permission', 'plan', 'goal', 'swarm', 'tower'] as const) {
      expect(getComposerDefaultPlacement('mobile', action)).toBe('menu');
    }
    expect(getComposerDefaultPlacement('mobile', 'voice')).toBe('inline');
    expect(getComposerDefaultPlacement('mobile', 'expand')).toBe('auto');

    expect(MOBILE_ACTIVE_SHORTCUTS_DEFAULT).toBe(true);
    expect(COMPOSER_AUTO_PLACEMENT_ACTIONS).toEqual(['expand']);
    expect(COMPOSER_ACTION_PRIORITY).toEqual(COMPOSER_ACTION_IDS);
    expect(DESKTOP_PREVIEW_CARD_WIDTH).toBe(640);
    expect(MOBILE_PREVIEW_CARD_WIDTH).toBe(347);
  });

  it('availability 只表达平台与当前会话支持（含移动端 swarm），不修改 placement', () => {
    const desktop = resolveComposerActionAvailability({
      platform: 'desktop',
      supported: { plan: false, swarm: true },
    });
    expect(desktop.plan).toBe(false);
    expect(desktop.swarm).toBe(true);
    expect(desktop.photos).toBe(false);
    expect(desktop.voice).toBe(false);

    const mobile = resolveComposerActionAvailability({ platform: 'mobile' });
    expect(mobile.swarm).toBe(true);
    expect(mobile.photos).toBe(true);
    expect(mobile.voice).toBe(true);
    expect(mobile.files).toBe(true);
  });
});

describe('Swarm 混合模式与 Antigravity /swarm 前缀', () => {
  it('Kimi KAP 走 session-toggle；Antigravity 走 slash-prefix；其余与 ACP Kimi 隐藏', () => {
    expect(composerSwarmKind('kimi', { swarm: true })).toBe('session-toggle');
    expect(composerSwarmKind('kimi', { swarm: false })).toBeNull();
    expect(composerSwarmKind('kimi')).toBeNull();
    expect(composerSwarmKind('antigravity')).toBe('slash-prefix');
    expect(composerSwarmKind('antigravity', { swarm: false })).toBe('slash-prefix');
    expect(composerSwarmKind('codex')).toBeNull();
    expect(composerSwarmKind('claude')).toBeNull();
    expect(composerSwarmKind('pi')).toBeNull();
  });

  it('applySwarmSlashPrefix 幂等附带 /swarm 前缀', () => {
    expect(applySwarmSlashPrefix('refactor sidebar')).toBe('/swarm refactor sidebar');
    expect(applySwarmSlashPrefix('/swarm already set')).toBe('/swarm already set');
    expect(applySwarmSlashPrefix('/SWARM uppercase')).toBe('/SWARM uppercase');
    expect(applySwarmSlashPrefix('   ')).toBe('/swarm');
  });
});

describe('设置页短标注派生（基于共享能力矩阵）', () => {
  const labels = {
    only: (engines: string) => `仅 ${engines}`,
    unsupported: (engines: string) => `${engines} 不支持`,
    dshMode: 'DSH 随会话模式',
  };

  it('全引擎通用动作不产生多余角标', () => {
    for (const action of ['race', 'xagent', 'files', 'photos', 'voice', 'expand'] as const) {
      const support = resolveComposerActionEngineSupport(action);
      expect(support.universal).toBe(true);
      expect(formatComposerActionEngineNote(support, labels)).toBeUndefined();
    }
  });

  it('受限引擎动作输出短标注（fewest list + conditional dsh note）', () => {
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('permission'), labels)).toBe(
      'Pi 不支持',
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('plan'), labels)).toBe(
      'Oh My Pi / Pi 不支持 · DSH 随会话模式',
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('goal'), labels)).toBe(
      'opencode / Antigravity / Pi 不支持',
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('swarm'), labels)).toBe(
      'Kimi Code / Antigravity'.replace(/^/, '仅 '),
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('tower'), labels)).toBe(
      '仅 Kimi Code',
    );
  });
});

describe('sanitize 与 merge：按设备 placements + order + v1→v2 迁移', () => {
  it('保留合法项与去重补齐 order，剔除非 expand 的 auto 与平台不支持动作', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: {
        placements: {
          plan: 'menu',
          files: 'auto',
          unknown: 'inline',
          photos: 'inline',
          swarm: 'inline',
        },
        order: ['goal', 'photos', 'goal', 'race'],
      },
      mobile: {
        placements: { swarm: 'inline', photos: 'inline', voice: 'menu', plan: 'auto' },
        order: ['swarm', 'voice'],
      },
      tablet: { placements: { plan: 'menu' } },
    });

    expect(cleaned).toEqual({
      desktop: {
        placements: { plan: 'menu', swarm: 'inline' },
        order: ['goal', 'race', 'xagent', 'files', 'expand', 'permission', 'plan', 'swarm', 'tower'],
      },
      mobile: {
        placements: { swarm: 'inline', photos: 'inline', voice: 'menu' },
        order: ['swarm', 'voice', 'race', 'xagent', 'files', 'photos', 'expand', 'permission', 'plan', 'goal', 'tower'],
      },
    });
  });

  it('非对象输入返回空档案，patch 支持 order/placements/整端 null', () => {
    expect(sanitizeComposerLayout(null)).toEqual({});
    expect(sanitizeComposerLayout('desktop')).toEqual({});
    expect(sanitizeComposerLayout([{ desktop: {} }])).toEqual({});
    expect(sanitizeComposerLayout(undefined)).toEqual({});

    expect(
      sanitizeComposerLayoutPatch({
        desktop: { placements: { goal: null }, order: null },
        mobile: null,
        mobileActiveShortcuts: null,
      }),
    ).toEqual({
      desktop: { placements: { goal: null }, order: null },
      mobile: null,
      mobileActiveShortcuts: null,
    });
    expect(composerPlacementOptions('expand')).toEqual(['auto', 'inline', 'menu']);
    expect(composerPlacementOptions('goal')).toEqual(['inline', 'menu']);
  });

  it('merge 按子键增量合并且支持复位与引用隔离', () => {
    const base: ComposerLayout = {
      desktop: {
        placements: { plan: 'menu', goal: 'inline' },
        order: [...COMPOSER_PLATFORM_ACTIONS.desktop],
      },
      mobile: { placements: { goal: 'inline' } },
    };

    const merged = mergeComposerLayout(base, {
      desktop: { placements: { goal: 'menu', plan: null }, order: null },
    });
    expect(merged.desktop).toEqual({ placements: { goal: 'menu' } });
    expect(merged.mobile).toEqual({ placements: { goal: 'inline' } });

    const resetMobile = mergeComposerLayout(merged, { mobile: null });
    expect(resetMobile.mobile).toBeUndefined();
    expect(resetMobile.desktop).toEqual({ placements: { goal: 'menu' } });

    expect(moveComposerActionInOrder(['a', 'b', 'c'] as never, 2, 0)).toEqual(['c', 'a', 'b']);
  });

  it('migrateLegacyComposerLayout 无损折叠 v1 按引擎档案到 v2 按设备档案', () => {
    const migrated = migrateLegacyComposerLayout({
      desktop: {
        kimi: { files: 'inline', goal: 'menu' },
        codex: { plan: 'menu' },
        bogus: { race: 'menu' },
      },
      mobile: {
        kimi: { voice: 'menu', photos: 'inline' },
      },
      mobileActiveShortcuts: false,
    });
    expect(migrated).toEqual({
      desktop: {
        placements: { files: 'inline', goal: 'menu', plan: 'menu' },
      },
      mobile: {
        placements: { voice: 'menu', photos: 'inline' },
      },
      mobileActiveShortcuts: false,
    });
  });

  it('合法但当前会话不可用的偏好不会被清洗逻辑删除', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: { placements: { plan: 'menu', swarm: 'menu' } },
    });
    expect(cleaned.desktop?.placements).toEqual({ plan: 'menu', swarm: 'menu' });

    const availability = resolveComposerActionAvailability({
      platform: 'desktop',
      supported: { plan: false, swarm: false },
    });
    expect(availability.plan).toBe(false);
    expect(availability.swarm).toBe(false);
    expect(resolveComposerPlacement(cleaned, 'desktop', 'plan')).toBe('menu');

    const solved = solveDesktop(1000, { layout: cleaned, supported: { plan: false, swarm: false } });
    expect(solved.hide.plan).toBe(true);
    expect(solved.hide.swarm).toBe(true);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        layout: cleaned,
        supported: { plan: false, swarm: false },
      }),
    ).not.toContain('plan');
  });
});

describe('buildComposerDeviceCopyPatch：复制设备档案与相对顺序', () => {
  const source: ComposerLayout = {
    desktop: {
      placements: { files: 'inline', goal: 'menu', expand: 'inline' },
      order: ['goal', 'files', 'expand', 'race', 'xagent', 'permission', 'plan', 'swarm', 'tower'],
    },
    mobile: {
      placements: { goal: 'inline', voice: 'menu' },
      order: ['race', 'xagent', 'files', 'photos', 'voice', 'expand', 'permission', 'plan', 'goal', 'swarm', 'tower'],
    },
  };

  it('共有动作的位置与相对顺序同步，目标端独有动作（photos/voice）停留在原位与原值', () => {
    const patch = buildComposerDeviceCopyPatch(source, 'desktop', 'mobile');
    const copied = mergeComposerLayout(source, patch);

    expect(resolveComposerPlacement(copied, 'mobile', 'files')).toBe('inline');
    expect(resolveComposerPlacement(copied, 'mobile', 'goal')).toBe('menu');
    expect(resolveComposerPlacement(copied, 'mobile', 'expand')).toBe('inline');
    expect(resolveComposerPlacement(copied, 'mobile', 'voice')).toBe('menu');
    expect(resolveComposerPlacement(copied, 'mobile', 'photos')).toBe('menu');

    const mobileOrder = resolveComposerOrderedActions(copied, 'mobile');
    expect(mobileOrder.indexOf('photos')).toBe(3);
    expect(mobileOrder.indexOf('voice')).toBe(4);
    expect(mobileOrder.indexOf('goal')).toBeLessThan(mobileOrder.indexOf('race'));
  });
});

describe('顺序驱动宽度退避、菜单排序与迟滞', () => {
  it('按用户 order 从后往前退避；排在前面的项在窄屏最后收起', () => {
    const customOrder: ComposerActionId[] = ['tower', 'swarm', 'race', 'xagent', 'files', 'expand', 'permission', 'plan', 'goal'];
    const layout: ComposerLayout = { desktop: { order: customOrder } };
    const narrow = solveDesktop(465, { layout });

    // tower 排在最前应保留；goal 排在最后应最先被收纳
    expect(narrow.hide.tower).toBe(false);
    expect(narrow.hide.goal).toBe(true);
    expect(narrow.orderedActions).toEqual(customOrder);

    const menu = resolveComposerMenuActions({ platform: 'desktop', layout, hide: narrow.hide });
    expect(menu.indexOf('files')).toBeLessThan(menu.indexOf('goal'));
  });

  it('默认全保留宽卡片；active pin 优先留在底栏；±6px 迟滞防抖生效', () => {
    const wide = solveDesktop(720);
    for (const id of DESKTOP_SEVEN) expect(wide.hide[id]).toBe(false);
    expect(wide.hideEffort).toBe(false);
    expect(wide.hideContextRing).toBe(false);

    const activeRes = solveDesktop(465, { active: { tower: true, swarm: true } });
    expect(activeRes.hide.tower).toBe(false);
    expect(activeRes.hide.swarm).toBe(false);

    const solve = (cardWidth: number, prev?: ReturnType<typeof solveDesktop>) =>
      solveDesktop(cardWidth, { modelLabel: 'GPT-5', effortLabel: 'High', hasContextRing: false, prev });

    let threshold = 500;
    for (let width = 400; width <= 700; width++) {
      if (!solve(width).hide.tower) {
        threshold = width;
        break;
      }
    }
    const collapsed = solve(threshold - 1);
    expect(collapsed.hide.tower).toBe(true);
    expect(solve(threshold + 4, collapsed).hide.tower).toBe(true);
    expect(solve(threshold + 6, collapsed).hide.tower).toBe(false);
  });

  it('只给 supported 分配槽位；不支持项不占位也不进菜单；metrics 可注入', () => {
    const sparse = solveDesktop(510, {
      supported: { plan: false, swarm: false, tower: false, xagent: false },
    });
    expect(sparse.hide.plan).toBe(true);
    expect(sparse.hide.swarm).toBe(true);
    expect(sparse.hide.tower).toBe(true);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        supported: { plan: false, swarm: false, tower: false, xagent: false },
        hide: sparse.hide,
      }),
    ).not.toContain('plan');

    expect(solveDesktop(800).hide.tower).toBe(false);
    expect(solveDesktop(800, { metrics: { baseFixedPx: 500 } }).hide.tower).toBe(true);
    expect(DESKTOP_COMPOSER_BAR_METRICS.baseFixedPx).toBe(140);
  });
});

describe('placement menu / inline / expand / mobileActiveShortcuts', () => {
  it('桌面 goal 设为 menu 后超宽也不内联，只进菜单', () => {
    const layout: ComposerLayout = { desktop: { placements: { goal: 'menu' } } };
    const res = solveDesktop(2000, { layout, active: { goal: true } });
    expect(res.hide.goal).toBe(true);
    expect(resolveComposerMenuActions({ platform: 'desktop', layout, hide: res.hide })).toContain('goal');
  });

  it('移动关闭激活快捷入口后超宽也不内联，全部从菜单可达（含 swarm）', () => {
    const res = solveMobile(2000, {
      mobileActiveShortcuts: false,
      active: { plan: true, goal: true, xagent: true, race: true },
    });
    for (const id of ['plan', 'permission', 'swarm', 'tower', 'race', 'xagent', 'goal'] as const) {
      expect(res.hide[id]).toBe(true);
    }
    const menu = resolveComposerMenuActions({ platform: 'mobile', hide: res.hide });
    expect(menu).toEqual([
      'race',
      'xagent',
      'files',
      'photos',
      'expand',
      'permission',
      'plan',
      'goal',
      'swarm',
      'tower',
    ]);
  });

  it('移动激活快捷入口默认仅 plan/goal/xagent 临时内联且保留菜单项；inline 不受开关影响', () => {
    const active = { plan: true, goal: true, xagent: true, permission: true, race: true };
    const wide = solveMobile(2000, { active });
    for (const id of ['plan', 'goal', 'xagent'] as const) {
      expect(wide.hide[id]).toBe(false);
    }
    expect(wide.hide.permission).toBe(true);
    expect(wide.hide.race).toBe(true);

    const disabled = solveMobile(2000, { active, mobileActiveShortcuts: false });
    expect(disabled.hide.plan).toBe(true);

    const inlineLayout: ComposerLayout = { mobile: { placements: { goal: 'inline' } }, mobileActiveShortcuts: false };
    expect(solveMobile(2000, { layout: inlineLayout }).hide.goal).toBe(false);
  });

  it('expand 三态：auto/inline/menu 与 unsupported', () => {
    const autoOff = solveDesktop(1000, { layout: { desktop: { placements: { expand: 'auto' } } } });
    expect(autoOff.hide.expand).toBe(true);
    expect(resolveComposerMenuActions({ platform: 'desktop', hide: autoOff.hide })).toContain('expand');

    const autoOn = solveDesktop(1000, {
      layout: { desktop: { placements: { expand: 'auto' } } },
      showCornerToggle: true,
    });
    expect(autoOn.hide.expand).toBe(false);
    expect(resolveComposerMenuActions({ platform: 'desktop', hide: autoOn.hide })).toContain('expand');

    const inlineLayout: ComposerLayout = { desktop: { placements: { expand: 'inline' } } };
    expect(solveDesktop(1000, { layout: inlineLayout }).hide.expand).toBe(false);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        layout: inlineLayout,
        hide: solveDesktop(1000, { layout: inlineLayout }).hide,
      }),
    ).not.toContain('expand');

    const menuLayout: ComposerLayout = { desktop: { placements: { expand: 'menu' } } };
    expect(solveDesktop(1000, { layout: menuLayout, showCornerToggle: true }).hide.expand).toBe(true);
  });

  it('移动 voice / photos 与 swarm 支持 inline/menu 切换及宽度收纳', () => {
    const layout: ComposerLayout = { mobile: { placements: { voice: 'menu', photos: 'inline', swarm: 'inline' } } };
    const wide = solveMobile(1200, { layout });
    expect(wide.hide.voice).toBe(true);
    expect(wide.hide.photos).toBe(false);
    expect(wide.hide.swarm).toBe(false);

    const wideMenu = resolveComposerMenuActions({ platform: 'mobile', layout, hide: wide.hide });
    expect(wideMenu).toContain('voice');
    expect(wideMenu).not.toContain('photos');
    expect(wideMenu).not.toContain('swarm');

    const narrow = solveMobile(200, { layout });
    expect(narrow.hide.photos).toBe(true);
    expect(narrow.hide.swarm).toBe(true);
    const narrowMenu = resolveComposerMenuActions({ platform: 'mobile', layout, hide: narrow.hide });
    expect(narrowMenu).toContain('photos');
    expect(narrowMenu).toContain('swarm');
  });

  it('移动端 activeShortcuts 更新与复位不影响设备档案', () => {
    expect(resolveComposerMobileActiveShortcuts(undefined)).toBe(MOBILE_ACTIVE_SHORTCUTS_DEFAULT);
    const disabled = mergeComposerLayout(
      { mobile: { placements: { goal: 'inline' } } },
      { mobileActiveShortcuts: false },
    );
    expect(resolveComposerMobileActiveShortcuts(disabled)).toBe(false);
    expect(disabled.mobile?.placements?.goal).toBe('inline');
    const restored = mergeComposerLayout(disabled, { mobileActiveShortcuts: null });
    expect(resolveComposerMobileActiveShortcuts(restored)).toBe(true);
    expect(restored.mobile?.placements?.goal).toBe('inline');
  });
});

describe('estimateBarTextWidthPx & isComposerPermissionActive', () => {
  it('CJK 全角 > 常规拉丁 > 窄标点，空串为 0', () => {
    expect(estimateBarTextWidthPx('深度思考')).toBeGreaterThan(estimateBarTextWidthPx('Deep'));
    expect(estimateBarTextWidthPx('Deep')).toBeGreaterThan(estimateBarTextWidthPx(' | '));
    expect(estimateBarTextWidthPx('')).toBe(0);
  });

  it('当前权限档与全局默认一致时不激活，偏离默认或 Pi 单档时收敛', () => {
    expect(isComposerPermissionActive('antigravity', 'yolo', 'yolo')).toBe(false);
    expect(isComposerPermissionActive('antigravity', 'auto', 'yolo')).toBe(true);
    expect(isComposerPermissionActive('codex', 'auto', 'auto')).toBe(false);
    expect(isComposerPermissionActive('codex', 'yolo', 'auto')).toBe(true);
    expect(isComposerPermissionActive('pi', 'default', 'yolo')).toBe(false);
  });
});
