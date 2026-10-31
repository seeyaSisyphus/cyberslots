#!/usr/bin/env python3
"""
ShadowGit Log Analyzer - 自动生成 ShadowGit 诊断报告

Usage:
  python3 scripts/shadow_git_diag.py [--days N] [--output report.md]
  
Features:
  ✅ Baseline 健康度分析（悬空频率/重复出现 hash）
  ✅ GC 保活集审计（skippedHashes/repeatedSkips）
  ✅ DiffStat 可信度统计（ok=false 比例）
  ✅ 性能基线评估（avg/max/p99 耗时）
  ✅ 自动化修复建议生成
  
Output:
  Markdown 格式的完整诊断报告，可直接发送给开发团队或存入知识库
"""

import argparse
import json
import subprocess
from pathlib import Path
from datetime import datetime, timedelta
from collections import Counter, defaultdict
from typing import Dict, List, Any


def get_user_data_dir():
    """跨平台获取 userData 路径。"""
    platform = subprocess.check_output(['uname', '-s']).decode().strip()
    
    if platform == 'Darwin':  # macOS
        return Path.home() / 'Library/Application Support/CyberSlots'
    elif platform == 'Linux':
        return Path.home() / '.config/CyberSlots'
    elif platform == 'Windows':
        return Path(Path.home()) / 'AppData/Roaming/CyberSlots'
    else:
        raise RuntimeError(f"Unsupported platform: {platform}")


def load_logs(days: int = 1) -> List[Dict[str, Any]]:
    """加载指定天数内的所有 JSONL 日志。"""
    base = get_user_data_dir() / 'logs'
    cutoff = datetime.now() - timedelta(days=days)
    logs = []
    
    if not base.exists():
        print(f"⚠️  Log directory not found: {base}")
        return []
    
    for f in sorted(base.glob('shadow-git-*.jsonl')):
        date_str = f.stem.split('-')[1]  # YYYY-MM-DD
        
        try:
            log_date = datetime.strptime(date_str, '%Y-%m-%d')
        except ValueError:
            continue
            
        if log_date >= cutoff:
            print(f"📖 Loading {f.name}...")
            with open(f) as fp:
                for line_num, line in enumerate(fp, 1):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        logs.append(json.loads(line))
                    except json.JSONDecodeError as e:
                        print(f"⚠️  Skipping invalid JSON at {f.name}:{line_num}: {e}")
    
    return logs


def analyze_heal(logs: List[Dict]) -> Dict[str, Any]:
    """分析 baseline 自愈事件。"""
    heal = [e for e in logs if e.get('scope') == 'heal']
    detect = [e for e in heal if e.get('phase') == 'detect']
    reset = [e for e in heal if e.get('phase') == 'reset']
    
    # 统计重复出现的 staleBaseline
    stale_counter = Counter(e.get('staleBaseline', 'unknown') for e in detect)
    repeated_stale = {h: c for h, c in stale_counter.items() if c > 1}
    
    return {
        'total': len(heal),
        'stale_detected': len(detect),
        'baselines_reset': len(reset),
        'repeated_stale_baselines': repeated_stale,
        'critical': len(detect) > 3 or len(repeated_stale) > 2,
    }


def analyze_gc(logs: List[Dict]) -> Dict[str, Any]:
    """分析 GC 保活集投影。"""
    gc_events = [e for e in logs if e.get('scope') == 'gc']
    create_refs = [e for e in gc_events if e.get('phase') == 'createRefs']
    
    skipped_counter = Counter()
    failed_updates_counter = Counter()
    
    for e in create_refs:
        # 统计 skippedExamples
        for ex in e.get('skippedExamples', []):
            hash_prefix = ex.split('...')[0] if '...' in ex else ex
            skipped_counter[hash_prefix] += 1
        
        # 统计 failedUpdatesExamples
        for fu in e.get('failedUpdatesExamples', []):
            hash_prefix = fu.split('...')[0] if '...' in fu else fu
            failed_updates_counter[hash_prefix] += 1
    
    repeated_skips = {h: c for h, c in skipped_counter.items() if c > 1}
    repeated_failed = {h: c for h, c in failed_updates_counter.items() if c > 1}
    
    return {
        'gc_operations': len(gc_events),
        'create_refs_ops': len(create_refs),
        'unique_skipped': len(skipped_counter),
        'unique_failed_updates': len(failed_updates_counter),
        'repeated_skips': repeated_skips,
        'repeated_failed_updates': repeated_failed,
        'critical': len(repeated_skips) > 5 or len(repeated_failed) > 0,
    }


