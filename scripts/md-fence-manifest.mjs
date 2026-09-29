#!/usr/bin/env node
/**
 * 生成本方案交付物的**如实改动清单**（供审计核对）。
 *
 * 为什么需要它：工作区有多个并发会话同时在改各自文件（当前未提交约 144 个文件）。
 * 任何「读未提交 diff」的自动摘要都只会看到别人的在途改动，而本方案的 6 笔交付
 * **全部已提交** —— 于是自动摘要里永远看不到本方案。本脚本按提交号精确取数，
 * 产出可审计的清单。
 *
 * 用法：node scripts/md-fence-manifest.mjs
 */
import { execFileSync } from 'node:child_process';

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

/** 本方案的 6 笔提交（方案第 8 步的 5 步 + 审计补齐 1 笔）。 */
const COMMITS = [
  ['cb2137b', '1/5 判定层重写（analyzeFences / 内容判据 / 错位签名 / 自证归一）+ 事故固件 + 单测'],
  ['cae0f43', '2/5 唯一渲染壳 MdRender / MdShell + 双端站点全量收敛'],
  ['4e7ba83', '3/5 MdCodeBlock 兜底自检（双端 prose 降级）'],
  ['4ff1105', '4/5 check-reuse R4 门禁（markdown 唯一渲染壳硬拦）'],
  ['0a8be17', '5/5 md-corpus-audit 全语料不变量 + md.fence 观测闭环'],
  ['3420303', '审计补齐：双端兜底锚点 + md-fence-failability 可失败性实证脚本'],
];

console.log('# 本方案如实改动清单（按提交号取数，非「读未提交 diff」）\n');
let totalFiles = 0;
let totalAdd = 0;
let totalDel = 0;

for (const [sha, desc] of COMMITS) {
  const stat = git(['show', '--stat', '--format=', sha]);
  const lines = stat.trim().split('\n');
  const summary = lines[lines.length - 1].trim();
  const files = lines
    .slice(0, -1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(\S+)\s+\|\s+(\d+)\s*([+-]*)$/.exec(l);
      return m ? `  - \`${m[1]}\` (+${m[2]})` : `  - ${l}`;
    });

  const fm = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(summary);
  const nf = fm ? Number(fm[1]) : 0;
  totalFiles += nf;
  totalAdd += fm?.[2] ? Number(fm[2]) : 0;
  totalDel += fm?.[3] ? Number(fm[3]) : 0;

  console.log(`## \`${sha}\` — ${desc}`);
  console.log(`   文件 ${nf} 个：${summary}`);
  for (const f of files) console.log(f);
  console.log('');
}

console.log(`## 合计`);
console.log(`  6 笔提交 / ${totalFiles} 个文件条目 / +${totalAdd} / -${totalDel}`);
console.log('');
console.log('## 与自动摘要的差异说明（重要）');
console.log('  自动摘要读的是 `git diff`（**未提交**改动），而本方案交付**全部已提交**。');
console.log('  当前工作区另有并发会话的在途改动（约 144 个文件），故自动摘要只会显示它们。');
console.log('  核对本方案请用上面的提交号：');
console.log(`    git show --stat ${COMMITS.map((c) => c[0]).join(' ')}`);
console.log(`    git log --oneline ${COMMITS[0][0]}~1..HEAD`);
