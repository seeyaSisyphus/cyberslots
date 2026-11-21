/**
 * i18n 双端 parity —— 共享 key 的**占位符集合**必须一致。
 *
 * 为什么只钉占位符、不钉文案：手机端文案按 AGENTS.md 25（中英文纯净分流、紧凑排版）
 * 有意与桌面不同措辞（如 worktreeMergeTitle 桌面「合并回主分支」/ 手机「隔离区合流」），
 * 强行统一是错的；但**占位符丢失**没有正当理由 —— 它让句子静默少一截，且不报错。
 *
 * 已实证的缺陷：`worktreeMergeApply` 桌面 `合并回 {base}` / 手机 `合并回主分支`
 * （调用点还不传参）→ 基线为 develop 等分支时，手机端按钮**谎报**目标分支；
 * `cronLastRun`、`searchMatchesCount` 亦属同类（后者的数字由调用点单独渲染，属刻意分工）。
 *
 * 桌面词典按 domain 拆 14 个文件，这里 glob 聚合；手机端是扁平单文件。
 */

import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { sharedI18nEn, sharedI18nZh } from '../src/shared/i18n/index';
import { MOBILE_COPY_OVERRIDES, type MobileCopyOverrideEntry } from '../mobile/src/i18n/overrides';
import { zh as mobileZh } from '../mobile/src/i18n/zh';
import { en as mobileEn } from '../mobile/src/i18n/en';

type Dict = Record<string, string>;
const modules = import.meta.glob('../src/renderer/src/i18n/domains/*.ts', { eager: true }) as Record<
  string,
  { zh?: Dict; en?: Dict }
>;

const desktop: { zh: Dict; en: Dict } = { zh: {}, en: {} };
for (const mod of Object.values(modules)) {
  Object.assign(desktop.zh, mod.zh ?? {});
  Object.assign(desktop.en, mod.en ?? {});
}

/** 占位符集合（排序后拼串，便于比较）。 */
function placeholders(s: string): string {
  return [...s.matchAll(/\{(\w+)\}/g)]
    .map((m) => m[1]!)
    .sort()
    .join(',');
}

/**
 * 已登记的「占位符刻意不同」——每条必须说明两端的信息分工，不是缺陷。
 * 新增条目请先确认「少占位符的那端确实由调用点或邻近字段补齐」。
 */
const PLACEHOLDER_DIVERGENCE: Record<string, string> = {
  searchMatchesCount: '手机端数字由调用点单独渲染（独立等宽数字 span），字符串只承载单位词',
  archivedCleanupRun: '手机端按钮需展示计数，桌面端在单会话行内不需',
  archivedClearAllConfirmTitle: '计数分工：手机端放正文（避免标题过长），桌面端放标题',
  archivedClearAllConfirmBody: '与上条互补（计数在手机端落正文、桌面端落标题）',
};

export function stalePlaceholderDivergences(
  desktop: { zh: Dict; en: Dict },
  mobile: { zh: Dict; en: Dict },
  keys: readonly string[],
): string[] {
  const stale: string[] = [];
  for (const key of keys) {
    for (const lang of ['zh', 'en'] as const) {
      const desktopValue = desktop[lang][key];
      const mobileValue = mobile[lang][key];
      if (desktopValue === undefined || mobileValue === undefined) {
        stale.push(`${key}:${lang} 词典缺 key，allowlist 已失效`);
      } else if (placeholders(desktopValue) === placeholders(mobileValue)) {
        stale.push(`${key}:${lang} 两端占位符已一致，应移除 allowlist`);
      }
    }
  }
  return stale;
}

