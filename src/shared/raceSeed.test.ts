/**
 * 赛马上下文摘录纯函数测试（桌面 + 移动端唯一真源）。
 *
 * 行为锁覆盖：分类四类（确认类 / 操作指令 / 无信息量 / 与任务重复）的
 * 整句锚定与保守方向、归一化边界、勾选默认值、序列化（编号 / 上限截断 /
 * 首条超限保头 / 双语标题）、以及**分发契约常量**（收件人与排除项并集
 * 必须覆盖全部角色，防止后端接线与 UI tip 脱钩）。
 */
import { describe, expect, it } from 'vitest';

import { RACE_ROLES } from './race';
import {
  SEED_EXCLUDED_ROLES,
  SEED_RECEIVER_ROLES,
  SEED_TEXT_MAX,
  buildSeedItems,
  classifySeedText,
  defaultSeedChecked,
  normalizeSeedText,
  seedReceiverRoles,
  serializeContextSeed,
  type RaceSeedItem,
  type SeedSourceMessage,
} from './raceSeed';

const item = (text: string, checked = true): RaceSeedItem => ({
  id: `i-${text}`,
  text,
  kind: 'normal',
  checked,
});

const msg = (kind: string, id: string, text: string): SeedSourceMessage => ({ kind, id, text });

describe('normalizeSeedText', () => {
  it('去空白、去中英标点、转小写，保留实义符号', () => {
    expect(normalizeSeedText(' 好的。 ')).toBe('好的');
    expect(normalizeSeedText('OK！')).toBe('ok');
    expect(normalizeSeedText('修 C++ / C# 编译')).toBe('修c++/c#编译');
  });
});

describe('classifySeedText —— 确认类（整句锚定）', () => {
  it('短确认词命中', () => {
    for (const t of ['继续', '好的', '好', '嗯嗯', 'OK', 'okay', '收到', '谢谢']) {
      expect(classifySeedText(t, '')).toBe('ack');
    }
  });

  it('带内容的句子不被误杀（锚定 ^...$）', () => {
    expect(classifySeedText('继续修一下 X 模块的样式', '')).toBe('normal');
    expect(classifySeedText('好的，另外把日志级别调成 debug', '')).toBe('normal');
  });
});

describe('classifySeedText —— 操作指令', () => {
  it('对宿主助手的操作类命中', () => {
    for (const t of ['停', '暂停', '撤销', '重来', '换个引擎', '继续跑', 'stop']) {
      expect(classifySeedText(t, '')).toBe('op');
    }
  });
});

describe('classifySeedText —— 无信息量（指代 / 照旧句式）', () => {
  it('短指代句命中', () => {
    expect(classifySeedText('就按刚才那个来', '')).toBe('vague');
    expect(classifySeedText('照旧', '')).toBe('vague');
    expect(classifySeedText('刚才那个', '')).toBe('vague');
  });

  it('保守方向：带实义的短指令不被误杀（不是「含指代词就算」）', () => {
    expect(classifySeedText('把这个文件删掉', '')).toBe('normal');
    expect(classifySeedText('那个按钮换成图标', '')).toBe('normal');
  });

  it('长句含指代词仍有实义 → 不判无信息量', () => {
    expect(classifySeedText('刚才那个方案里 X 是错的，改成 Y 并补测试', '')).toBe('normal');
  });
});

describe('classifySeedText —— 与任务书重复', () => {
  const prompt = '把设置页的旧版按钮删掉，并同步 i18n 文案';

  it('完全相同 / 仅标点差异 → dup', () => {
    expect(classifySeedText('把设置页的旧版按钮删掉，并同步 i18n 文案', prompt)).toBe('dup');
    expect(classifySeedText('把设置页的旧版按钮删掉并同步 i18n 文案', prompt)).toBe('dup');
  });

  it('历史里完整说过、此次精简（前缀）→ dup', () => {
    expect(classifySeedText('把设置页的旧版按钮删掉', prompt)).toBe('dup');
  });

  it('保守方向：长度差一倍以上不判重（宁可漏判，不可误杀）', () => {
    expect(classifySeedText('加个按钮', prompt)).toBe('normal');
  });

  it('保守方向：中等相似但不是同一要求 → 不判重', () => {
    expect(classifySeedText('改一下登录按钮的悬停颜色', '改一下登录按钮的悬浮颜色')).toBe('normal');
  });

  it('任务书为空 → 不可能重复', () => {
    expect(classifySeedText('把设置页的旧版按钮删掉', '')).toBe('normal');
  });
});

