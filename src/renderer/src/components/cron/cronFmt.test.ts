/**
 * cronFmt 单测 —— 可视化 cron ⇄ 5 段表达式（可多个时间点）互转、人话
 * 描述、本地校验。纯函数，node 环境即可跑（不依赖 window / react）。
 *
 * 被测真源是 `@shared/cronFmt`（双端共用）；本文件留在原目录沿用历史命名，
 * 断言的 zh/en 双语分支即「手机端此前恒中文」缺陷的回归护栏。
 */

import { describe, expect, it, test } from 'vitest';

import {
  cronFromState,
  cronsFromState,
  cronTaskHasNoSchedule,
  describeCron,
  describeCrons,
  describeOnce,
  describeState,
  DEFAULT_SCHEDULE,
  parseCronToState,
  parseCronsToState,
  sortUniqTimes,
  validateCronExpr,
  type ScheduleBuilderState,
} from '@shared/cronFmt';

const state = (p: Partial<ScheduleBuilderState>): ScheduleBuilderState => ({ ...DEFAULT_SCHEDULE, ...p });

describe('cronsFromState — 预设行为单位是 cron 列表（多时间点）', () => {
  it('每天单点', () => {
    expect(cronsFromState(state({ preset: 'daily', times: ['09:30'] }))).toEqual(['30 9 * * *']);
  });
  it('每天多点 → 各时间点独立成 cron', () => {
    expect(cronsFromState(state({ preset: 'daily', times: ['09:00', '14:30', '09:00'] }))).toEqual([
      '0 9 * * *',
      '30 14 * * *',
    ]);
  });
  it('工作日（一~五）', () => {
    expect(cronsFromState(state({ preset: 'weekday', times: ['08:00'] }))).toEqual(['0 8 * * 1-5']);
  });
  it('每周多选（周日=0，7 归一为 0）', () => {
    expect(cronsFromState(state({ preset: 'weekly', weekdays: [0, 7, 3], times: ['09:00'] }))).toEqual(['0 9 * * 0,3']);
  });
  it('每月', () => {
    expect(cronsFromState(state({ preset: 'monthly', dayOfMonth: 15, times: ['06:00'] }))).toEqual(['0 6 15 * *']);
  });
  it('每小时第 M 分', () => {
    expect(cronsFromState(state({ preset: 'hourly', minuteOfHour: 5 }))).toEqual(['5 * * * *']);
  });
  it('每 N 分钟', () => {
    expect(cronsFromState(state({ preset: 'interval', intervalMin: 30 }))).toEqual(['*/30 * * * *']);
  });
  it('自定义多行原文（去空行透传），全空回落每天 09:00', () => {
    expect(cronsFromState(state({ preset: 'custom', customRaw: '1 2 3 * *\n0 18 * * *' }))).toEqual(['1 2 3 * *', '0 18 * * *']);
    expect(cronsFromState(state({ preset: 'custom', customRaw: '\n  \n' }))).toEqual(['0 9 * * *']);
  });
  it('cronFromState 取列表首个（后向兼容别名）', () => {
    expect(cronFromState(state({ preset: 'daily', times: ['09:00', '18:00'] }))).toBe('0 9 * * *');
  });
});

describe('parseCronsToState — cron 列表 → 预设（含多时间点合并 / 旧任务回填）', () => {
  it('单表达式互转闭环', () => {
    for (const expr of ['30 9 * * *', '0 8 * * 1-5', '0 9 * * 0,3', '0 6 15 * *', '5 * * * *', '*/30 * * * *']) {
      const s = parseCronsToState([expr]);
      expect(cronsFromState(s)).toEqual([expr]);
    }
  });
  it('同一天模板的多个时间点合并回可视化多时间点态', () => {
    const s = parseCronsToState(['0 9 * * *', '30 14 * * *']);
    expect(s.preset).toBe('daily');
    expect(s.times).toEqual(['09:00', '14:30']);
  });
  it('合并后 serialize 闭环（多时间点 ⇄ 多 cron）', () => {
    const s = parseCronsToState(['30 8 * * 1-5', '0 18 * * 1-5']);
    expect(s.preset).toBe('weekday');
    expect(s.times).toEqual(['08:30', '18:00']);
    expect(cronsFromState(s)).toEqual(['30 8 * * 1-5', '0 18 * * 1-5']);
  });
  it('混合模板（不同天/不同预设）落 custom 多行', () => {
    const s = parseCronsToState(['0 9 * * *', '0 9 * * 1-5']);
    expect(s.preset).toBe('custom');
    expect(s.customRaw.split('\n')).toEqual(['0 9 * * *', '0 9 * * 1-5']);
  });
  it('每周带 7（周日）归一为 0', () => {
    const s = parseCronsToState(['0 9 * * 7,1']);
    expect(s.preset).toBe('weekly');
    expect(s.weekdays).toEqual([0, 1]);
  });
  it('无法识别的表达式落 custom（保留原文）', () => {
    const s = parseCronsToState(['*/10 9-17 * * *']);
    expect(s.preset).toBe('custom');
    expect(s.customRaw).toBe('*/10 9-17 * * *');
  });
  it('非 5 段输入落 custom；空列表落 custom 空原文', () => {
    expect(parseCronsToState(['not-a-cron']).preset).toBe('custom');
    expect(parseCronsToState(['']).preset).toBe('custom');
    expect(parseCronsToState([]).preset).toBe('custom');
  });
});

