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

import { describe, expect, it } from 'vitest';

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
        if (key in PLACEHOLDER_DIVERGENCE) continue;
        const d = placeholders(desktopValue);
        const m = placeholders(mobileValue as string);
        if (d !== m) drift.push(`${key}: 桌面[${d}] vs 手机[${m}]`);
      }
      // 比对规模守卫：交集应稳定在 400 条量级，骤降说明聚合出了问题
      expect(compared).toBeGreaterThan(350);
      expect(drift).toEqual([]);
    });
  }

  it('已登记的差异都是「真存在且理由未过期」（防 allowlist 变成垃圾场）', () => {
    for (const key of Object.keys(PLACEHOLDER_DIVERGENCE)) {
      expect(mobileZh[key], `${key} 应仍在手机端词典中`).toBeDefined();
      expect(desktop.zh[key], `${key} 应仍在桌面词典中`).toBeDefined();
      expect(
        placeholders(desktop.zh[key]!) === placeholders(mobileZh[key]!),
        `${key} 的两端占位符已一致，应从 allowlist 移除`,
      ).toBe(false);
    }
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
        if (key in ZH_EN_DIVERGENCE) continue;
        const z = placeholders(zhValue);
        const e = placeholders(enValue);
        if (z !== e) drift.push(`${key}: zh[${z}] vs en[${e}]`);
      }
      // 规模守卫：比对基数骤降说明词典聚合出了问题（而不是「恰好没差异」）
      expect(compared).toBeGreaterThan(floor);
      expect(drift).toEqual([]);
    });
  }
});