describe('i18n 双端 parity —— 共享 key 的占位符一致性', () => {
  it('桌面 domain 聚合应非空（防止 glob 路径写错导致假绿）', () => {
    expect(Object.keys(desktop.zh).length).toBeGreaterThan(2000);
    expect(Object.keys(desktop.en).length).toBeGreaterThan(2000);
  });

  for (const lang of ['zh', 'en'] as const) {
    it(`${lang}：共享 key 的占位符集合一致（除非已在 PLACEHOLDER_DIVERGENCE 登记）`, () => {
      const mobile = lang === 'zh' ? mobileZh : mobileEn;
      const drift: string[] = [];
      let compared = 0;
      for (const [key, mobileValue] of Object.entries(mobile)) {
        const desktopValue = desktop[lang][key];
        if (desktopValue === undefined) continue; // 手机端专有 key 不比对
        compared += 1;
        if (Object.hasOwn(PLACEHOLDER_DIVERGENCE, key)) continue;
        const d = placeholders(desktopValue);
        const m = placeholders(mobileValue as string);
        if (d !== m) drift.push(`${key}: 桌面[${d}] vs 手机[${m}]`);
      }
      // 比对规模守卫：交集应稳定在 400 条量级，骤降说明聚合出了问题
      expect(compared).toBeGreaterThan(350);
      expect(drift).toEqual([]);
    });
  }

  it('已登记的差异都是「真存在且理由未过期」（中英双检，防 allowlist 变成垃圾场）', () => {
    expect(
      stalePlaceholderDivergences(
        desktop,
        { zh: mobileZh as Dict, en: mobileEn as Dict },
        Object.keys(PLACEHOLDER_DIVERGENCE),
      ),
    ).toEqual([]);
  });

  it('反例自检：zh 或 en 任一侧占位符已一致 / key 消失都必须报过期', () => {
    const d = { zh: { foo: '桌面 {n}', bar: '桌面 {n}' }, en: { foo: 'Desktop {n}', bar: 'Desktop {n}' } };
    const m = { zh: { foo: '手机', bar: '手机 {n}' }, en: { foo: 'Mobile', bar: 'Mobile {n}' } };
    expect(stalePlaceholderDivergences(d, m, ['foo'])).toEqual([]);
    expect(stalePlaceholderDivergences(d, m, ['bar']).some((v) => v.includes('bar:zh'))).toBe(true);
    expect(
      stalePlaceholderDivergences(d, { zh: m.zh, en: { foo: 'Mobile {n}', bar: 'Mobile {n}' } }, ['foo']).some((v) =>
        v.includes('foo:en'),
      ),
    ).toBe(true);
    expect(stalePlaceholderDivergences(d, m, ['missing'])).toHaveLength(2);
  });
});

/**
 * 端内 parity：同一端里 zh 与 en 的占位符必须一致。
 *
 * 上面那条只管**端间**（桌面 zh ↔ 手机 zh），管不到「桌面 zh 写了 `合并回 {base}`、
 * 桌面 en 漏了 `{base}`」—— 两侧都是 string，类型系统不会报，端间也照不出来，
 * 结果只是英文界面静默少一截内容。
 */
const ZH_EN_DIVERGENCE: Record<string, string> = {};

describe('i18n 端内 parity —— zh 与 en 的占位符一致性', () => {
  const ends: Array<[string, { zh: Dict; en: Dict }, number]> = [
    ['桌面', desktop, 2000],
    ['手机', { zh: mobileZh as Dict, en: mobileEn as Dict }, 350],
  ];
  for (const [label, dict, floor] of ends) {
    it(`${label}：同一 key 的 zh/en 占位符集合一致`, () => {
      const drift: string[] = [];
      let compared = 0;
      for (const [key, zhValue] of Object.entries(dict.zh)) {
        const enValue = dict.en[key];
        if (enValue === undefined) continue;
        compared += 1;
        if (Object.hasOwn(ZH_EN_DIVERGENCE, key)) continue;
        const z = placeholders(zhValue);
        const e = placeholders(enValue);
        if (z !== e) drift.push(`${key}: zh[${z}] vs en[${e}]`);
      }
      // 规模守卫：比对基数骤降说明词典聚合出了问题（而不是「恰好没差异」）
      expect(compared).toBeGreaterThan(floor);
      expect(drift).toEqual([]);
    });
  }

  it('ZH_EN_DIVERGENCE 登记项必须仍真实分叉，禁止永久豁免腐烂', () => {
    for (const key of Object.keys(ZH_EN_DIVERGENCE)) {
      for (const [, dict] of ends) {
        expect(dict.zh[key], `${key} 应仍在 zh 词典`).toBeDefined();
        expect(dict.en[key], `${key} 应仍在 en 词典`).toBeDefined();
        expect(placeholders(dict.zh[key]!) === placeholders(dict.en[key]!), `${key} 的 zh/en 占位符已一致，应移除豁免`).toBe(false);
      }
    }
  });
});

/**
 * 端间同词：**同一个 UI 对象**在两端用了不同 key 时，文案必须逐字一致。
 *
 * 上面的占位符 parity 只管「别把 `{n}` 弄丢」，管不到「两端对同一条行条说两句话」——
 * 手机端文件变更行条（`changesPillCount`）曾写「N 个文件改动 / N files modified」，
 * 桌面同一槽位（`wsChangesCount`）是「N 个文件变更 / N file change(s)」：同一个输入框
 * 上方位置，看起来像两个功能。文案措辞本可两端不同（见文件头），但**同一对象不行**。
 *
 * 登记规则：可登记两端异名的同一 UI 对象，也可登记已进入共享基座的 canonical key，
 * 防止某端绕开基座单边改词；合理的窄屏分叉仍必须走 MOBILE_COPY_OVERRIDES，不在此强钉。
 */
