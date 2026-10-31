# ShadowGit 诊断工具集使用指南

这套工具用于自动分析影子 git 的 JSONL 日志，快速定位 baseline 悬空/GC 保活失败/diffStat 口径错误等问题。

## 📦 包含的工具

1. **`shadow_git_diag.py`** - 完整诊断报告生成器（Python）
2. **`check-shadow-baselines.mjs`** - Baseline 健康度快速检查（Node.js）

## 🚀 快速开始

### 方式一：生成完整报告（推荐）

```bash
cd /home/user/ai-agent/cyberslots

# 分析最近 1 天，输出到终端
python3 scripts/shadow_git_diag.py

# 分析最近 7 天，保存到文件
python3 scripts/shadow_git_diag.py --days 7 --output report.md

# 静默模式（只输出最终结论）
python3 scripts/shadow_git_diag.py --quiet --output report.md
```

**输出示例**：Markdown 格式的完整诊断报告，包含：
- ✅ 总体健康度（错误率、自愈频率）
- ✅ Baseline 稳定性分析（重复出现的 staleBaseline）
- ✅ GC 保活集审计（skippedHashes、failedUpdates）
- ✅ 性能基线（avg/max/p95/p99 耗时分布）
- ✅ Top 10 最慢操作列表
- ✅ 问题诊断与建议行动清单

### 方式二：快速检查活跃会话

```bash
# 仅检查最近 1 天的数据
node scripts/check-shadow-baselines.mjs

# 检查最近 7 天趋势
node scripts/check-shadow-baselines.mjs --days 7

# 详细模式（显示每个会话的 baseline 状态）
node scripts/check-shadow-baselines.mjs --verbose
```

**输出示例**：
```
ShadowGit Baseline Health Check
================================================================================

Total sessions with root: 52
Sessions with baselineHash: 48
Active sessions: 15
Heal events detected: 3
GC-skipped hash prefixes: 5

⚠️  POTENTIALLY DANGLING BASELINE HASHES

| Session | Title | Hash Prefix | Severity |
|---------|-------|-------------|----------|
| `abc12345...` | Project Alpha | abc12345... | ⚠️ skipped by GC |

================================================================================
```

## 🔍 解读报告的关键指标

### 1. 错误率 < 1% ✅ 正常

- 说明影子 git 整体运行稳定
- 偶尔的错误可能是瞬时 I/O 抖动

### 2. 错误率 > 5% 🟡 需要关注

- 检查具体 phase 的错误类型
- diffStat.ok=false 频发 → 可能基线悬空
- gc.prune error → 仓库损坏风险

### 3. heal 事件频繁出现 🔴 高风险

- **正常**: 每月 ≤ 3 次
- **注意**: 每天 1-3 次
- **危险**: 每天 > 3 次 或 同一 hash 反复出现

**可能的根本原因**：
1. GC 保活集不完整（keepHashes() 漏投影）
2. snapshot 拍摄失败（磁盘空间不足）
3. hasSnapshot() 假阴性（权限问题）

### 4. GC skippedHashes > 0 🟡 中等风险

如果看到同一个 hash 多次出现在 skippedExamples 中：
→ 该 hash 一直在保活时被跳过，极可能被误删

**立即行动**：
```bash
# 检查该 hash 对应的会话是否还活着
grep "abc1234" logs/shadow-git-*.jsonl | jq '.'

# 对比 keptRefs 与 sessionCount
node scripts/check-shadow-baselines.mjs
```

### 5. GC failedUpdates 🟥 紧急

update-ref 失败意味着即使验证成功也无法投影 ref → 对象仍会被 prune 删除

**必须修复**：
1. 检查 git 仓库权限和完整性
2. 查看 stderr 具体错误原因
3. 临时提升 GC 优先级手动干预

## 🛠️ 常见问题修复

### Q1: 发现某个 hash 被反复 skip

```bash
# Step 1: 确认该 hash 对应的会话
hash_prefix="abc12345..."
grep "$hash_prefix" logs/shadow-git-*.jsonl | \
  jq '.[] | select(.scope=="heal")'

# Step 2: 检查会话是否还在台账中
cat data/metadata/chat-meta.json | \
  jq ".sessions[] | select(.baselineHash | startswith(\"$hash_prefix\"))"

# Step 3: 如果会话还在 → keepHashes() 逻辑 bug
#      如果会话已删 → 正常的清理行为，无需干预
```

### Q2: Baseline 持续悬空但会话未删除

```bash
# 可能是 ensureLoaded() 自愈机制未触发
# 强制触发：重新打开该会话，等待下一个回合起跑

# 或者手动 re-base:
# 1. 停止应用
# 2. 备份 shadow-git 仓库
# 3. 删除对应 root 的影子仓库
# 4. 重启应用（会自动重建并拍摄新基线）
```

### Q3: diffStat.ok=false 在 heal 后立即出现

这是正常的时序问题：
1. heal reset 后 s.baselineHash 已更新
2. 但 diffStat 调用时仍在使用旧上下文
3. 下一个回合会自动恢复

**无需干预**，观察 1-2 个回合即可。

## 📊 集成到 CI/监控

### GitHub Actions 定时巡检

```yaml
# .github/workflows/shadow-git-check.yml
name: ShadowGit Health Check
on:
  schedule:
    - cron: '0 2 * * *'  # 每天凌晨 2 点
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      
      - name: Setup Python
        uses: actions/setup-python@v4
        with:
          python-version: '3.11'
          
      - name: Run diagnostic
        run: |
          pip install pandas pyarrow
          python3 scripts/shadow_git_diag.py --days 7 --output ci-report.md
      
      - name: Upload report
        uses: actions/upload-artifact@v4
        with:
          name: shadow-git-diagnostic
          path: ci-report.md
```

### Grafana Dashboard 指标

见 `docs/shadow-git-observability.md` 中的 Prometheus 导出建议章节。

## 💡 最佳实践

### 每日例行（可选）

```bash
# 早晨启动应用后快速扫一眼
tail -n 50 ~/Library/Application\ Support/CyberSlots/logs/shadow-git-$(date +%Y-%m-%d).jsonl | grep '"status":"error"'
```

### 每周深度分析

```bash
# 周末跑一次完整报告
python3 scripts/shadow_git_diag.py --days 7 --output weekly-$(date +%Y-%m-%d).md
```

### 月度归档

```bash
# 将月度报告存入知识库/Notion
mv monthly-report.md docs/shadow-git-archive/2025-01.md
```

## 📞 获取帮助

遇到问题？请按以下顺序排查：

1. **查文档**: `docs/shadow-git-observability.md`
2. **看报告**: 运行 `python3 scripts/shadow_git_diag.py`
3. **问团队**: 附上诊断报告中的关键截图

---

**维护者**: CyberSlots Team  
**版本**: v1.0  
**最后更新**: 2026-01-01
