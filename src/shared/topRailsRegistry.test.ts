import { describe, expect, it } from 'vitest';
import {
  buildDesktopRailSlots,
  buildMobileRailSlots,
  DESKTOP_TOP_RAIL_ORDER,
  MOBILE_TOP_RAIL_ORDER,
  TOP_RAIL_TIERS,
  type DesktopTopRailId,
  type MobileTopRailId,
} from './topRailsRegistry';

describe('topRailsRegistry (契约 80 / 492)', () => {
  it('桌面端 13 个插槽严格遵循契约 80 相对垂直顺序', () => {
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
      'shadow',
      'ctx',
      'changes',
      'goal',
    ]);
  });

  it('移动端 15 个插槽严格遵循契约 80 相对垂直顺序', () => {
    expect(MOBILE_TOP_RAIL_ORDER).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'goal',
      'live',
      'tower',
      'swarm',
      'shadow',
      'ctx',
      'changes',
      'interrupted',
    ]);
  });

  it('9 级 tier 覆盖全部双端插槽 ID 无遗漏', () => {
    const covered = new Set(TOP_RAIL_TIERS.flatMap((t) => t.slots));
    for (const id of DESKTOP_TOP_RAIL_ORDER) expect(covered.has(id)).toBe(true);
    for (const id of MOBILE_TOP_RAIL_ORDER) expect(covered.has(id)).toBe(true);
  });

  it('buildDesktopRailSlots 无论输入对象键顺序如何，输出永远固定为 DESKTOP_TOP_RAIL_ORDER 且精确派生 active', () => {
    // Deliberately provide keys in reversed order
    const input = {} as Record<DesktopTopRailId, string | false | null>;
    for (const id of [...DESKTOP_TOP_RAIL_ORDER].reverse()) {
      input[id] = id === 'merge' || id === 'goal' ? `<${id}/>` : false;
    }
    const slots = buildDesktopRailSlots(input);
    expect(slots.map((s) => s.id)).toEqual([...DESKTOP_TOP_RAIL_ORDER]);
    expect(slots.filter((s) => s.active).map((s) => s.id)).toEqual(['merge', 'goal']);
    expect(slots.find((s) => s.id === 'merge')?.render(false)).toBe('<merge/>');
    expect(slots.find((s) => s.id === 'cron')?.render(true)).toBeNull();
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
  });
});
