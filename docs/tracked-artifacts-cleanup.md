# 一次性散落物清理清单（人工确认用）

> 由 `node scripts/verify-tracked-artifacts.mjs --report` 生成，与
> `scripts/tracked-artifacts-baseline.json` 的 77 条基线一一对应。
> 生成日期：2026-10-04。

## 为什么是清单而不是自动清理

方案明确要求：**不一次性清理 tracked 文件**。理由是可评审性与可回滚性 —— 一次
`git rm --cached` 七十个文件既无法逐个人工确认（可能有正在用的探针），一旦误删也
难以从一次 commit 里回退。故门禁先以**棘轮基线**落地：新增违规立即被拦，存量按本清单
逐条确认后再清。

## 清理方式（逐条确认后执行）

```powershell
# 只从索引移除，保留磁盘文件 —— 探针仍可在本地继续跑
git rm --cached -- <路径>

# 全部清理完后收紧基线（门禁会提示，且拒绝把新增违规记进基线）
node scripts/verify-tracked-artifacts.mjs --update-baseline
```

`git rm --cached` **不删磁盘文件**，只是取消跟踪；此后这些文件会落入 `.gitignore`
的忽略范围，不再出现在 `git status` 里。

## 已核实的清理安全性

- **无构建依赖**：77 个文件均未被 `package.json` 脚本、`.github/workflows/*.yml`、
  `vitest.config.ts`、`electron.vite.config.ts`、`scripts/dist.mjs` 引用（已用脚本核查）。
- **例外已排除**：`scripts/probe-relay-health.test.ts` 是 vitest 实际运行的**判据回归测试**
  （锁住滑动窗口算法口径），属长期资产，**不在清理范围内**（门禁规则已显式放行 `*.test.*`）。
- **磁盘文件保留**：清理后探针仍可在本地直接 `node scripts/probe-xxx.mjs` 运行。

## 清单

### oneshot-patch-script（1）— 一次性改写脚本，改完即弃

| 路径 | 字节 |
|---|---:|
| `__patch_docs.py` | 8 |

### oneshot-probe（72）— 一次性探针脚本，结论应沉淀进 docs/ 或测试

