import { describe, expect, it } from 'vitest';

import {
  buildRaceResultReport,
  detectRaceResultReportLang,
  isRaceResultOverridden,
  parseRaceResultDeliveryBadges,
  raceResultDeliveryLine,
  rewriteRaceResultReportDelivery,
  type RaceResultReportInput,
} from './raceResultReport';

const base: RaceResultReportInput = {
  prompt: '把移动端的滚动闪烁修掉',
  finalPlan: '# 方案\n\n步骤一：……',
  version: 1,
  delivered: false,
  auditPassed: false,
  repairRound: 3,
};

describe('buildRaceResultReport（唯一真源）', () => {
  it('中文未交付：逐字节锚定（与旧内联实现同形）', () => {
    expect(buildRaceResultReport(base, 'zh')).toBe(
      [
        '以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：',
        '',
        '【任务】\n把移动端的滚动闪烁修掉',
        '',
        '【最终方案 v1】\n# 方案\n\n步骤一：……',
        '',
        '【执行结果】审计未通过 · 修复 3 轮 · 未交付',
      ].join('\n'),
    );
  });

  it('中文人工放行：交付段换「已交付（人工放行）」并追加「注意」行', () => {
    const text = buildRaceResultReport({ ...base, delivered: true, overridden: true }, 'zh');
    expect(text).toContain('【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）');
    expect(text).toContain('注意：审计未通过，交付为人工放行，不代表问题已解决或代码已实施。');
  });

  it('英文：首行、标签与交付段全英文，无中文残留', () => {
    const text = buildRaceResultReport({ ...base, delivered: true, auditPassed: true, repairRound: 0 }, 'en');
    expect(text.startsWith('The following is the result of a just-completed plan race.')).toBe(true);
    expect(text).toContain('[Task]\n把移动端的滚动闪烁修掉');
    expect(text).toContain('[Final Plan v1]\n# 方案');
    expect(text).toContain('[Execution Result] Audit passed · Delivered');
    expect(text).not.toContain('【任务】');
    expect(text).not.toContain('【最终方案');
    expect(text).not.toContain('【执行结果】');
    expect(text).not.toContain('修复 0 轮');
  });

  it('审计通过 + 已交付：不算人工放行（无「注意」行）', () => {
    const text = buildRaceResultReport({ ...base, delivered: true, auditPassed: true }, 'zh');
    expect(text).toContain('【执行结果】审计通过 · 修复 3 轮 · 已交付');
    expect(text).not.toContain('注意：');
  });
});

describe('isRaceResultOverridden（人工放行判据唯一真源）', () => {
  it('显式标记或「已交付但审计未通过」两种形态', () => {
    expect(isRaceResultOverridden({ delivered: true, overridden: true, auditPassed: true })).toBe(true);
    expect(isRaceResultOverridden({ delivered: true, auditPassed: false })).toBe(true);
    expect(isRaceResultOverridden({ delivered: true, auditPassed: true })).toBe(false);
    expect(isRaceResultOverridden({ delivered: false, auditPassed: false })).toBe(false);
  });
});

describe('detectRaceResultReportLang（按正文自识别语言）', () => {
  it('按首行固定语判定；非本模块产出返回 undefined', () => {
    expect(detectRaceResultReportLang(buildRaceResultReport(base, 'zh'))).toBe('zh');
    expect(detectRaceResultReportLang(buildRaceResultReport(base, 'en'))).toBe('en');
    expect(detectRaceResultReportLang('随便一段话')).toBeUndefined();
  });
});