describe('describeCron / describeCrons / describeState — 人话摘要', () => {
  it('zh 单点摘要', () => {
    expect(describeCron('0 9 * * *', 'zh')).toBe('每天 09:00');
    expect(describeCron('30 8 * * 1-5', 'zh')).toBe('每工作日（一~五）08:30');
    expect(describeCron('0 9 * * 1,3', 'zh')).toBe('每周 周一、周三 09:00');
    expect(describeCron('0 6 15 * *', 'zh')).toBe('每月 15 日 06:00');
    expect(describeCron('5 * * * *', 'zh')).toBe('每小时第 5 分');
    expect(describeCron('*/30 * * * *', 'zh')).toBe('每 30 分钟');
  });
  it('en 摘要', () => {
    expect(describeCron('0 9 * * 1-5', 'en')).toBe('Weekdays (Mon–Fri) at 09:00');
    expect(describeCron('*/30 * * * *', 'en')).toBe('Every 30 minutes');
  });
  it('多时间点合并摘要用顿号/逗号连接', () => {
    expect(describeCrons(['0 9 * * *', '30 14 * * *'], 'zh')).toBe('每天 09:00、14:30');
    expect(describeCrons(['0 9 * * 1-5', '0 18 * * 1-5'], 'en')).toBe('Weekdays (Mon–Fri) at 09:00, 18:00');
  });
  it('混合模板摘要回退原文（; 连接）', () => {
    expect(describeCrons(['0 9 * * *', '0 9 * * 1-5'], 'zh')).toBe('0 9 * * *；0 9 * * 1-5');
  });
  it('复杂表达式回退原文', () => {
    expect(describeCron('*/10 9-17 * * *', 'zh')).toBe('*/10 9-17 * * *');
  });
  it('describeState 与 describeCrons 一致', () => {
    const s = parseCronsToState(['0 12 * * *']);
    expect(describeState(s, 'en')).toBe('Every day at 12:00');
  });
});

describe('sortUniqTimes — 时间点去重升序', () => {
  it('规范化为 HH:MM 后排序去重', () => {
    expect(sortUniqTimes(['9:30', '18:00', '09:30', '9:05'])).toEqual(['09:05', '09:30', '18:00']);
  });
});

describe('validateCronExpr — 本地校验镜像', () => {
  it('合法表达式', () => {
    expect(validateCronExpr('0 9 * * 1-5')).toBe(true);
    expect(validateCronExpr('*/15 9-17 * * *')).toBe(true);
    expect(validateCronExpr('5,35 8,18 * * 0,6')).toBe(true);
  });
  it('非法表达式', () => {
    expect(validateCronExpr('0 9 * *')).toBe(false); // 4 段
    expect(validateCronExpr('0 25 * * *')).toBe(false); // 小时越界
    expect(validateCronExpr('a b c d e')).toBe(false);
    expect(validateCronExpr('60 0 * * *')).toBe(false); // 分越界
  });
});

test('parseCronToState 后向兼容别名', () => {
  const s = parseCronToState('30 9 * * *');
  expect(s.preset).toBe('daily');
  expect(s.times).toEqual(['09:30']);
});

describe('describeOnce — 一次性任务人话摘要', () => {
  // 固定 now：2026-08-13（周四）10:00 本地时间。
  const now = new Date(2026, 7, 13, 10, 0).getTime();
  const at = (y: number, mo: number, d: number, h: number, mi: number): number => new Date(y, mo - 1, d, h, mi).getTime();

  it('今天 / 明天（zh）', () => {
    expect(describeOnce(at(2026, 8, 13, 15, 0), 'zh', now)).toBe('一次性 · 今天 15:00');
    expect(describeOnce(at(2026, 8, 14, 9, 5), 'zh', now)).toBe('一次性 · 明天 09:05');
  });
  it('同年其他日期带星期（zh）', () => {
    expect(describeOnce(at(2026, 8, 16, 9, 0), 'zh', now)).toBe('一次性 · 8月16日（周日） 09:00');
  });
  it('跨年份补全年份（zh）', () => {
    expect(describeOnce(at(2027, 1, 2, 9, 0), 'zh', now)).toBe('一次性 · 2027年1月2日 09:00');
  });
  it('en 变体', () => {
    expect(describeOnce(at(2026, 8, 13, 15, 0), 'en', now)).toBe('Once · today 15:00');
    expect(describeOnce(at(2026, 8, 14, 9, 5), 'en', now)).toBe('Once · tomorrow 09:05');
    expect(describeOnce(at(2026, 8, 16, 9, 0), 'en', now)).toBe('Once · Aug 16 (Sun) 09:00');
    expect(describeOnce(at(2027, 1, 2, 9, 0), 'en', now)).toBe('Once · Jan 2, 2027 09:00');
  });
});

describe('cronTaskHasNoSchedule — 纯手动任务判据（启停开关对它无作用）', () => {
  it('无 crons 无 onceAt → true（只经「立即运行」触发）', () => {
    expect(cronTaskHasNoSchedule({ cron: '', crons: [], onceAt: undefined })).toBe(true);
  });
  it('crons 全为空白 → true（与主进程 filter(Boolean) 口径一致）', () => {
    expect(cronTaskHasNoSchedule({ cron: '   ', crons: ['', '  '] })).toBe(true);
  });
  it('crons 缺省时回落单条 cron 字段（旧数据形态）', () => {
    expect(cronTaskHasNoSchedule({ cron: '0 9 * * *' })).toBe(false);
    expect(cronTaskHasNoSchedule({ cron: '' })).toBe(true);
  });
  it('有任一有效时间点 → false', () => {
    expect(cronTaskHasNoSchedule({ cron: '', crons: ['', '30 14 * * *'] })).toBe(false);
  });
  it('有 onceAt → false（一次性任务有触发计划，开关有意义）', () => {
    expect(cronTaskHasNoSchedule({ cron: '', crons: [], onceAt: 1789000000000 })).toBe(false);
  });
});
