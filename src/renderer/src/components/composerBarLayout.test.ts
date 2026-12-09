// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { ComposerActionId } from '@shared/composerLayout';
import {
  COMPOSER_BAR_BASE_PRIORITY,
  COMPOSER_BAR_HYSTERESIS_PX,
  estimateBarTextWidthPx,
  resolveAddMenuCollapsedState,
  resolveComposerBarLayout,
  type ComposerBarItemId,
} from './composerBarLayout';

const ALL_PRESENT: Record<ComposerBarItemId, boolean> = {
  plan: true,
  permission: true,
  swarm: true,
  tower: true,
  race: true,
  xagent: true,
  goal: true,
};

describe('estimateBarTextWidthPx', () => {
  it('distinguishes CJK full-width characters, narrow punctuation, and standard ASCII', () => {
    const cjk = estimateBarTextWidthPx('深度思考');
    const ascii = estimateBarTextWidthPx('Deep');
    const punct = estimateBarTextWidthPx(' | ');
    expect(cjk).toBeGreaterThan(ascii);
    expect(ascii).toBeGreaterThan(punct);
    // 反例自检：空字符串宽度必为 0
    expect(estimateBarTextWidthPx('')).toBe(0);
  });
});

describe('resolveComposerBarLayout', () => {
  it('keeps all items visible when the composer card is wide enough', () => {
    const res = resolveComposerBarLayout({
      cardWidth: 720,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(res.hideGoal).toBe(false);
    expect(res.hideRace).toBe(false);
    expect(res.hideTower).toBe(false);
    expect(res.hideSwarm).toBe(false);
    expect(res.hidePermission).toBe(false);
    expect(res.hidePlan).toBe(false);
    expect(res.hideEffort).toBe(false);
    expect(res.hideContextRing).toBe(false);
    expect(res.barGoal).toBe(true);
    expect(res.barContextRing).toBe(true);
  });

  it('progressively collapses inactive items in base priority order (xagent → race → tower → swarm → goal → plan → permission)', () => {
    expect(COMPOSER_BAR_BASE_PRIORITY).toEqual(['permission', 'plan', 'goal', 'swarm', 'tower', 'race', 'xagent']);

    const collapsedAtWidth = (cardWidth: number): ComposerBarItemId[] => {
      const r = resolveComposerBarLayout({
        cardWidth,
        present: ALL_PRESENT,
        modelLabel: 'DeepSeek V4.1 Flash',
        effortLabel: 'Max',
        hasContextRing: true,
      });
      const map: Record<ComposerBarItemId, boolean> = {
        plan: r.hidePlan,
        permission: r.hidePermission,
        swarm: r.hideSwarm,
        tower: r.hideTower,
        race: r.hideRace,
        xagent: r.hideXAgent,
        goal: r.hideGoal,
      };
      return COMPOSER_BAR_BASE_PRIORITY.filter((id) => map[id]);
    };

    // 从宽到窄扫描，每次新增收起的项必须严格遵循从低优先级（尾部 xagent）向高优先级（头部 permission）递进
    let prevCount = 0;
    for (let w = 660; w >= 340; w -= 10) {
      const hidden = collapsedAtWidth(w);
      expect(hidden.length).toBeGreaterThanOrEqual(prevCount);
      prevCount = hidden.length;
      const expectedTail = COMPOSER_BAR_BASE_PRIORITY.slice(COMPOSER_BAR_BASE_PRIORITY.length - hidden.length);
      expect(hidden).toEqual(expectedTail);
    }
    expect(prevCount).toBe(7);
  });

  it('allocates budget only to engine-supported (present) items and zeroes out bar* flags for unsupported items', () => {
    // 场景对照：精简引擎仅支持 permission / race / goal（不支持 plan / swarm / tower / xagent）
    const dshPresent: Record<ComposerBarItemId, boolean> = {
      plan: false,
      permission: true,
      swarm: false,
      tower: false,
      race: true,
      xagent: false,
      goal: true,
    };

    // 在 465px 宽度下：7 项全存在时仅留 2 项（permission / plan），goal 已被挤入 + 菜单；
    // 仅 3 项存在时，goal 排第 2 仍保留在底栏
    const fullAt465 = resolveComposerBarLayout({
      cardWidth: 465,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    const sparseAt465 = resolveComposerBarLayout({
      cardWidth: 465,
      present: dshPresent,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });

    expect(fullAt465.hideGoal).toBe(true);
    expect(sparseAt465.hideGoal).toBe(false);
    expect(sparseAt465.barGoal).toBe(true);
    // 不支持的能力在底栏的 AnimatedBarItem 显隐必须为 false，杜绝空壳 div 占据 6px gap
    expect(sparseAt465.barPlan).toBe(false);
    expect(sparseAt465.barSwarm).toBe(false);
    expect(sparseAt465.barTower).toBe(false);
  });

  it('pins active (ON / running / yolo) items on the bottom bar ahead of inactive higher-priority items', () => {
    // 宽度受限时默认保留头部 permission / plan，收起尾部的 tower / race / xagent
    const defaultRes = resolveComposerBarLayout({
      cardWidth: 465,
      present: ALL_PRESENT,
      active: {},
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(defaultRes.hideTower).toBe(true);
    expect(defaultRes.hideXAgent).toBe(true);
    expect(defaultRes.hidePermission).toBe(false);

    // 反例对照：若用户开启了尾部的 XAgent 与 Tower（活跃中），它们获得留存加成留在底栏，未开启的 Plan / Permission 反而先收进 + 菜单
    const activeRes = resolveComposerBarLayout({
      cardWidth: 465,
      present: ALL_PRESENT,
      active: { xagent: true, tower: true },
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(activeRes.hideXAgent).toBe(false);
    expect(activeRes.hideTower).toBe(false);
    expect(activeRes.hidePlan).toBe(true);
    expect(activeRes.hidePermission).toBe(true);
  });

  it('adapts to model label length and sheds effort label before crushing the model name, then ContextRing at extreme narrow width', () => {
    // 短模型名（"o3"）比长模型名（"DeepSeek V4.1 Flash"）在相同中等宽度下能多保留左侧开关
    const shortModel = resolveComposerBarLayout({
      cardWidth: 530,
      present: ALL_PRESENT,
      modelLabel: 'o3',
      effortLabel: 'High',
      hasContextRing: true,
    });
    const longModel = resolveComposerBarLayout({
      cardWidth: 530,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(shortModel.hideTower).toBe(false);
    expect(longModel.hideTower).toBe(true);

    // 当宽度收窄到左侧未激活项全退尽、右侧胶囊开始拥挤（如 350px）时：先收起 effort，但保留 ContextRing
    const midNarrow = resolveComposerBarLayout({
      cardWidth: 350,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(midNarrow.hideEffort).toBe(true);
    expect(midNarrow.hideContextRing).toBe(false);
    expect(midNarrow.barContextRing).toBe(true);

    // 极窄宽度（< 320px）时：ContextRing 退避隐藏，把全部右侧空间让给模型名与发送按钮
    const extremeNarrow = resolveComposerBarLayout({
      cardWidth: 295,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(extremeNarrow.hideEffort).toBe(true);
    expect(extremeNarrow.hideContextRing).toBe(true);
    expect(extremeNarrow.barContextRing).toBe(false);
  });

  it('applies ±6px hysteresis when re-expanding a previously collapsed item to prevent split-pane resize flicker', () => {
    // 找到 goal 刚能显示的临界宽度 threshold
    let threshold = 500;
    for (let w = 320; w <= 700; w++) {
      const r = resolveComposerBarLayout({
        cardWidth: w,
        present: ALL_PRESENT,
        modelLabel: 'GPT-5',
        effortLabel: 'High',
      });
      if (!r.hideGoal) {
        threshold = w;
        break;
      }
    }

    // 1) 在 threshold - 1 处收起 goal
    const collapsed = resolveComposerBarLayout({
      cardWidth: threshold - 1,
      present: ALL_PRESENT,
      modelLabel: 'GPT-5',
      effortLabel: 'High',
    });
    expect(collapsed.hideGoal).toBe(true);

    // 2) 从收起态往回拉到 threshold + 2（未达到 +6px 迟滞回差）：必须保持收起，不闪烁
    const withinHysteresis = resolveComposerBarLayout({
      cardWidth: threshold + COMPOSER_BAR_HYSTERESIS_PX - 2,
      present: ALL_PRESENT,
      modelLabel: 'GPT-5',
      effortLabel: 'High',
      prev: collapsed,
    });
    expect(withinHysteresis.hideGoal).toBe(true);

    // 3) 拉过迟滞阈值 threshold + 6：正式恢复展开
    const pastHysteresis = resolveComposerBarLayout({
      cardWidth: threshold + COMPOSER_BAR_HYSTERESIS_PX,
      present: ALL_PRESENT,
      modelLabel: 'GPT-5',
      effortLabel: 'High',
      prev: withinHysteresis,
    });
    expect(pastHysteresis.hideGoal).toBe(false);
  });
});

describe('resolveAddMenuCollapsedState', () => {
  const collapsedState = (
    menuActions: readonly ComposerActionId[],
    overrides: Partial<Parameters<typeof resolveAddMenuCollapsedState>[0]> = {},
  ) =>
    resolveAddMenuCollapsedState({
      menuActions,
      isPlan: false,
      permActive: false,
      swarmOn: false,
      towerOn: false,
      raceActive: false,
      xagentActive: false,
      goalOn: false,
      ...overrides,
    });

  it('菜单归属是唯一可见性输入：不在 menuActions 的能力不占位，也不点亮金点', () => {
    const empty = collapsedState([], { swarmOn: true, goalOn: true });
    expect(empty.goalCollapsedVisible).toBe(false);
    expect(empty.swarmCollapsedVisible).toBe(false);
    expect(empty.hasAnyCollapsed).toBe(false);
    expect(empty.hasActiveCollapsed).toBe(false);

    // 共享归属收录 Goal 后，分割线与活跃金点立即点亮。
    const supported = collapsedState(['goal'], { goalOn: true });
    expect(supported.goalCollapsedVisible).toBe(true);
    expect(supported.hasAnyCollapsed).toBe(true);
    expect(supported.hasActiveCollapsed).toBe(true);
  });

  it('lights up hasActiveCollapsed when permission mode is yolo and collapsed into the + menu', () => {
    const state = collapsedState(['permission'], { permActive: true });
    expect(state.permCollapsedVisible).toBe(true);
    expect(state.hasAnyCollapsed).toBe(true);
    expect(state.hasActiveCollapsed).toBe(true);
  });
});

describe('共享 composerLayout 接线：files/expand 与菜单归属', () => {
  const DESKTOP_BASE = {
    engine: 'kimi' as const,
    modelLabel: 'DeepSeek V4.1 Flash',
    effortLabel: 'Max',
    hasContextRing: true,
  };

  const COLLAPSED_BASE = {
    isPlan: false,
    permActive: false,
    swarmOn: false,
    towerOn: false,
    raceActive: false,
    xagentActive: false,
    goalOn: false,
  };

  it('默认七项 inline、files menu、expand auto：宽屏结果与基线一致', () => {
    const res = resolveComposerBarLayout({ cardWidth: 720, present: ALL_PRESENT, ...DESKTOP_BASE });
    expect(res.barPlan).toBe(true);
    expect(res.barPermission).toBe(true);
    expect(res.barSwarm).toBe(true);
    expect(res.barTower).toBe(true);
    expect(res.barRace).toBe(true);
    expect(res.barXAgent).toBe(true);
    expect(res.barGoal).toBe(true);
    expect(res.hideEffort).toBe(false);
    expect(res.barContextRing).toBe(true);
    // files 与 sessionLink 默认只进菜单；expand=auto 且无长文时也不内联，但菜单常驻。
    expect(res.hideFiles).toBe(true);
    expect(res.barFiles).toBe(false);
    expect(res.hideSessionLink).toBe(true);
    expect(res.barSessionLink).toBe(false);
    expect(res.hideExpand).toBe(true);
    expect(res.barExpand).toBe(false);
    expect(res.menuActions).toEqual(['files', 'expand', 'sessionLink']);
  });

  it('files=inline：宽屏直显且菜单不重复；窄屏收回菜单', () => {
    const layout = { desktop: { placements: { files: 'inline' as const } } };
    const wide = resolveComposerBarLayout({
      cardWidth: 1200,
      present: ALL_PRESENT,
      layout,
      ...DESKTOP_BASE,
    });
    expect(wide.barFiles).toBe(true);
    expect(wide.menuActions).not.toContain('files');

    const narrow = resolveComposerBarLayout({
      cardWidth: 200,
      present: ALL_PRESENT,
      layout,
      ...DESKTOP_BASE,
    });
    expect(narrow.barFiles).toBe(false);
    expect(narrow.hideFiles).toBe(true);
    expect(narrow.menuActions).toContain('files');
  });

  it('expand 三态：auto 常驻菜单并按长文内联，inline 不重复，menu 长文也不内联', () => {
    const autoWithoutText = resolveComposerBarLayout({
      cardWidth: 1000,
      present: ALL_PRESENT,
      ...DESKTOP_BASE,
    });
    expect(autoWithoutText.barExpand).toBe(false);
    expect(autoWithoutText.menuActions).toContain('expand');

    const autoWithText = resolveComposerBarLayout({
      cardWidth: 1000,
      present: ALL_PRESENT,
      showCornerToggle: true,
      ...DESKTOP_BASE,
    });
    expect(autoWithText.barExpand).toBe(true);
    expect(autoWithText.menuActions).toContain('expand');

    const inlineLayout = { desktop: { placements: { expand: 'inline' as const } } };
    const inlineWide = resolveComposerBarLayout({
      cardWidth: 1000,
      present: ALL_PRESENT,
      layout: inlineLayout,
      ...DESKTOP_BASE,
    });
    expect(inlineWide.barExpand).toBe(true);
    expect(inlineWide.menuActions).not.toContain('expand');

    const inlineNarrow = resolveComposerBarLayout({
      cardWidth: 200,
      present: ALL_PRESENT,
      layout: inlineLayout,
      ...DESKTOP_BASE,
    });
    expect(inlineNarrow.barExpand).toBe(false);
    expect(inlineNarrow.menuActions).toContain('expand');

    const menuLayout = { desktop: { placements: { expand: 'menu' as const } } };
    const menuWide = resolveComposerBarLayout({
      cardWidth: 1000,
      present: ALL_PRESENT,
      layout: menuLayout,
      showCornerToggle: true,
      ...DESKTOP_BASE,
    });
    expect(menuWide.barExpand).toBe(false);
    expect(menuWide.hideExpand).toBe(true);
    expect(menuWide.menuActions).toContain('expand');
  });

  it('偏好 menu 的 Goal 即使超宽也不内联，且菜单项与活跃金点仍成立', () => {
    const layout = { desktop: { placements: { goal: 'menu' as const } } };
    const res = resolveComposerBarLayout({
      cardWidth: 2000,
      present: ALL_PRESENT,
      layout,
      active: { goal: true },
      ...DESKTOP_BASE,
    });
    expect(res.barGoal).toBe(false);
    expect(res.hideGoal).toBe(true);
    expect(res.menuActions).toContain('goal');

    // 宽度全宽也不因 hide=false 丢失偏好 menu：共享菜单归属独立于宽度。
    const collapsed = resolveAddMenuCollapsedState({
      ...COLLAPSED_BASE,
      menuActions: res.menuActions,
      goalOn: true,
    });
    expect(collapsed.goalCollapsedVisible).toBe(true);
    expect(collapsed.hasActiveCollapsed).toBe(true);
  });

  it('Tower 被宽度收起时菜单可达，并计入 + 菜单活跃金点', () => {
    const res = resolveComposerBarLayout({
      cardWidth: 300,
      present: ALL_PRESENT,
      active: { tower: true },
      ...DESKTOP_BASE,
    });
    expect(res.barTower).toBe(false);
    expect(res.hideTower).toBe(true);
    expect(res.menuActions).toContain('tower');

    const collapsed = resolveAddMenuCollapsedState({
      ...COLLAPSED_BASE,
      menuActions: res.menuActions,
      towerOn: true,
    });
    expect(collapsed.towerCollapsedVisible).toBe(true);
    expect(collapsed.hasAnyCollapsed).toBe(true);
    expect(collapsed.hasActiveCollapsed).toBe(true);
  });

  it('能力不支持的动作不占位也不进菜单，菜单因此不会出现孤立分割线', () => {
    const present = { ...ALL_PRESENT, plan: false };
    const res = resolveComposerBarLayout({
      cardWidth: 2000,
      present,
      supported: { sessionLink: false },
      ...DESKTOP_BASE,
    });
    expect(res.barPlan).toBe(false);
    expect(res.menuActions).not.toContain('plan');
    expect(res.menuActions).not.toContain('sessionLink');

    const collapsed = resolveAddMenuCollapsedState({
      ...COLLAPSED_BASE,
      menuActions: res.menuActions,
      goalOn: false,
    });
    expect(collapsed.planVisible).toBe(false);
    expect(collapsed.sessionLinkCollapsedVisible).toBe(false);
    expect(collapsed.goalCollapsedVisible).toBe(false);
    expect(collapsed.hasAnyCollapsed).toBe(false);
  });

  it('sessionLink 默认进 + 菜单且活跃时点亮加号，拖入 inline 后宽屏直显且菜单不重复', () => {
    const menuCollapsed = resolveAddMenuCollapsedState({
      ...COLLAPSED_BASE,
      menuActions: ['files', 'expand', 'sessionLink'],
      sessionLinkActive: true,
    });
    expect(menuCollapsed.sessionLinkCollapsedVisible).toBe(true);
    expect(menuCollapsed.hasAnyCollapsed).toBe(true);
    expect(menuCollapsed.hasActiveCollapsed).toBe(true);

    const layout = { desktop: { placements: { sessionLink: 'inline' as const } } };
    const inlineWide = resolveComposerBarLayout({
      cardWidth: 1200,
      present: ALL_PRESENT,
      layout,
      ...DESKTOP_BASE,
    });
    expect(inlineWide.barSessionLink).toBe(true);
    expect(inlineWide.menuActions).not.toContain('sessionLink');
  });
});
