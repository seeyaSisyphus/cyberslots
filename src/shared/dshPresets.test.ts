/**
 * `@shared/dshPresets` 展示文案单一真源。
 *
 * 为什么需要这一层：dsh 内置四档（standard/ptc/minimal/cordis）在
 * `agentPresets/list` 的 roster 里**不带 name/description**（见
 * deepseek-harness 的 `packages/bundle/web-app/presets/*.patch.yml`）—— 文案由
 * dsh 客户端包按内置 id 查本地化字典，**不进 roster**，本程序读不到。若 UI 只做
 * `p.label ?? p.id`，胶囊上就会显示裸 id（`ptc` / `cordis`），用户选模式时完全
 * 看不出这两档是什么，而它们的工具面差异极大。
 *
 * 口径必须与 dsh 自家的 `display.ts` 逐条一致：**roster 自带 name/description 的
 * （用户/插件自建 preset）用其自带值、绝不翻译；只有 4 个内置 id 且 roster 未发布
 * name 时用本字典；其余回落 id**。
 */
import { describe, expect, it } from 'vitest';

import { dshPresetDisplay, dshPresetLabel, isBuiltInDshPreset, resolveEffectiveDshPreset } from './dshPresets';

describe('dshPresetDisplay · 内置五档（roster 无 name）走本字典', () => {
  it('五个内置 id 都有中文名与描述，且不是裸 id', () => {
    for (const [id, zhName] of [
      ['standard', '标准模式'],
      ['chat', '聊天模式'],
      ['ptc', 'PTC 模式'],
      ['minimal', '极简模式'],
      ['cordis', '创造模式'],
    ] as const) {
      const d = dshPresetDisplay({ id }, 'zh');
      expect(d.label, `${id} 的中文名`).toBe(zhName);
      expect(d.label).not.toBe(id);
      expect(d.description, `${id} 必须有描述（用户选模式的唯一信息面）`).toBeTruthy();
    }
  });

  it('英文名与 dsh 自家 locales 同词（Standard / Chat mode / PTC / Minimal / Creator）', () => {
    expect(dshPresetDisplay({ id: 'standard' }, 'en').label).toBe('Standard');
    expect(dshPresetDisplay({ id: 'chat' }, 'en').label).toBe('Chat mode');
    expect(dshPresetDisplay({ id: 'ptc' }, 'en').label).toBe('PTC');
    expect(dshPresetDisplay({ id: 'minimal' }, 'en').label).toBe('Minimal');
    expect(dshPresetDisplay({ id: 'cordis' }, 'en').label).toBe('Creator');
  });

  it('描述说清「与标准模式的差异」（不是空话）：chat 不读写文件，ptc 提到批量，minimal 提到只有终端', () => {
    expect(dshPresetDisplay({ id: 'chat' }, 'zh').description).toContain('不读写文件');
    expect(dshPresetDisplay({ id: 'ptc' }, 'zh').description).toContain('批量');
    expect(dshPresetDisplay({ id: 'minimal' }, 'zh').description).toContain('终端');
    expect(dshPresetDisplay({ id: 'cordis' }, 'zh').description).toContain('插件');
  });
});

describe('dshPresetDisplay · 用户自建 preset 用其自带值（绝不翻译）', () => {
  it('自带 label 的项：中英两种语言下都原样返回其 label 与 description', () => {
    const custom = { id: 'my-preset', label: '我的预设', description: '自定义说明' };
    expect(dshPresetDisplay(custom, 'zh')).toEqual({ label: '我的预设', description: '自定义说明' });
    // 切英文**不翻译**用户写的字（那是用户的内容，不是我们的 UI 文案）。
    expect(dshPresetDisplay(custom, 'en')).toEqual({ label: '我的预设', description: '自定义说明' });
  });

  it('自建 preset **不得**被挂上内置文案（即使 id 撞名也不会，因为 label 已给）', () => {
    const d = dshPresetDisplay({ id: 'standard', label: '我的标准' }, 'zh');
    expect(d.label).toBe('我的标准');
    expect(d.description, '自带 label 时不给内置描述 —— 否则自建档会被误标成内置档的说明').toBeUndefined();
  });

  it('label 逐字等于 id 时视为「引擎没给名字」→ 走内置字典', () => {
    // dsh 侧 parseAgentPresets 已把 name===id 归一成 undefined，但手机端镜像/历史
    // 数据可能没归一，故本函数再判一次（多一层不变量）。
    expect(dshPresetLabel({ id: 'ptc', label: 'ptc' }, 'zh')).toBe('PTC 模式');
  });
});

describe('dshPresetDisplay · 未知 id 回落（不编造）', () => {
  it('未知 id 无自带值 → label 回落 id，description 为空（不瞎猜）', () => {
    const d = dshPresetDisplay({ id: 'ghost-preset' }, 'zh');
    expect(d.label).toBe('ghost-preset');
    expect(d.description).toBeUndefined();
  });

  it('未知 id 但带了描述 → 保留其描述', () => {
    expect(dshPresetDisplay({ id: 'ghost', description: '第三方档' }, 'zh')).toEqual({
      label: 'ghost',
      description: '第三方档',
    });
  });
});

describe('isBuiltInDshPreset', () => {
  it('五个内置 id 为真；未知/原型链上的名字为假', () => {
    for (const id of ['standard', 'chat', 'ptc', 'minimal', 'cordis']) expect(isBuiltInDshPreset(id)).toBe(true);
    expect(isBuiltInDshPreset('ghost')).toBe(false);
    // 用 hasOwnProperty 而非 `in`：`in` 会把 'toString' 这类原型链属性判成内置。
    expect(isBuiltInDshPreset('toString')).toBe(false);
  });
});

describe('resolveEffectiveDshPreset · 显示与提交共用的生效值', () => {
  const roster = [{ id: 'standard', isDefault: true }, { id: 'ptc' }, { id: 'minimal' }];

  it('未配置 → roster 的 isDefault', () => {
    expect(resolveEffectiveDshPreset(roster, undefined)).toBe('standard');
  });

  it('未配置且 roster 无 isDefault → 首项', () => {
    expect(resolveEffectiveDshPreset([{ id: 'ptc' }, { id: 'minimal' }], undefined)).toBe('ptc');
  });

  it('用户手选（configured 在 roster 内）恒优先，即使另一项是 isDefault', () => {
    // 「目录后到不覆盖手选」的核心：解析只读 roster 与 configured，不读「谁是默认」。
    expect(resolveEffectiveDshPreset(roster, 'minimal')).toBe('minimal');
    expect(resolveEffectiveDshPreset(roster, 'ptc')).toBe('ptc');
  });

  it('设置默认与 roster 不一致：configured 不在 roster → 落回 roster 默认（不撒谎显示失效值）', () => {
    // 设置 engineDefaults.dsh.agentPreset = 'cordis'，但 roster 只有 standard/ptc/minimal。
    expect(resolveEffectiveDshPreset(roster, 'cordis')).toBe('standard');
  });

  it('roster 为空 / 未到 / 拉取失败 → undefined（绝不返回失效 configured，也不编造）', () => {
    expect(resolveEffectiveDshPreset([], 'minimal')).toBeUndefined();
    expect(resolveEffectiveDshPreset(undefined, 'minimal')).toBeUndefined();
    expect(resolveEffectiveDshPreset(null, undefined)).toBeUndefined();
  });

  it('空串 configured 等同未配置', () => {
    expect(resolveEffectiveDshPreset(roster, '')).toBe('standard');
  });
});