describe('defaultSeedChecked', () => {
  it('只有正式要求默认勾选', () => {
    expect(defaultSeedChecked('normal')).toBe(true);
    for (const k of ['ack', 'op', 'vague', 'dup'] as const) expect(defaultSeedChecked(k)).toBe(false);
  });
});

describe('buildSeedItems', () => {
  it('只收用户消息、保序、去空白、带分类与默认勾选态', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '  先看 A 模块  '),
        msg('text', 'a1', '助手正文不进摘录'),
        msg('thinking', 't1', '思考不进'),
        msg('user', 'u2', '继续'),
        msg('user', 'u3', '   '),
        msg('user', 'u4', '把设置页的旧版按钮删掉'),
      ],
      '把设置页的旧版按钮删掉',
    );
    expect(items.map((i) => i.id)).toEqual(['u1', 'u2', 'u4']);
    expect(items.map((i) => i.text)).toEqual(['先看 A 模块', '继续', '把设置页的旧版按钮删掉']);
    expect(items.map((i) => i.kind)).toEqual(['normal', 'ack', 'dup']);
    expect(items.map((i) => i.checked)).toEqual([true, false, false]);
  });
});

describe('serializeContextSeed', () => {
  it('空 / 全未勾选 → 空串（调用方据此传 undefined）', () => {
    expect(serializeContextSeed([])).toBe('');
    expect(serializeContextSeed([item('a', false), item('b', false)])).toBe('');
  });

  it('只序列化勾选条目并按序编号', () => {
    const out = serializeContextSeed([item('第一条要求'), item('被跳过', false), item('第二条要求')]);
    expect(out.split('\n')).toEqual(['【我此前的历次要求（按时间顺序）】', '1. 第一条要求', '2. 第二条要求']);
  });

  it('英文标题', () => {
    expect(serializeContextSeed([item('req')], 'en').split('\n')[0]).toBe('[My earlier requests (chronological)]');
  });

  it('超上限按条目边界截断并注明（不从中途切句）', () => {
    const out = serializeContextSeed([item('x'.repeat(3000)), item('y'.repeat(3000)), item('z'.repeat(3000))]);
    expect(out).toContain('x'.repeat(3000));
    expect(out).toContain('y'.repeat(3000));
    expect(out).not.toContain('z'.repeat(3000));
    expect(out).toContain('已省略');
    expect(out.length).toBeLessThan(SEED_TEXT_MAX + 64);
  });

  it('首条就超上限 → 保头截断，仍能看到该条要求', () => {
    const out = serializeContextSeed([item('z'.repeat(SEED_TEXT_MAX * 2))]);
    const lines = out.split('\n');
    expect(lines[1]!.startsWith('1. zzz')).toBe(true);
    expect(lines[1]!.endsWith('…')).toBe(true);
    expect(out).toContain('已省略');
  });
});

describe('分发契约常量', () => {
  it('收件人 + 排除项并集覆盖全部角色（含 preJudge）', () => {
    const all = new Set<string>([...RACE_ROLES, 'preJudge']);
    const covered = new Set<string>([...SEED_RECEIVER_ROLES, ...SEED_EXCLUDED_ROLES]);
    expect([...all].sort()).toEqual([...covered].sort());
  });

  it('执行与审计恒定不收摘录', () => {
    expect([...SEED_EXCLUDED_ROLES]).toEqual(['builder', 'auditor']);
    for (const r of seedReceiverRoles({ racerC: true, preJudge: true })) {
      expect([...(SEED_EXCLUDED_ROLES as readonly string[])]).not.toContain(r);
    }
  });

  it('选手 C 与 AI 初审按当场配置出现', () => {
    expect(seedReceiverRoles()).toEqual(['racerA', 'racerB', 'judge']);
    expect(seedReceiverRoles({ racerC: true })).toEqual(['racerA', 'racerB', 'racerC', 'judge']);
    expect(seedReceiverRoles({ preJudge: true })).toEqual(['racerA', 'racerB', 'judge', 'preJudge']);
  });
});