const SAME_COPY_PAIRS: Array<[desktopKey: string, mobileKey: string, why: string]> = [
  ['wsChangesCount', 'wsChangesCount', '输入框上方文件变更行条（桌面 ChangesBar / 手机 ChangesStatusPill）'],
  ['worktreeBarConflict', 'worktreeBarConflict', '合流冲突状态（桌面 WorktreeMergeBar / 手机 WorktreeMergePill）'],
];

describe('i18n 双端同词 —— 同一 UI 对象的文案逐字一致', () => {
  for (const [desktopKey, mobileKey, why] of SAME_COPY_PAIRS) {
    for (const lang of ['zh', 'en'] as const) {
      it(`${lang}：${why}`, () => {
        const desktopValue = desktop[lang][desktopKey];
        const mobile = (lang === 'zh' ? mobileZh : mobileEn) as Dict;
        const mobileValue = mobile[mobileKey];
        expect(desktopValue, `桌面端缺 ${desktopKey}`).toBeDefined();
        expect(mobileValue, `手机端缺 ${mobileKey}`).toBeDefined();
        expect(
          mobileValue,
          `两端同一 UI 对象却说两种话（${why}：桌面 ${desktopKey} / 手机 ${mobileKey}）`,
        ).toBe(desktopValue);
      });
    }
  }
});

const VALID_OVERRIDE_REASONS = new Set(['compact', 'touch', 'platform']);

/** 校验 override 登记表合法性（可配合反例自检）。 */
export function validateMobileOverrides(
  overrides: Record<string, { reason: string; note: string; zh?: string; en?: string } | undefined>,
  baseZh: Dict,
  baseEn: Dict,
): string[] {
  const errors: string[] = [];
  for (const [key, entry] of Object.entries(overrides)) {
    if (!entry) continue;
    if (!Object.hasOwn(baseZh, key) || !Object.hasOwn(baseEn, key)) {
      errors.push(`${key}: 不存在于共享基座 @shared/i18n，禁止伪装成 override`);
      continue;
    }
    if (!VALID_OVERRIDE_REASONS.has(entry.reason)) {
      errors.push(`${key}: reason 必须是 compact | touch | platform`);
    }
    if (typeof entry.note !== 'string' || entry.note.trim().length === 0) {
      errors.push(`${key}: 必须填写非空分叉理由 note`);
    }
    if (entry.zh === undefined && entry.en === undefined) {
      errors.push(`${key}: zh 与 en 至少需提供一端差异`);
    }
    if (entry.zh !== undefined && entry.zh === baseZh[key]) {
      errors.push(`${key}: zh 与共享基座完全相同，属冗余 override，应删掉 zh 字段`);
    }
    if (entry.en !== undefined && entry.en === baseEn[key]) {
      errors.push(`${key}: en 与共享基座完全相同，属冗余 override，应删掉 en 字段`);
    }
    if (entry.zh !== undefined && placeholders(entry.zh) !== placeholders(baseZh[key]!)) {
      errors.push(`${key}: zh override 占位符 [${placeholders(entry.zh)}] 与共享基座 [${placeholders(baseZh[key]!)}] 不一致`);
    }
    if (entry.en !== undefined && placeholders(entry.en) !== placeholders(baseEn[key]!)) {
      errors.push(`${key}: en override 占位符 [${placeholders(entry.en)}] 与共享基座 [${placeholders(baseEn[key]!)}] 不一致`);
    }
  }
  return errors;
}

