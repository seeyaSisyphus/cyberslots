/**
 * VS16 警告字形普查门禁 —— 守护 `isLegacyTransientNote` 的裸 `⚠️ ` 前缀不变量。
 *
 * 为什么需要：加载期剥离清单里有一条**裸 VS16 前缀** `'⚠️ '`（U+26A0 U+FE0F +
 * 空格），它覆盖「渲染层压缩失败 = `⚠️ ` + 任意主进程错误原文」这一形态可变、
 * 无法逐条枚举的历史残留（见 `src/shared/legacyNotes.ts` 的注释）。该前缀是
 * 2 码位通配，其安全性完全建立在一条**约定**上：
 *
 *   **凡落盘为会话消息（kind:'system'）的公告，一律使用单码位 `⚠ `；
 *   VS16 形态 `⚠️ ` 只属于「瞬态回执」（渲染层压缩失败）与影子 git 判拒
 *   （另有专属判据）。**
 *
 * 约定无门禁 = 静默失效：一旦将来有人把某条**会话事实类**公告（降级披露 /
 * 自动切号 / 熔断 / 排队压缩失败…）写成 VS16，加载期剥离会把它从磁盘静默
 * 销毁（命中即 continue，无日志、不可逆）。本门禁把该约定升级为**硬断言**。
 *
 * 判定口径（文件级白名单，逐行扫生产源码）：
 *   - 生产代码（非 .test.）里**字符串/模板字面量**出现 `⚠️`（U+26A0 U+FE0F）只允许
 *     出现在下列登记文件中；注释行（`*` / `//` / `/*` 起头）不计 —— 注释不会成为
 *     消息文本（已知局限：注释里嵌模板字面量的极端形态不覆盖，本仓无此写法）。
 *       · `src/shared/legacyNotes.ts`      —— 判据清单自身（应删的残留形态）
 *       · `src/shared/shadowGitNotice.ts`  —— 影子 git 判拒（另有专属判据，应删）
 *       · `src/renderer/src/store/chatStore.ts` —— compactSession 的两条瞬态 Toast
 *   - 其余任何文件出现即红：新引入 VS16 前，先回答「它会不会落盘成 system 消息」，
 *     会 → 改单码位；不会（瞬态 Toast）→ 追加到本白名单并写明理由。
 *
 * 白名单条目是**精确文件**而非目录：新增必须显式登记（防「顺手复制 VS16」）。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// 本文件在 test/ 下：仓库根 = 上溯一级。
const ROOT = join(__dirname, '..');

/** 允许出现 VS16 的生产文件（相对仓库根，正斜杠）。每条附理由。 */
const VS16_ALLOWLIST: Record<string, string> = {
  'src/shared/legacyNotes.ts':
    '剥离判据清单自身：裸 `⚠️ ` 前缀就是用来识别「压缩失败 = ⚠️ + 任意错误原文」的',
  'src/shared/shadowGitNotice.ts':
    '影子 git 判拒文案（旧实现落盘过、由 isLegacyShadowRefusalNote 剥离；现由行条承载）',
  'src/renderer/src/store/chatStore.ts':
    'compactSession 的两条瞬态 Toast（showToast 出口，绝不落盘成 system 消息）',
};

/** 扫描根：只扫生产源码（测试文件里的 VS16 是刻意的反例字面量）。 */
const SCAN_ROOTS = ['src', 'mobile/src'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-prof', 'out']);

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (SKIP_DIRS.has(entry)) continue;
      out.push(...listSourceFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    if (/\.test\./.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe('VS16 普查门禁（守护裸 `⚠️ ` 剥离前缀的不变量）', () => {
  it('生产源码里的 VS16 警告字形只出现在登记过的文件里', () => {
    const offenders: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of listSourceFiles(join(ROOT, root))) {
        const rel = relative(ROOT, file).split(sep).join('/');
        if (rel in VS16_ALLOWLIST) continue;
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        lines.forEach((line, i) => {
          const trimmed = line.trimStart();
          // 注释行不计：不会成为消息文本（见文件头判定口径）。
          if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return;
          if (line.includes('\u26A0\uFE0F')) {
            offenders.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
          }
        });
      }
    }
    expect(
      offenders,
      `以下位置引入了 VS16 警告字形（⚠️）但未登记：\n${offenders.join('\n')}\n` +
        '先判定它是否会落盘为会话消息（kind:\'system\'）：会 → 改单码位 ⚠；' +
        '不会（瞬态 Toast / 纯注释）→ 追加到本文件的 VS16_ALLOWLIST 并写明理由。',
    ).toEqual([]);
  });

  it('白名单无过期条目（防 allowlist 变成垃圾场）', () => {
    const stale: string[] = [];
    for (const rel of Object.keys(VS16_ALLOWLIST)) {
      const full = join(ROOT, rel);
      let text = '';
      try {
        text = readFileSync(full, 'utf8');
      } catch {
        stale.push(`${rel}（文件不存在）`);
        continue;
      }
      if (!text.includes('\u26A0\uFE0F')) stale.push(`${rel}（已不含 VS16，该删了）`);
    }
    expect(stale).toEqual([]);
  });
});
