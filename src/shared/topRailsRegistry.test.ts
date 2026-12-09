import { describe, expect, it } from 'vitest';
import {
  buildDesktopRailSlots,
  buildMobileRailSlots,
  DESKTOP_TOP_RAIL_ORDER,
  MOBILE_TOP_RAIL_ORDER,
  TOP_RAIL_SPECS,
  TOP_RAIL_TIERS,
  type DesktopTopRailId,
  type MobileTopRailId,
} from './topRailsRegistry';

describe('topRailsRegistry (契约 80 / 492)', () => {
  it('桌面端 14 个插槽严格遵循契约 80 相对垂直顺序', () => {
    expect(DESKTOP_TOP_RAIL_ORDER).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'tower',
      'swarm',
      'sessionLink',
      'shadow',
      'ctx',
      'changes',
      'goal',
    ]);
  });

  it('移动端 16 个插槽严格遵循契约 80 相对垂直顺序', () => {
    expect(MOBILE_TOP_RAIL_ORDER).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'tower',
      'swarm',
      'sessionLink',
      'shadow',
      'ctx',
      'changes',
      'goal',
      'live',
      'interrupted',
    ]);
  });

  it('9 级 tier 精确覆盖全部双端插槽 ID：无遗漏、无重复、无幽灵 ID', () => {
    const flat = TOP_RAIL_TIERS.flatMap((t) => t.slots);
    expect(TOP_RAIL_TIERS.map((t) => t.tier)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const covered = new Set(flat);
    const allIds = new Set([...DESKTOP_TOP_RAIL_ORDER, ...MOBILE_TOP_RAIL_ORDER]);
    expect(flat.length).toBe(covered.size);
    expect(covered).toEqual(allIds);
  });

  it('双端数组下标对应的 tier 单调不降：渲染顺序与元数据不再分叉', () => {
    const tierById = new Map(TOP_RAIL_TIERS.flatMap((group) => group.slots.map((id) => [id, group.tier] as const)));
    for (const order of [DESKTOP_TOP_RAIL_ORDER, MOBILE_TOP_RAIL_ORDER]) {
      const tiers = order.map((id) => tierById.get(id));
      expect(tiers.every((tier) => tier !== undefined)).toBe(true);
      expect([...tiers].sort((a, b) => a! - b!)).toEqual(tiers);
    }
  });

  it('buildDesktopRailSlots 无论输入对象键顺序如何，输出永远固定为 DESKTOP_TOP_RAIL_ORDER 且精确派生 active', () => {
    // Deliberately provide keys in reversed order
    const input = {} as Record<DesktopTopRailId, string | false | null | undefined>;
    for (const id of [...DESKTOP_TOP_RAIL_ORDER].reverse()) {
      input[id] = id === 'merge' || id === 'goal' ? `<${id}/>` : id === 'cron' ? null : id === 'queue' ? undefined : false;
    }
    const slots = buildDesktopRailSlots(input);
    expect(slots.map((s) => s.id)).toEqual([...DESKTOP_TOP_RAIL_ORDER]);
    expect(slots.filter((s) => s.active).map((s) => s.id)).toEqual(['merge', 'goal']);
    expect(slots.find((s) => s.id === 'merge')?.render(false)).toBe('<merge/>');
    expect(slots.find((s) => s.id === 'cron')?.render(true)).toBeNull();
    expect(slots.find((s) => s.id === 'queue')?.render(false)).toBeNull();
  });

  it('buildMobileRailSlots 无论输入键顺序如何，输出永远固定为 MOBILE_TOP_RAIL_ORDER 并透传 separator', () => {
    const input = {} as Record<MobileTopRailId, { active: boolean; render: (sep: boolean) => string }>;
    for (const id of [...MOBILE_TOP_RAIL_ORDER].reverse()) {
      input[id] = {
        active: id === 'cron' || id === 'interrupted',
        render: (sep) => `${id}:${sep ? 'sep' : 'nosep'}`,
      };
    }
    const slots = buildMobileRailSlots(input);
    expect(slots.map((s) => s.id)).toEqual([...MOBILE_TOP_RAIL_ORDER]);
    expect(slots.filter((s) => s.active).map((s) => s.id)).toEqual(['cron', 'interrupted']);
    expect(slots.find((s) => s.id === 'interrupted')?.render(true)).toBe('interrupted:sep');
    expect(slots.find((s) => s.id === 'interrupted')?.render(false)).toBe('interrupted:nosep');
  });

  it('TOP_RAIL_SPECS 完整覆盖双端全部插槽且层级与图标分叉均有显式声明', () => {
    const desktopIds = new Set<string>(DESKTOP_TOP_RAIL_ORDER);
    const mobileIds = new Set<string>(MOBILE_TOP_RAIL_ORDER);
    const allIds = new Set([...desktopIds, ...mobileIds]);
    expect(new Set(Object.keys(TOP_RAIL_SPECS))).toEqual(allIds);

    const tierBySlot = new Map<string, number>();
    for (const group of TOP_RAIL_TIERS) {
      for (const id of group.slots) tierBySlot.set(id, group.tier);
    }

    for (const id of allIds) {
      const spec = TOP_RAIL_SPECS[id as keyof typeof TOP_RAIL_SPECS];
      expect(spec.id).toBe(id);
      expect(spec.tier).toBe(tierBySlot.get(id));
      expect(!!spec.desktop).toBe(desktopIds.has(id));
      expect(!!spec.mobile).toBe(mobileIds.has(id));
      if (spec.desktop && spec.mobile) {
        if (spec.desktop.icon !== spec.mobile.icon) {
          expect((spec.mobile.divergenceNote ?? spec.desktop.divergenceNote ?? '').trim().length).toBeGreaterThan(0);
        }
      } else {
        const solo = spec.mobile ?? spec.desktop;
        expect((solo?.divergenceNote ?? '').trim().length).toBeGreaterThan(0);
      }
    }
  });
});