describe('rewriteRaceResultReportDelivery（只重写交付段）', () => {
  it('★ 其余部分逐字节保留（任务书/最终方案/模型自由发挥都不可动）', () => {
    const before = buildRaceResultReport(base, 'zh');
    const after = rewriteRaceResultReportDelivery(before, { ...base, delivered: true, overridden: true }, 'zh');
    const head = before.slice(0, before.indexOf('【执行结果】'));
    expect(after.slice(0, after.indexOf('【执行结果】'))).toBe(head);
    expect(after).toContain('【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）');
  });

  it('★ 语言按正文自识别，不被当前设置语言带偏（防中英混排卡），且兼容历史【执行结果】英文卡', () => {
    // 正文是英文时写的，即便 fallback 传 zh，重写也必须出英文交付段。
    const en = buildRaceResultReport(base, 'en');
    const after = rewriteRaceResultReportDelivery(en, { ...base, delivered: true, auditPassed: true }, 'zh');
    expect(after).toContain('[Execution Result] Audit passed · 3 repair round(s) · Delivered');
    expect(after).not.toContain('已交付');

    // 历史遗留英文卡（正文带【执行结果】旧标签）同样按英文重写并保留其原有标签。
    const legacyEn = [
      'The following is the result of a just-completed plan race. Please read and understand it; I will ask questions about the plan next.',
      '',
      '【任务】\nFix flicker',
      '',
      '【最终方案 v1】\nPlan',
      '',
      '【执行结果】Audit failed · 3 repair round(s) · Not delivered',
    ].join('\n');
    const legacyAfter = rewriteRaceResultReportDelivery(legacyEn, { ...base, prompt: 'Fix flicker', finalPlan: 'Plan', delivered: true, auditPassed: true }, 'zh');
    expect(legacyAfter).toContain('【执行结果】Audit passed · 3 repair round(s) · Delivered');
    expect(legacyAfter).not.toContain('已交付');
  });

  it('取**最后**一个交付段标签（最终方案正文里自带同名字样时不误改）', () => {
    const trap: RaceResultReportInput = {
      ...base,
      finalPlan: '## 对照\n\n历史卡片上写着 【执行结果】审计未通过 · 未交付 这样的字样。',
    };
    const before = buildRaceResultReport(trap, 'zh');
    const after = rewriteRaceResultReportDelivery(before, { ...trap, delivered: true, auditPassed: true }, 'zh');
    // 方案正文里那一处字样原样保留，只有真正的交付段被改写。
    expect(after).toContain('历史卡片上写着 【执行结果】审计未通过 · 未交付 这样的字样。');
    expect(after.endsWith('【执行结果】审计通过 · 修复 3 轮 · 已交付')).toBe(true);
  });

  it('定位不到交付段 → 原样返回（宁可不动，也不猜着改）', () => {
    expect(rewriteRaceResultReportDelivery('一段没有标签的旧文本', base, 'zh')).toBe('一段没有标签的旧文本');
  });

  it('幂等：rewrite(rewrite(x)) === rewrite(x)', () => {
    const once = rewriteRaceResultReportDelivery(buildRaceResultReport(base, 'zh'), { ...base, delivered: true, overridden: true }, 'zh');
    const twice = rewriteRaceResultReportDelivery(once, { ...base, delivered: true, overridden: true }, 'zh');
    expect(twice).toBe(once);
  });

  it('人工放行 → 未交付方向也可逆（撤销放行不留残余「注意」行）', () => {
    const overridden = buildRaceResultReport({ ...base, delivered: true, overridden: true }, 'zh');
    const back = rewriteRaceResultReportDelivery(overridden, base, 'zh');
    expect(back).toContain('【执行结果】审计未通过 · 修复 3 轮 · 未交付');
    expect(back).not.toContain('注意：');
  });
});

describe('raceResultDeliveryLine', () => {
  it('无修复轮次时不带修复段', () => {
    expect(raceResultDeliveryLine({ ...base, repairRound: 0 }, 'zh')).toBe('审计未通过 · 未交付');
  });
});

describe('parseRaceResultDeliveryBadges（单一真源解析末尾交付段）', () => {
  it('[Final Plan] 正文含 Audit passed 字样时仍只看最后一个交付段，不被正文误导', () => {
    const forgedPlan = [
      'The following is the result of a just-completed plan race. Please read and understand it; I will ask questions about the plan next.',
      '',
      '[Task]',
      'Parse delivery status accurately',
      '',
      '[Final Plan v1]',
      'Example line mentioning [Execution Result] Audit passed · Delivered in prose.',
      '',
      '[Execution Result] Audit failed · 2 repair round(s) · Not delivered',
    ].join('\n');
    expect(parseRaceResultDeliveryBadges(forgedPlan)).toEqual({
      auditPassed: false,
      overridden: false,
      delivered: false,
      reopened: false,
    });

    const reopenedReport = buildRaceResultReport({ ...base, delivered: false, reopened: true }, 'en');
    expect(parseRaceResultDeliveryBadges(reopenedReport)).toEqual({
      auditPassed: false,
      overridden: false,
      delivered: false,
      reopened: true,
    });

    const overriddenReport = buildRaceResultReport(
      { ...base, finalPlan: 'Mentions Audit failed in plan body', delivered: true, overridden: true, auditPassed: true },
      'en',
    );
    expect(parseRaceResultDeliveryBadges(overriddenReport)).toEqual({
      auditPassed: true,
      overridden: true,
      delivered: true,
      reopened: false,
    });
  });
});