def analyze_diff_stat(logs: List[Dict]) -> Dict[str, Any]:
    """分析 diffStat 可信度。"""
    diff_events = [e for e in logs if e.get('scope') == 'diff']
    ok_false = [e for e in diff_events if e.get('ok') == False]
    
    by_phase = Counter(e.get('phase') for e in ok_false)
    
    return {
        'total': len(diff_events),
        'untrustworthy': len(ok_false),
        'error_rate_pct': len(ok_false) / len(diff_events) * 100 if diff_events else 0,
        'by_phase': dict(by_phase),
        'examples': ok_false[:5],  # 前 5 个典型案例
    }


def analyze_performance(logs: List[Dict]) -> Dict[str, Any]:
    """分析各阶段性能基线。"""
    events_with_duration = [e for e in logs if e.get('durationMs') is not None]
    
    # 按 phase 分组统计
    by_phase = defaultdict(list)
    for e in events_with_duration:
        phase = e.get('phase', 'unknown')
        by_phase[phase].append(e['durationMs'])
    
    stats = {}
    for phase, durations in by_phase.items():
        sorted_durations = sorted(durations)
        n = len(sorted_durations)
        stats[phase] = {
            'count': n,
            'avg_ms': sum(durations) / n,
            'max_ms': max(durations),
            'min_ms': min(durations),
            'p95_ms': sorted_durations[int(n * 0.95)] if n > 0 else 0,
            'p99_ms': sorted_durations[int(n * 0.99)] if n > 0 else 0,
        }
    
    # Top 10 慢操作
    sorted_by_duration = sorted(events_with_duration, key=lambda x: x['durationMs'], reverse=True)
    top_slow = sorted_by_duration[:10]
    
    return {
        'total_with_duration': len(events_with_duration),
        'by_phase_stats': stats,
        'top_10_slowest': [
            {
                'traceId': e.get('traceId', 'N/A'),
                'phase': e.get('phase'),
                'durationMs': e['durationMs'],
                'error': e.get('error', None),
            }
            for e in top_slow
        ],
    }


