/**
 * historySeed 单测：serializeHistory 的历史图片转写描述注入（成功/失败/
 * 未转写三种形态），以及无图片时与旧行为一致。
 */

import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import { SEED_IMAGE_DESC_CAP, serializeHistory } from './historySeed';
import type { HistoryImageOutcome } from './visionBridge';

function userMsg(attachments?: string[], text = '看看这张图', id = 'u1'): UnifiedMessage {
  return { kind: 'user', id, turnId: -1, text, attachments, createdAt: Date.now() };
}

function okOutcome(text: string): HistoryImageOutcome {
  return { ok: true, text };
}

function failOutcome(error: string): HistoryImageOutcome {
  return { ok: false, error };
}

describe('serializeHistory 图片转写注入', () => {
  it('命中转写成功的图片 → 描述块注入 user 行（含文件名与转写标记）', () => {
    const png = 'C:\\shots\\demo.png';
    const seed = serializeHistory(
      [userMsg([png])],
      new Map([[png, okOutcome('截图显示：报错弹窗 \'Unhandled Rejection\'')]]),
    );
    expect(seed).toContain('【图片 1（demo.png，已由视觉模型转写）】');
    expect(seed).toContain("报错弹窗 'Unhandled Rejection'");
    // 图片描述出现后不再重复渲染路径文本
    expect(seed).not.toContain(`附件: ${png}`);
  });

  it('多图：按附件顺序编号渲染', () => {
    const a = 'C:\\shots\\a.png';
    const b = 'C:\\shots\\b.png';
    const seed = serializeHistory(
      [userMsg([a, b])],
      new Map([
        [a, okOutcome('图A内容')],
        [b, okOutcome('图B内容')],
      ]),
    );
    expect(seed).toContain('【图片 1（a.png，已由视觉模型转写）】');
    expect(seed).toContain('图A内容');
    expect(seed).toContain('【图片 2（b.png，已由视觉模型转写）】');
    expect(seed).toContain('图B内容');
  });

  it('转写失败 → 失败注记 + 原因，不丢图片信息', () => {
    const png = 'C:\\shots\\bad.png';
    const seed = serializeHistory(
      [userMsg([png])],
      new Map([[png, failOutcome('API 超时')]]),
    );
    expect(seed).toContain('【图片 1（bad.png，转写失败）】');
    expect(seed).toContain('API 超时');
  });

  it('混合：成功与失败同轮并存，编号连续', () => {
    const a = 'C:\\shots\\a.png';
    const b = 'C:\\shots\\b.png';
    const seed = serializeHistory(
      [userMsg([a, b])],
      new Map([
        [a, okOutcome('好的描述')],
        [b, failOutcome('401')],
      ]),
    );
    expect(seed).toContain('【图片 1（a.png，已由视觉模型转写）】');
    expect(seed).toContain('【图片 2（b.png，转写失败）】401');
  });

  it('未提供转写结果（未命中/开关关）→ 维持旧行为：只渲染路径文本', () => {
    const png = 'C:\\shots\\raw.png';
    const seed = serializeHistory([userMsg([png])]);
    expect(seed).toContain(`附件: ${png}`);
    expect(seed).not.toContain('已由视觉模型转写');
  });

  it('部分图片有转写、部分没有 → 描述块与路径文本并存互不干扰', () => {
    const png = 'C:\\shots\\a.png';
    const txt = 'C:\\notes\\readme.txt';
    const seed = serializeHistory(
      [userMsg([png, txt])],
      new Map([[png, okOutcome('图A')]]),
    );
    expect(seed).toContain('【图片 1（a.png，已由视觉模型转写）】');
    expect(seed).toContain(`附件: ${txt}`);
  });

  it('超长转写描述按 SEED_IMAGE_DESC_CAP 截断（防单张长描述撑爆种子预算）', () => {
    const png = 'C:\\shots\\big.png';
    const longDesc = '図'.repeat(SEED_IMAGE_DESC_CAP + 500); // 罕见汉字，种子样板里不会出现
    const seed = serializeHistory([userMsg([png])], new Map([[png, okOutcome(longDesc)]]));
    expect(seed).toContain('（截断 500 字）');
    // 截断后的描述正文恰好 SEED_IMAGE_DESC_CAP 个字符
    const bodyChars = (seed.match(/図/g) ?? []).length;
    expect(bodyChars).toBe(SEED_IMAGE_DESC_CAP);
  });

  it('图片转写不改变非 user 消息渲染（助手正文/工具轨迹照旧）', () => {
    const png = 'C:\\shots\\a.png';
    const messages: UnifiedMessage[] = [
      userMsg([png]),
      { kind: 'text', id: 't1', turnId: 1, text: '我来看一下', streaming: false, createdAt: Date.now() },
      {
        kind: 'tool_call',
        id: 'tc1',
        turnId: 1,
        toolCallId: 'x',
        title: '读取 demo.png',
        toolKind: 'read',
        status: 'completed',
        createdAt: Date.now(),
      },
    ];
    const seed = serializeHistory(messages, new Map([[png, okOutcome('图A')]]));
    expect(seed).toContain('【助手】我来看一下');
    expect(seed).toContain('· [read] 读取 demo.png');
    expect(seed).toContain('已由视觉模型转写');
  });

  it('无历史（空数组）→ 仍输出标准种子骨架', () => {
    const seed = serializeHistory([]);
    expect(seed).toContain('<history>');
    expect(seed).toContain('请基于以上上下文回答用户接下来的消息。');
  });
});