/** AST 扫描手机本地词典对象，禁止静默覆写任何共享基座 key。 */
export function findSilentMobileOverrides(src: string, fileName: string, sharedKeys: Set<string>): string[] {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const name = node.name;
      const key = ts.isIdentifier(name) || ts.isStringLiteral(name)
        ? name.text
        : ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)
          ? name.expression.text
          : null;
      if (key && sharedKeys.has(key)) hits.push(key);
    } else if (ts.isShorthandPropertyAssignment(node) && sharedKeys.has(node.name.text)) {
      hits.push(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe('i18n 共享基座与 MOBILE_COPY_OVERRIDES 反垃圾守卫（契约 206）', () => {
  it('共享基座 zh/en 键集一致、非空且占位符对齐', () => {
    const zhKeys = Object.keys(sharedI18nZh).sort();
    const enKeys = Object.keys(sharedI18nEn).sort();
    expect(zhKeys.length).toBeGreaterThan(200);
    expect(enKeys).toEqual(zhKeys);
    const drift: string[] = [];
    for (const k of zhKeys) {
      const z = placeholders((sharedI18nZh as Dict)[k]!);
      const e = placeholders((sharedI18nEn as Dict)[k]!);
      if (z !== e) drift.push(`${k}: zh[${z}] vs en[${e}]`);
    }
    expect(drift).toEqual([]);
  });

  it('桌面端与手机端完整保留全部共享基座 key，且未登记 override 时与基座逐字相同', () => {
    const overrides = MOBILE_COPY_OVERRIDES as Record<string, MobileCopyOverrideEntry | undefined>;
    for (const k of Object.keys(sharedI18nZh)) {
      const baseZh = (sharedI18nZh as Dict)[k]!;
      const baseEn = (sharedI18nEn as Dict)[k]!;
      expect(desktop.zh[k], `桌面 zh 缺失共享 key ${k}`).toBe(baseZh);
      expect(desktop.en[k], `桌面 en 缺失共享 key ${k}`).toBe(baseEn);
      const expectedMobZh = overrides[k]?.zh ?? baseZh;
      const expectedMobEn = overrides[k]?.en ?? baseEn;
      expect((mobileZh as Dict)[k], `手机 zh 共享 key ${k} 偏离基座或未走 MOBILE_COPY_OVERRIDES`).toBe(expectedMobZh);
      expect((mobileEn as Dict)[k], `手机 en 共享 key ${k} 偏离基座或未走 MOBILE_COPY_OVERRIDES`).toBe(expectedMobEn);
    }
  });

  it('MOBILE_COPY_OVERRIDES 全部条目合法且无冗余同文覆写', () => {
    const errors = validateMobileOverrides(
      MOBILE_COPY_OVERRIDES as Record<string, MobileCopyOverrideEntry | undefined>,
      sharedI18nZh as Dict,
      sharedI18nEn as Dict,
    );
    expect(errors).toEqual([]);
  });

  it('手机端 zh.ts / en.ts 本地字典零静默覆写共享 key', () => {
    const sharedSet = new Set(Object.keys(sharedI18nZh));
    expect(
      findSilentMobileOverrides(readFileSync('mobile/src/i18n/zh.ts', 'utf8'), 'mobile/src/i18n/zh.ts', sharedSet),
    ).toEqual([]);
    expect(
      findSilentMobileOverrides(readFileSync('mobile/src/i18n/en.ts', 'utf8'), 'mobile/src/i18n/en.ts', sharedSet),
    ).toEqual([]);
  });

  it('反例自检：非法理由 / 空覆写 / 冗余同文 / 缺占位符 / 静默覆写必红（契约 203）', () => {
    const baseZh = { foo: '你好 {n}' };
    const baseEn = { foo: 'Hi {n}' };
    const cases: Array<Record<string, { reason: string; note: string; zh?: string; en?: string }>> = [
      { unknownKey: { reason: 'compact', note: 'x', zh: 'y' } },
      { foo: { reason: 'bogus', note: 'x', zh: '改了 {n}' } },
      { foo: { reason: 'compact', note: 'x' } },
      { foo: { reason: 'compact', note: '   ', zh: '改了 {n}' } },
      { foo: { reason: 'compact', note: 'x', zh: '你好 {n}' } },
      { foo: { reason: 'compact', note: 'x', en: 'Hi {n}' } },
      { foo: { reason: 'compact', note: 'x', zh: '缺占位符' } },
      { foo: { reason: 'compact', note: 'x', en: 'Missing placeholder' } },
    ];
    for (const fixture of cases) {
      expect(validateMobileOverrides(fixture, baseZh, baseEn), JSON.stringify(fixture)).not.toEqual([]);
    }
    expect(findSilentMobileOverrides("const mobileOnlyZh = { foo: '偷改' };", 'zh.ts', new Set(['foo']))).toEqual(['foo']);
    expect(findSilentMobileOverrides("const foo = '偷改'; const mobileOnlyZh = { foo };", 'zh.ts', new Set(['foo']))).toEqual(['foo']);
    expect(findSilentMobileOverrides("const mobileOnlyZh = { ['foo']: '偷改' };", 'zh.ts', new Set(['foo']))).toEqual(['foo']);
    expect(findSilentMobileOverrides("const mobileOnlyZh = { bar: '合法' };", 'zh.ts', new Set(['foo']))).toEqual([]);
  });
});