def generate_markdown_report(logs: List[Dict], days: int) -> str:
    """生成完整的 Markdown 诊断报告。"""
    
    heal_stat = analyze_heal(logs)
    gc_stat = analyze_gc(logs)
    diff_stat = analyze_diff_stat(logs)
    perf_stat = analyze_performance(logs)
    
    total_ops = len(logs)
    error_count = len([e for e in logs if e.get('status') == 'error'])
    error_rate = error_count / total_ops * 100 if total_ops else 0
    
    status_indicators = []
    if error_rate < 1:
        status_indicators.append("✅ 错误率正常 (<1%)")
    elif error_rate < 5:
        status_indicators.append("⚠️ 错误率偏高 (1-5%)")
    else:
        status_indicators.append("🔴 错误率过高 (>5%)")
    
    if heal_stat['critical']:
        status_indicators.append("⚠️ Baseline 频繁悬空")
    else:
        status_indicators.append("✅ Baseline 稳定")
    
    if gc_stat['critical']:
        status_indicators.append("🔴 GC 保活集异常")
    else:
        status_indicators.append("✅ GC 保活集正常")
    
    lines = [
        f"# ShadowGit 诊断报告\n",
        f"\n**生成时间**: {datetime.now().isoformat()}\n",
        f"**分析范围**: {days} 天 ({total_ops} 个事件)\n\n",
        "## 📊 总体健康度\n\n",
        "| 指标 | 值 | 状态 |\n",
        "|------|-----|-----|\n",
        f"| 总操作数 | {total_ops:,} | - |\n",
        f"| 错误数 | {error_count:,} | {'✅' if error_rate < 1 else '⚠️' if error_rate < 5 else '🔴'} |\n",
        f"| 错误率 | {error_rate:.2f}% | {'正常' if error_rate < 1 else '注意' if error_rate < 5 else '高风险'} |\n\n",
        "### 关键指标摘要\n\n",
    ]
    
    for indicator in status_indicators:
        lines.append(f"- {indicator}\n")
    
    lines.extend([
        "\n## 🔧 Baseline 健康度\n\n",
        f"- **自愈事件总数**: {heal_stat['total']:,}",
        f"- **检测到悬空**: {heal_stat['stale_detected']:,}",
        f"- **成功重置**: {heal_stat['baselines_reset']:,}",
    ])
    
    if heal_stat['repeated_stale_baselines']:
        lines.append("\n**⚠️ 重复出现的 staleBaseline **(>1 次)")
        lines.append("```")
        for hash_prefix, count in sorted(heal_stat['repeated_stale_baselines'].items(), key=lambda x: -x[1]):
            lines.append(f"{hash_prefix} ... → {count} 次")
        lines.append("```\n")
    else:
        lines.append("\n*无重复出现的 staleBaseline*\n")
    
    lines.extend([
        "\n## ♻️ GC 保活集审计\n\n",
        f"- **GC 执行次数**: {gc_stat['gc_operations']:,}",
        f"- **创建 Refs 操作**: {gc_stat['create_refs_ops']:,}",
        f"- **唯一跳过的 hash**: {gc_stat['unique_skipped']:,}",
        f"- **唯一更新失败的 hash**: {gc_stat['unique_failed_updates']:,}",
    ])
    
    if gc_stat['repeated_skips']:
        lines.append("\n**⚠️ 反复跳过的 hash **(可能保活集投影遗漏)")
        lines.append("```")
        for hash_prefix, count in sorted(gc_stat['repeated_skips'].items(), key=lambda x: -x[1])[:10]:
            lines.append(f"{hash_prefix} ... → {count} 次")
        lines.append("```\n")
    
    if gc_stat['repeated_failed_updates']:
        lines.append("\n**🔴 反复更新失败的 hash **(严重问题)")
        lines.append("```")
        for hash_prefix, count in sorted(gc_stat['repeated_failed_updates'].items(), key=lambda x: -x[1])[:10]:
            lines.append(f"{hash_prefix} ... → {count} 次")
        lines.append("```\n")
    else:
        lines.append("*无反复更新失败的情况*\n")
    
    lines.extend([
        "\n## 📈 性能基线\n\n",
        "### 各阶段耗时统计 (P95/P99)\n\n",
        "| Phase | Count | Avg | Max | P95 | P99 |",
        "|-------|-------|-----|-----|-----|-----|",
    ])
    
    for phase, stats in sorted(perf_stat['by_phase_stats'].items(), key=lambda x: -x[1]['avg_ms']):
        lines.append(
            f"| {phase} | {stats['count']:,} | {stats['avg_ms']:6.1f}ms | {stats['max_ms']:6.1f}ms | {stats['p95_ms']:6.1f}ms | {stats['p99_ms']:6.1f}ms |"
        )
    
    lines.extend([
        "\n### 🐌 Top 10 最慢操作\n\n",
        "| # | Trace ID | Phase | Duration | Error? |",
        "|---|----------|-------|----------|--------|",
    ])
    
    for i, op in enumerate(perf_stat['top_10_slowest'], 1):
        error_flag = "Yes" if op.get('error') else "No"
        trace_preview = op['traceId'][:8] + '...' if op.get('traceId') else 'N/A'
        lines.append(f"| {i} | `{trace_preview}` | {op['phase']} | {op['durationMs']:.1f}ms | {error_flag} |")
    
    # 生成问题与建议部分
    issues = []
    
    if heal_stat['critical']:
        issues.append({
            'title': 'Baseline 频繁悬空',
            'severity': '高',
            'description': '检测到超过 3 次 baseline 悬空或存在重复出现的 staleBaseline hash',
            'possible_causes': [
                'GC 保活集不完整（keepHashes() 未投影某些 hash）',
                'snapshot 拍摄失败（磁盘空间不足/I/O 错误）',
                'hasSnapshot() 假阴性（权限问题/git 损坏）',
            ],
            'recommended_actions': [
                '运行 `python3 shadow_git_diag.py --days 7` 观察趋势',
                '检查 GC 日志中的 skippedExamples，确认是否包含活跃会话的 baseline',
                '临时提高 ASSESS_TIMEOUT_MS（如果因超时导致拒绝）',
                '手动触发一次 GC 并观察 keptRefs 与 sessionCount 对比',
            ],
        })
    
    if gc_stat['critical']:
        severity = '极高' if gc_stat['repeated_failed_updates'] else '高'
        issues.append({
            'title': 'GC 保活集异常',
            'severity': severity,
            'description': '发现多个 hash 反复被跳过或 update-ref 失败',
            'possible_causes': [
                'KeepHashes() 逻辑存在 bug（漏投影某些台账字段）',
                'cat-file -e 验证失败（hash 已确实不存在）',
                'update-ref 权限问题或 git 仓库损坏',
            ],
            'recommended_actions': [
                '检查 changeTracker.ts 中 keepHashes() 实现',
                '对比 keptRefs 与当前会话数，确认一致性',
                '查看 GC 日志中的 stderr 输出，定位具体失败原因',
                '考虑重建该 root 的影子仓库（需谨慎）',
            ],
        })
    
    if diff_stat['error_rate_pct'] > 5:
        issues.append({
            'title': 'DiffStat 不可信结果频发',
            'severity': '中',
            'description': f'{diff_stat["error_rate_pct"]:.1f}% 的 diff 操作返回 ok=false',
            'possible_causes': [
                'baselineHash 悬空未被及时自愈',
                'ensure() 失败（工作区被拒绝）',
                'git 命令执行异常（版本兼容性问题）',
            ],
            'recommended_actions': [
                '观察是否在 heal 后立即出现 ok=false（时序问题，可忽略）',
                '检查 ensureLoaded() 自愈机制是否正常触发',
                '升级 git 到最新版本（需要 2.14+ 支持 --ignore-cr-at-eol）',
            ],
        })
    
    if issues:
        lines.extend([
            "\n## 🛠️ 关键问题与建议\n\n",
        ])
        
        for i, issue in enumerate(issues, 1):
            lines.append(f"### {i}. {issue['title']} (**{issue['severity']}**)\n")
            lines.append(issue['description'])
            
            lines.append("\n**可能原因**:\n")
            for cause in issue['possible_causes']:
                lines.append(f"- {cause}")
            
            lines.append("\n**建议行动**:\n")
            for action in issue['recommended_actions']:
                lines.append(f"- {action}")
            
            lines.append("")
    
    if not issues:
        lines.extend([
            "\n## ✅ 系统健康度良好\n\n",
            "未发现明显异常，影子 git 运行稳定。\n\n",
            "建议定期（每周/每月）运行本诊断工具进行巡检。\n",
        ])
    
    # 添加附录
    lines.extend([
        "\n## 📚 附录：诊断命令速查\n\n",
        "```bash\n",
        "# 实时查看今日日志\ntail -f ~/Library/Application\\ Support/CyberSlots/logs/shadow-git-$(date +%Y-%m-%d).jsonl\n",
        "\n",
        "# 按 scope 统计事件数\n",
        "cat logs/shadow-git-*.jsonl | jq -s 'group_by(.scope) | map({scope: .[0].scope, count: length})'\n",
        "\n",
        "# 查看最近 10 个错误事件\n",
        "grep '\"status\":\"error\"' logs/shadow-git-*.jsonl | tail -10 | jq '.'\n",
        "\n",
        "# 用 traceId 完整回溯链路\n",
        "TRACE_ID=\"abc123...\"\n",
        "grep \"$TRACE_ID\" logs/shadow-git-*.jsonl | jq '.'\n",
        "```\n",
        "\n",
        "---\n",
        "**报告生成器**: `scripts/shadow_git_diag.py` v1.0  \n",
        "**维护者**: CyberSlots Team  \n",
        f"**生成时间**: {datetime.now().isoformat()}\n",
    ])
    
    return '\n'.join(lines)


