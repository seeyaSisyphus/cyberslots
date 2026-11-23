// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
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

  it('progressively collapses inactive items in base priority order (goal → race → tower → swarm → permission → plan)', () => {
    expect(COMPOSER_BAR_BASE_PRIORITY).toEqual(['plan', 'permission', 'swarm', 'tower', 'race', 'xagent', 'goal']);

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

    // 从宽到窄扫描，每次新增收起的项必须严格遵循从低优先级（尾部 goal）向高优先级（头部 plan）递进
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
    // 场景对照：截图中的 dsh 引擎仅支持 permission / race / goal（不支持 plan / swarm / tower）
    const dshPresent: Record<ComposerBarItemId, boolean> = {
      plan: false,
      permission: true,
      swarm: false,
      tower: false,
      race: true,
      xagent: false,
      goal: true,
    };

    // 在 510px 宽度下：若 7 项全存在，goal 已被挤入 + 菜单；但仅 4 项存在时，空间充裕，goal 仍保留在底栏
    const fullAt510 = resolveComposerBarLayout({
      cardWidth: 510,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    const sparseAt510 = resolveComposerBarLayout({
      cardWidth: 510,
      present: dshPresent,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });

    expect(fullAt510.hideGoal).toBe(true);
    expect(sparseAt510.hideGoal).toBe(false);
    expect(sparseAt510.barGoal).toBe(true);
    // 不支持的能力在底栏的 AnimatedBarItem 显隐必须为 false，杜绝空壳 div 占据 6px gap
    expect(sparseAt510.barPlan).toBe(false);
    expect(sparseAt510.barSwarm).toBe(false);
    expect(sparseAt510.barTower).toBe(false);
  });

  it('pins active (ON / running / yolo) items on the bottom bar ahead of inactive higher-priority items', () => {
    // 当宽度只够保留 2 个左侧开关时：默认保留 plan + permission，收起 goal + race
    const defaultRes = resolveComposerBarLayout({
      cardWidth: 465,
      present: ALL_PRESENT,
      active: {},
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(defaultRes.hideGoal).toBe(true);
    expect(defaultRes.hideRace).toBe(true);
    expect(defaultRes.hidePlan).toBe(false);

    // 反例对照：若用户开启了 Goal 与 Race（活跃中），则 Goal 与 Race 获得留存加成留在底栏，未开启的 Plan 反而先收进 + 菜单
    const activeRes = resolveComposerBarLayout({
      cardWidth: 465,
      present: ALL_PRESENT,
      active: { goal: true, race: true },
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(activeRes.hideGoal).toBe(false);
    expect(activeRes.hideRace).toBe(false);
    expect(activeRes.hidePlan).toBe(true);
    expect(activeRes.hidePermission).toBe(true);
  });

  it('adapts to model label length and sheds effort label before crushing the model name, then ContextRing at extreme narrow width', () => {
    // 短模型名（"o3"）比长模型名（"DeepSeek V4.1 Flash"）在相同中等宽度下能多保留左侧开关
    const shortModel = resolveComposerBarLayout({
      cardWidth: 600,
      present: ALL_PRESENT,
      modelLabel: 'o3',
      effortLabel: 'High',
      hasContextRing: true,
    });
    const longModel = resolveComposerBarLayout({
      cardWidth: 600,
      present: ALL_PRESENT,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(shortModel.hideGoal).toBe(false);
    expect(longModel.hideGoal).toBe(true);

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
    for (let w = 400; w <= 700; w++) {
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
  it('prevents orphan divider when hidden items are not supported by the current engine', () => {
    // 复现根因 3：hideGoal 与 hideSwarm 已触发，但当前引擎 goalCapable=false 且 swarmCapable=false
    const state = resolveAddMenuCollapsedState({
      hidePlan: false,
      planEngineSupported: false,
      isPlan: false,
      hidePermission: false,
      permVisible: true,
      permActive: false,
      hideSwarm: true,
      swarmCapable: false,
      swarmOn: true,
      hideRace: false,
      raceActive: false,
      hideGoal: true,
      goalCapable: false,
      goalOn: true,
    });
    expect(state.goalCollapsedVisible).toBe(false);
    expect(state.swarmCollapsedVisible).toBe(false);
    expect(state.hasAnyCollapsed).toBe(false);
    expect(state.hasActiveCollapsed).toBe(false);

    // 反例自检：一旦引擎支持该能力（goalCapable=true），分割线与活跃金点立即点亮
    const supported = resolveAddMenuCollapsedState({
      ...state,
      hidePlan: false,
      planEngineSupported: false,
      isPlan: false,
      hidePermission: false,
      permVisible: true,
      permActive: false,
      hideSwarm: true,
      swarmCapable: false,
      swarmOn: false,
      hideRace: false,
      raceActive: false,
      hideGoal: true,
      goalCapable: true,
      goalOn: true,
    });
    expect(supported.goalCollapsedVisible).toBe(true);
    expect(supported.hasAnyCollapsed).toBe(true);
    expect(supported.hasActiveCollapsed).toBe(true);
  });

  it('lights up hasActiveCollapsed when permission mode is yolo and collapsed into the + menu', () => {
    const state = resolveAddMenuCollapsedState({
      hidePlan: false,
      planEngineSupported: true,
      isPlan: false,
      hidePermission: true,
      permVisible: true,
      permActive: true,
      hideSwarm: false,
      swarmCapable: false,
      swarmOn: false,
      hideRace: false,
      raceActive: false,
      hideGoal: false,
      goalCapable: false,
      goalOn: false,
    });
    expect(state.permCollapsedVisible).toBe(true);
    expect(state.hasAnyCollapsed).toBe(true);
    expect(state.hasActiveCollapsed).toBe(true);
  });
});