| 路径 | 字节 |
|---|---:|
| `scripts/probe-agy-goal.mjs` | 5,858 |
| `scripts/probe-agy-quota.mjs` | 9,598 |
| `scripts/probe-agy-turn-gate.mjs` | 13,714 |
| `scripts/probe-app-region-inherit.mjs` | 8,043 |
| `scripts/probe-browser-cdp.mjs` | 10,959 |
| `scripts/probe-changetracker.mjs` | 16,230 |
| `scripts/probe-claude-adapter.mjs` | 13,739 |
| `scripts/probe-claude-agents-init.mjs` | 3,603 |
| `scripts/probe-claude-askuser.mjs` | 3,841 |
| `scripts/probe-claude-customcli.mjs` | 5,053 |
| `scripts/probe-claude-effort.mjs` | 6,328 |
| `scripts/probe-claude-features.mjs` | 9,242 |
| `scripts/probe-claude-goal-e2e.mjs` | 3,582 |
| `scripts/probe-claude-goal.mjs` | 9,464 |
| `scripts/probe-claude-steer-e2e.mjs` | 9,500 |
| `scripts/probe-claude-steer.mjs` | 11,902 |
| `scripts/probe-claude-subagent-usage.mjs` | 13,433 |
| `scripts/probe-claude-subagents.mjs` | 6,025 |
| `scripts/probe-claude-takeover.mjs` | 12,434 |
| `scripts/probe-claude-transcript-synth.mjs` | 13,598 |
| `scripts/probe-claude-turn-usage.mjs` | 5,594 |
| `scripts/probe-claude-usage-repair.mjs` | 4,554 |
| `scripts/probe-claude-usage-split.mjs` | 6,833 |
| `scripts/probe-claude.mjs` | 9,727 |
| `scripts/probe-cli-version.mjs` | 6,411 |
| `scripts/probe-codex-agent-role.mjs` | 21,372 |
| `scripts/probe-computer-bg.mjs` | 6,868 |
| `scripts/probe-data-dir-pointer.mjs` | 14,076 |
| `scripts/probe-datadir-migrate.mjs` | 11,838 |
| `scripts/probe-debug.mjs` | 3,228 |
| `scripts/probe-electron44-boot.mjs` | 5,796 |
| `scripts/probe-endpoints.mjs` | 4,144 |
| `scripts/probe-engine-cli-update.mjs` | 10,492 |
| `scripts/probe-fork.mjs` | 4,884 |
| `scripts/probe-fp-fold-consistency.cjs` | 8,744 |
| `scripts/probe-fp-fold-json.cjs` | 15,074 |
| `scripts/probe-fp-fold-sticky.cjs` | 8,634 |
| `scripts/probe-interrupt.mjs` | 37,596 |
| `scripts/probe-kimi-secondary-model.mjs` | 13,987 |
| `scripts/probe-kimi-thinking.mjs` | 3,805 |
| `scripts/probe-kimi2.mjs` | 2,336 |
| `scripts/probe-kimi3.mjs` | 1,295 |
| `scripts/probe-kimi4.mjs` | 2,278 |
| `scripts/probe-lan-relay.mjs` | 8,876 |
| `scripts/probe-mcp-channel.mjs` | 14,183 |
| `scripts/probe-nutjs.mjs` | 5,550 |
| `scripts/probe-omp-agent-model-override.mjs` | 9,682 |
| `scripts/probe-omp-agents-config.mjs` | 1,522 |
| `scripts/probe-omp-async-bg.mjs` | 33,285 |
| `scripts/probe-omp-computer.mjs` | 14,569 |
| `scripts/probe-omp-thinking.mjs` | 7,753 |
| `scripts/probe-omp.mjs` | 12,047 |
| `scripts/probe-opencode-agent-config.mjs` | 5,299 |
| `scripts/probe-opencode-agents-config.mjs` | 2,086 |
| `scripts/probe-opencode-subagent-usage.mjs` | 12,191 |
| `scripts/probe-opencode.mjs` | 12,388 |
| `scripts/probe-path-rebase.mjs` | 6,681 |
| `scripts/probe-perf-main.mjs` | 11,424 |
| `scripts/probe-popup-focus-ui.mjs` | 9,092 |
| `scripts/probe-popup-focus.mjs` | 7,595 |
| `scripts/probe-relay-forward-bench.mjs` | 8,302 |
| `scripts/probe-relay-health.mjs` | 8,929 |
| `scripts/probe-screenshot-minimized.mjs` | 4,821 |
| `scripts/probe-shadow-maint.mjs` | 7,311 |
| `scripts/probe-shadow-refusal.mjs` | 6,525 |
| `scripts/probe-slash.mjs` | 18,405 |
| `scripts/probe-tencent-asr.mjs` | 3,122 |
| `scripts/probe-usage-true-total.mjs` | 7,195 |
| `scripts/probe-usage.mjs` | 3,443 |
| `scripts/probe-vertex-live.mjs` | 14,709 |
| `scripts/probe-vite-watch-guard.mjs` | 6,612 |
| `scripts/probe-window-placement.mjs` | 8,739 |

### tmp-script（4）— 临时脚本 / 临时输出

| 路径 | 字节 |
|---|---:|
| `scripts/tmp-notify-test.cjs` | 1,213 |
| `scripts/tmp-screen.png` | 165,030 |
| `scripts/tmp-test-err.txt` | 774 |
| `scripts/tmp-test-out.txt` | 144 |

合计 **77 个文件 / 约 0.8 MB**。

## 未纳入清单的同类散落物（未跟踪，属开发者草稿）

下列文件命中同样模式但**尚未入库**，门禁不管未跟踪文件。若要保留请勿 `git add`；
门禁会在它们入库的那一刻拦下：

- 根目录：`$null`、`1772`、`1784`、`1796`、`1816`、`2232`、`2240`、`2256`、`2460`、
  `2576`、`2596`、`2648`、`2688`、`patch1.txt`、`.tmp-crop-*.png`、`.tmp_agy_*.bin`
- 其它：`scripts/probe-opencode-form.mjs`、`scripts/probe-opencode-form-e2e.mjs`、
  `scripts/_claude-init-probe.mjs`、`standalone.go`、`tmp_entry.txt`

其中 `.tmp-*` / `.tmp_*` / 数字名 / `$null` / `patch*.txt` 已加入 `.gitignore`，
不会再误入索引。