def main():
    parser = argparse.ArgumentParser(
        description='ShadowGit Log Analyzer - 自动生成诊断报告',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__
    )
    parser.add_argument('--days', type=int, default=1, 
                       help='Days to analyze (default: 1)')
    parser.add_argument('--output', type=str, 
                       help='Output markdown file (default: stdout)')
    parser.add_argument('--quiet', '-q', action='store_true',
                       help='Suppress progress output')
    
    args = parser.parse_args()
    
    if not args.quiet:
        print(f"🔍 Analyzing ShadowGit logs for the past {args.days} day(s)...")
    
    logs = load_logs(args.days)
    
    if not logs:
        print("❌ No logs found. Make sure ShadowGit observability is enabled.")
        print("   Check: src/main/index.ts calls enableObservability() on startup")
        return 1
    
    print(f"✅ Loaded {len(logs):,} events from {days} day(s)")
    
    try:
        report = generate_markdown_report(logs, args.days)
    except Exception as e:
        print(f"❌ Failed to generate report: {e}")
        import traceback
        traceback.print_exc()
        return 1
    
    if args.output:
        output_path = Path(args.output)
        output_path.write_text(report, encoding='utf-8')
        print(f"📝 Report written to: {output_path.resolve()}")
    else:
        print("\n" + "="*80)
        print(report)
        print("="*80)
    
    return 0


if __name__ == '__main__':
    exit(main())
