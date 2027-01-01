import { describe, expect, it } from 'vitest';
import {
  collapseAdjacentRaceStarted,
  formatRaceAnnouncePrompt,
  formatRaceStartedAnnounceText,
  isRaceResultStreamMsg,
  parseRaceStartedDivider,
  raceStartedMatchesResult,
} from './raceAnnounce';
import type { RenderItemOf, StreamMsg } from './turnFold';

describe('raceAnnounce', () => {
  describe('formatRaceAnnouncePrompt', () => {
    it('跳过开头通用章节标题（## 目标 / ## Goal）并压平正文', () => {
      expect(
        formatRaceAnnouncePrompt('## 目标\n对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」）'),
      ).toBe('对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」）');
      expect(formatRaceAnnouncePrompt('## Goal\nAudit staged race workflow')).toBe('Audit staged race workflow');
    });

    it('保留非通用标题语义并剥离 Markdown 标记与结构噪声', () => {
      expect(formatRaceAnnouncePrompt('# 登录鉴权改造\n- 补充 `token` **刷新**逻辑')).toBe(
        '登录鉴权改造 补充 token 刷新逻辑',
      );
      expect(formatRaceAnnouncePrompt('```md\n---\n| --- | --- |\n真正任务')).toBe('真正任务');
    });

    it('仅有一个通用标题行时不会吞掉', () => {
      expect(formatRaceAnnouncePrompt('## 目标')).toBe('目标');
    });

    it('按代理对安全规则截断超长文本', () => {
      const out = formatRaceAnnouncePrompt('修'.repeat(90), 20);
      expect(out).toBe(`${'修'.repeat(20)}…`);
    });

    it('formatRaceStartedAnnounceText 与双端文案口径一致', () => {
      expect(formatRaceStartedAnnounceText('## 目标\n修滚动条', 'zh')).toBe('已发起赛马 · 修滚动条');
      expect(formatRaceStartedAnnounceText('## Goal\nFix scroll', 'en')).toBe('Race started · Fix scroll');
      expect(formatRaceStartedAnnounceText('---', 'zh')).toBe('已发起赛马');
      expect(formatRaceStartedAnnounceText('   ', 'zh')).toBe('');
    });
  });

  describe('parseRaceStartedDivider', () => {
    it('★ 自愈截图同款历史中文公告（多行 + ## 目标 + 双引号 + 旧尾注）', () => {
      const legacy =
        '🏇 已发起赛马：「## 目标\n' +
        '对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」）」\n' +
        '—— 双方规划中，点输入栏 🏇 进入观战';
      const parsed = parseRaceStartedDivider({ text: legacy });
      expect(parsed).toEqual({
        label: '已发起赛马',
        title: '对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」）',
        detail: '## 目标\n对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」）',
      });
    });

    it('兼容缺少外层闭引号与三方规划中旧版中文公告', () => {
      const noOuterClose = '🏇 已发起赛马：「## 目标\n审计改造」—— 三方规划中，点输入栏 🏇 进入观战';
      expect(parseRaceStartedDivider({ text: noOuterClose })).toEqual({
        label: '已发起赛马',
        title: '审计改造',
        detail: '## 目标\n审计改造',
      });
      const shortClean = '🏇 已发起赛马：「修复按钮对齐」—— 双方规划中，点输入栏 🏇 进入观战';
      expect(parseRaceStartedDivider({ text: shortClean })).toEqual({
        label: '已发起赛马',
        title: '修复按钮对齐',
      });
    });

    it('兼容历史英文公告（both / three sides planning）', () => {
      const legacyEn =
        '🏇 Race started: “## Goal\nFix mobile divider” — three sides planning, click 🏇 in the composer to watch';
      expect(parseRaceStartedDivider({ text: legacyEn })).toEqual({
        label: 'Race started',
        title: 'Fix mobile divider',
        detail: '## Goal\nFix mobile divider',
      });
    });

    it('解析新版中英文单行公告与 bare 文案', () => {
      expect(parseRaceStartedDivider({ text: '已发起赛马 · 修复按钮对齐' })).toEqual({
        label: '已发起赛马',
        title: '修复按钮对齐',
      });
      expect(parseRaceStartedDivider({ text: '已发起赛马' })).toEqual({
        label: '已发起赛马',
      });
      expect(parseRaceStartedDivider({ text: 'Race started · Fix divider' })).toEqual({
        label: 'Race started',
        title: 'Fix divider',
      });
      expect(parseRaceStartedDivider({ text: 'Race started' })).toEqual({
        label: 'Race started',
      });
    });

    it('非赛马发起公告返回 null', () => {
      expect(parseRaceStartedDivider({ text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留' })).toBeNull();
      expect(parseRaceStartedDivider({ text: '已发起赛马了，等会看结果' })).toBeNull();
      expect(parseRaceStartedDivider({ text: '🎯 Goal「修单测」执行完成 · 用时 12s' })).toBeNull();
    });
  });

  describe('raceStartedMatchesResult / collapseAdjacentRaceStarted', () => {
    it('紧邻且标题一致（含截图旧格式与结果卡）时收编隐藏发起行', () => {
      const start = {
        kind: 'system' as const,
        id: 's1',
        turnId: -1,
        text: '🏇 已发起赛马：「主对话的滚动条也需要」—— 双方规划中，点输入栏 🏇 进入观战',
        createdAt: 100,
      };
      const result = {
        kind: 'race_result' as const,
        id: 'r1',
        turnId: -1,
        text: '仅出方案',
        createdAt: 200,
        raceResult: {
          raceId: 'race-1',
          prompt: '主对话的滚动条也需要',
        },
      };
      expect(isRaceResultStreamMsg(result)).toBe(true);
      expect(raceStartedMatchesResult(start, result)).toBe(true);

      const items = [
        { type: 'msg' as const, msg: start },
        { type: 'msg' as const, msg: result },
      ] as unknown as Array<RenderItemOf<StreamMsg>>;
      const collapsed = collapseAdjacentRaceStarted(items);
      expect(collapsed).toHaveLength(1);
      expect(collapsed[0]?.type === 'msg' && collapsed[0].msg.id).toBe('r1');
    });

    it('旧版 40 字切片公告与完整 ## 目标 结果卡按前缀精准配对', () => {
      const start = {
        kind: 'system' as const,
        id: 's-prefix',
        turnId: -1,
        text:
          '🏇 已发起赛马：「## 目标\n' +
          '对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」）」\n' +
          '—— 双方规划中，点输入栏 🏇 进入观战',
        createdAt: 100,
      };
      const result = {
        kind: 'race_result' as const,
        id: 'r-prefix',
        turnId: -1,
        text: '赛马完成',
        createdAt: 500,
        raceResult: {
          raceId: 'race-2',
          prompt: '## 目标\n对照需求与已拍板设计，审计分阶段赛马（「执行并审计」「审计现有改动」），同时补充单测',
        },
      };
      expect(raceStartedMatchesResult(start, result)).toBe(true);
    });

    it('中间隔着其他消息时保留发起行作为锚点（返回原引用）', () => {
      const items = [
        {
          type: 'msg' as const,
          msg: { kind: 'system' as const, id: 's1', turnId: -1, text: '已发起赛马 · 修滚动条', createdAt: 100 },
        },
        {
          type: 'msg' as const,
          msg: { kind: 'user' as const, id: 'u2', turnId: 2, text: '顺便看下字体', createdAt: 150 },
        },
        {
          type: 'msg' as const,
          msg: {
            kind: 'race_result' as const,
            id: 'r1',
            turnId: -1,
            text: '完成',
            createdAt: 200,
            raceResult: { raceId: 'race-1', prompt: '修滚动条' },
          },
        },
      ] as unknown as Array<RenderItemOf<StreamMsg>>;
      const collapsed = collapseAdjacentRaceStarted(items);
      expect(collapsed).toBe(items);
      expect(collapsed).toHaveLength(3);
    });

    it('不同题目或时间倒挂时不误隐藏发起行', () => {
      expect(
        raceStartedMatchesResult(
          { text: '已发起赛马 · 修登录', createdAt: 100 },
          { kind: 'race_result', raceResult: { prompt: '修导航栏' }, createdAt: 200 },
        ),
      ).toBe(false);
      expect(
        raceStartedMatchesResult(
          { text: '已发起赛马 · 修登录', createdAt: 300 },
          { kind: 'race_result', raceResult: { prompt: '修登录' }, createdAt: 200 },
        ),
      ).toBe(false);
    });

    it('兼容移动端历史纯文本 user 赛马汇报', () => {
      const start = {
        kind: 'system' as const,
        id: 's-txt',
        turnId: -1,
        text: '已发起赛马 · 通读代码并设计架构',
        createdAt: 100,
      };
      const result = {
        kind: 'user' as const,
        id: 'r-txt',
        turnId: 2,
        text: '以下是刚完成的方案赛马结果\n\n【任务】\n通读代码并设计架构\n\n【最终方案 v1】\n正文',
        createdAt: 200,
      };
      expect(isRaceResultStreamMsg(result)).toBe(true);
      expect(raceStartedMatchesResult(start, result)).toBe(true);
    });
  });
});
