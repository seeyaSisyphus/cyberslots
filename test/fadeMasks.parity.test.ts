/**
 * 顶部渐隐遮罩跨端单一真源契约测试（桌面 + 手机同策）。
 *
 * 收口动机（AGENTS 契约 202）：同一条 gradient 此前在双端 **6 处**各写一遍
 * （思考正文 ×4、工具活动窗尾部窗口 ×2），连「低浓度 + 宽羽化带，避免半截字硬切」
 * 的说明也各抄一份 —— 任何一次调参都要手动对齐 6 处，漏一处就是双端视觉漂移。
 *
 * 为什么值得一测：遮罩失配**不报错**，只静默改观感（羽化带被某处改成 40px 就会把
 * 1~3 行的尾部窗口整行吃掉），且双端在两个独立构建里、没有共同的运行时出口。
 *
 * 覆盖面口径（契约 205 ③）：判据是**全树扫描**而不是「已知消费点清单」—— 将来新增
 * 第 7 个消费点会被同一条判据自动管住，无需回来改测试（清单式判据只会自我宣称覆盖）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BODY_TOP_FADE_MASK, WINDOW_TOP_FADE_MASK } from '../src/shared/fadeMasks';

const ROOT = join(__dirname, '..');
/** 全应用渲染面（桌面 + 手机）。主进程不渲染 DOM，不参与本判据。 */
const SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared', 'src/shared-ui'];

/** 扫描根下所有非测试的 .ts/.tsx 源文件（posix 相对路径）。 */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir)) {
      const abs = join(dir, ent);
      if (statSync(abs).isDirectory()) {
        walk(abs);
        continue;
      }
      if (!/\.tsx?$/.test(ent) || /\.test\.tsx?$/.test(ent)) continue;
      out.push(relative(ROOT, abs).split(sep).join('/'));
    }
  };
  for (const r of SCAN_ROOTS) walk(join(ROOT, r));
  return out;
}

const FILES = sourceFiles();
const BODY_LITERAL = 'linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, 0.22)';
const WINDOW_LITERAL = 'linear-gradient(to bottom, transparent 0, #000 22px)';
const SOURCE_OF_TRUTH = 'src/shared/fadeMasks.ts';

/** 含指定字面量的文件（按路径排序）。 */
function filesContaining(literal: string): string[] {
  return FILES.filter((rel) => readFileSync(join(ROOT, rel), 'utf8').includes(literal)).sort();
}

describe('顶部渐隐遮罩唯一真源', () => {
  it('扫描面非空（防扫描根写错导致恒绿的空集判据）', () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(FILES).toContain('src/renderer/src/components/MessageList.tsx');
    expect(FILES).toContain('mobile/src/components/TurnParts.tsx');
  });

  it('两个遮罩常量的羽化带取值被钉住（40px 正文带 / 22px 尾部窗口带）', () => {
    // 正文：40px 内由全透到实色，20px 处 22% 缓冲 —— 高浓度窄带会在浅色主题显成生硬暗带
    expect(BODY_TOP_FADE_MASK).toBe(
      'linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, 0.22) 20px, #000 40px, #000 100%)',
    );
    // 尾部窗口只有 1~3 行（行高 20px）：带子必须收紧，套正文那条会把整行文字吃掉
    expect(WINDOW_TOP_FADE_MASK).toBe('linear-gradient(to bottom, transparent 0, #000 22px)');
    // 两条必须不同 —— 相同即意味着有人把其中一个改成了另一个（tail 窗口立刻看不全）
    expect(BODY_TOP_FADE_MASK).not.toBe(WINDOW_TOP_FADE_MASK);
  });

  it('全树只有真源持有这两个字面量（任何内联副本即违规）', () => {
    expect(filesContaining(BODY_LITERAL)).toEqual([SOURCE_OF_TRUTH]);
    expect(filesContaining(WINDOW_LITERAL)).toEqual([SOURCE_OF_TRUTH]);
  });

  it('消费点必须真从 @shared/fadeMasks 取（防「删掉字面量但没接上」的假绿）', () => {
    const consumers = FILES.filter((rel) => /BODY_TOP_FADE_MASK|WINDOW_TOP_FADE_MASK/.test(readFileSync(join(ROOT, rel), 'utf8')));
    expect(consumers.length, '遮罩消费点数量异常（收口后应为三个文件）').toBeGreaterThanOrEqual(3);
    for (const rel of consumers) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      if (rel === SOURCE_OF_TRUTH) continue;
      expect(src, `${rel} 用了遮罩常量但未从真源导入`).toContain("from '@shared/fadeMasks'");
    }
    // 尾部窗口带只作用于「工具活动窗折叠态」（桌面 ActivityWindow + 手机 ActivityGroup 各一；
    // 真源自身持有常量声明，不算消费点）
    expect(filesContaining('WINDOW_TOP_FADE_MASK').filter((f) => f !== SOURCE_OF_TRUTH)).toEqual(
      ['mobile/src/components/ActivityGroup.tsx', 'src/renderer/src/components/stream/ActivityWindow.tsx'].sort(),
    );
  });
});
