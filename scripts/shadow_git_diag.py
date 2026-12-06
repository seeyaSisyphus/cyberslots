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
import os
import re
import sys
from pathlib import Path
from datetime import datetime, timedelta
from collections import Counter, defaultdict
from typing import Dict, List, Any


def force_utf8_stdio() -> None:
    """把 stdout/stderr 固定成 UTF-8，避免 Windows 代码页把报告写崩。

    Windows 上 Python 3 只有在**控制台**里才默认 UTF-8；stdout 一旦被重定向成
    管道或文件（CI 捕获输出、`> report.md`、Electron 子进程读取），就会退回 ANSI
    代码页（cp1252 / cp936）。报告正文全是中文与 ✅📊 之类的符号，此时 `print`
    直接抛 UnicodeEncodeError，脚本以 exit 1 结束且 stdout 只剩半截。
    统一改成 UTF-8 + errors='replace'：读端按 UTF-8 解码即可拿到原文，个别无法
    编码的字符退化成替代符而不是整篇报告丢失；换行固定 '\n'，让三个平台产出
    同一份字节。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is None:  # 非 TextIOWrapper（如测试框架替换掉的流）：保持原样
            continue
        try:
            reconfigure(encoding='utf-8', errors='replace', newline='\n')
        except (ValueError, OSError):
            # 流已关闭或不支持重配置时不要让诊断工具自己崩掉。
            pass


def get_user_data_dir():
    """跨平台获取 userData 路径（CS_USER_DATA_DIR 优先，自动兼容槽位 HOME 隔离）。"""
    override = os.environ.get('CS_USER_DATA_DIR')
    if override:
        return Path(override)

    if sys.platform == 'darwin':  # macOS
        def_dir = Path.home() / 'Library/Application Support/CyberSlots'
    elif sys.platform == 'win32':
        appdata = os.environ.get('APPDATA') or str(Path.home() / 'AppData/Roaming')
        def_dir = Path(appdata) / 'CyberSlots'
    else:
        def_dir = Path.home() / '.config/CyberSlots'

    if not def_dir.exists():
        m = re.match(
            r'^(.*[/\\]CyberSlots)[/\\]antigravity[/\\]accounts[/\\][^/\\]+[/\\]home[/\\]?$',
            str(Path.home()),
        )
        if m:
            candidate = Path(m.group(1))
            if (candidate / 'sessions.json').exists() or (candidate / 'logs').exists():
                return candidate

    return def_dir


def load_logs(days: int = 1, quiet: bool = False) -> List[Dict[str, Any]]:
    """加载指定天数内的所有 JSONL 日志。"""
    base = get_user_data_dir() / 'logs'
    cutoff_date = (datetime.now() - timedelta(days=days)).date()
    logs = []

    if not base.exists():
        if not quiet:
            print(f"⚠️  Log directory not found: {base}")
        return []

    for f in sorted(base.glob('shadow-git-*.jsonl')):
        m = re.match(r'^shadow-git-(\d{4}-\d{2}-\d{2})$', f.stem)
        if not m:
            continue

        try:
            log_date = datetime.strptime(m.group(1), '%Y-%m-%d').date()
        except ValueError:
            continue

        if log_date >= cutoff_date:
            if not quiet:
                print(f"📖 Loading {f.name}...")
            # 显式 encoding + errors='replace'：日志按 UTF-8 落盘，但崩溃可能留下
            # 半截多字节序列，坏字节退化成替代符后该行按「无效 JSON」跳过，
            # 而不是整份诊断报告都拿不到。
            with open(f, encoding='utf-8', errors='replace') as fp:
                for line_num, line in enumerate(fp, 1):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        logs.append(json.loads(line))
                    except json.JSONDecodeError as e:
                        if not quiet:
                            print(f"⚠️  Skipping invalid JSON at {f.name}:{line_num}: {e}")

    return logs


def analyze_heal(logs: List[Dict]) -> Dict[str, Any]:
    """分析 baseline 自愈事件（严格区分真实悬空自愈与新会话首拍基线）。"""
    heal = [e for e in logs if e.get('scope') == 'heal']
    detect = [e for e in heal if e.get('phase') == 'detect']
    stale_detect = [e for e in detect if e.get('staleBaseline')]
    initial_shots = [e for e in detect if not e.get('staleBaseline')]
    reset = [e for e in heal if e.get('phase') == 'reset']

    # 统计重复出现的真实 staleBaseline
    stale_counter = Counter(e.get('staleBaseline', 'unknown') for e in stale_detect)
    repeated_stale = {h: c for h, c in stale_counter.items() if c > 1}

    return {
        'total': len(heal),
        'stale_detected': len(stale_detect),
        'initial_shots': len(initial_shots),
        'baselines_reset': len(reset),
        'repeated_stale_baselines': repeated_stale,
        'critical': len(stale_detect) > 3 or len(repeated_stale) > 2,
    }


def analyze_gc(logs: List[Dict]) -> Dict[str, Any]:
    """分析 GC 保活集投影（兼容 skippedHashes / skippedExamples 与 skippedCount）。"""
    gc_events = [e for e in logs if e.get('scope') == 'gc']
    create_refs = [e for e in gc_events if e.get('phase') == 'createRefs']

    skipped_counter = Counter()
    failed_updates_counter = Counter()
    total_skipped_count = 0

    for e in create_refs:
        total_skipped_count += int(e.get('skippedCount') or 0)
        samples = e.get('skippedHashes') or e.get('skippedExamples') or []
        for ex in samples:
            s = str(ex)
            hash_prefix = s.split('...')[0] if '...' in s else s
            if 'update-ref failed' in s:
                failed_updates_counter[hash_prefix] += 1
            else:
                skipped_counter[hash_prefix] += 1

        for fu in e.get('failedUpdatesExamples', []):
            s = str(fu)
            hash_prefix = s.split('...')[0] if '...' in s else s
            failed_updates_counter[hash_prefix] += 1

    repeated_skips = {h: c for h, c in skipped_counter.items() if c > 1}
    repeated_failed = {h: c for h, c in failed_updates_counter.items() if c > 1}

    return {
        'gc_operations': len(gc_events),
        'create_refs_ops': len(create_refs),
        'total_skipped_count': total_skipped_count,
        'unique_skipped': len(skipped_counter),
        'unique_failed_updates': len(failed_updates_counter),
        'repeated_skips': repeated_skips,
        'repeated_failed_updates': repeated_failed,
        'critical': len(repeated_skips) > 5 or len(failed_updates_counter) > 0,
    }


def analyze_diff_stat(logs: List[Dict]) -> Dict[str, Any]:
    """分析 diffStat 可信度（注意：<2000ms 成功样本默认不落盘）。"""
    diff_events = [e for e in logs if e.get('scope') == 'diff']
    ok_false = [e for e in diff_events if e.get('ok') is False]
    status_errors = [e for e in diff_events if e.get('status') == 'error']
    slow_diffs = [e for e in diff_events if (e.get('durationMs') or 0) >= 2000]
    untrustworthy = [e for e in diff_events if e.get('ok') is False or e.get('status') == 'error']

    by_phase = Counter(e.get('phase') for e in untrustworthy)

    return {
        'total_logged': len(diff_events),
        'ok_false': len(ok_false),
        'status_errors': len(status_errors),
        'slow_diffs': len(slow_diffs),
        'untrustworthy': len(untrustworthy),
        'by_phase': dict(by_phase),
        'examples': untrustworthy[:5],
    }


def analyze_performance(logs: List[Dict]) -> Dict[str, Any]:
    """分析各阶段性能基线（按 scope/phase 区分）。"""
    events_with_duration = [e for e in logs if e.get('durationMs') is not None]

    by_phase = defaultdict(list)
    for e in events_with_duration:
        key = f"{e.get('scope', 'unknown')}/{e.get('phase', 'unknown')}"
        by_phase[key].append(e['durationMs'])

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

    sorted_by_duration = sorted(events_with_duration, key=lambda x: x['durationMs'], reverse=True)
    top_slow = sorted_by_duration[:10]

    return {
        'total_with_duration': len(events_with_duration),
        'by_phase_stats': stats,
        'top_10_slowest': [
            {
                'traceId': e.get('traceId', 'N/A'),
                'scope': e.get('scope', 'unknown'),
                'phase': e.get('phase', 'unknown'),
                'durationMs': e['durationMs'],
                'sessionId': e.get('sessionId'),
                'caller': e.get('caller'),
                'error': e.get('error', None),
            }
            for e in top_slow
        ],
    }


def analyze_verify(logs: List[Dict]) -> Dict[str, Any]:
    """分析回合末 E2 回执核验统计（verify/turnScan）。"""
    events = [e for e in logs if e.get('scope') == 'verify' and e.get('phase') == 'turnScan']
    verified = sum(int(e.get('verifiedCount') or 0) for e in events)
    mismatch = sum(int(e.get('mismatchCount') or 0) for e in events)
    unknown = sum(int(e.get('unknownCount') or 0) for e in events)
    reason_counter: Counter = Counter()
    for e in events:
        reasons = e.get('unknownByReason')
        if isinstance(reasons, dict):
            for k, v in reasons.items():
                reason_counter[str(k)] += int(v or 0)
    total = verified + mismatch + unknown
    rate = (verified / total * 100.0) if total > 0 else 0.0
    return {
        'events': len(events),
        'verified_count': verified,
        'mismatch_count': mismatch,
        'unknown_count': unknown,
        'total_e2': total,
        'verified_rate_pct': rate,
        'unknown_by_reason': dict(reason_counter),
    }


def analyze_metrics(logs: List[Dict]) -> Dict[str, Any]:
    """分析周期性全局指标快照（补齐 <2000ms 快速 diff 的全局分母）。"""
    events = [e for e in logs if e.get('scope') == 'metrics' and e.get('phase') == 'summary']
    total_ops = sum(int(e.get('totalOps') or 0) for e in events)
    ok_ops = sum(int(e.get('okOps') or 0) for e in events)
    error_ops = sum(int(e.get('errorOps') or 0) for e in events)
    diff_total = sum(int(e.get('diffTotalOps') or 0) for e in events)
    diff_ok = sum(int(e.get('diffOkOps') or 0) for e in events)
    diff_err = sum(int(e.get('diffErrorOps') or 0) for e in events)
    diff_slow = sum(int(e.get('diffSlowOps') or 0) for e in events)
    errors_by_phase: Counter = Counter()
    for e in events:
        ebp = e.get('errorsByPhase')
        if isinstance(ebp, dict):
            for k, v in ebp.items():
                errors_by_phase[str(k)] += int(v or 0)
    global_err_rate = (error_ops / total_ops * 100.0) if total_ops > 0 else 0.0
    diff_err_rate = (diff_err / diff_total * 100.0) if diff_total > 0 else 0.0
    return {
        'snapshots': len(events),
        'total_ops': total_ops,
        'ok_ops': ok_ops,
        'error_ops': error_ops,
        'global_error_rate_pct': global_err_rate,
        'diff_total_ops': diff_total,
        'diff_ok_ops': diff_ok,
        'diff_error_ops': diff_err,
        'diff_slow_ops': diff_slow,
        'diff_error_rate_pct': diff_err_rate,
        'errors_by_phase': dict(errors_by_phase),
    }


def analyze_ledger(logs: List[Dict]) -> Dict[str, Any]:
    """分析变更台账读写损坏与隔离备份事件（scope=ledger）。"""
    events = [e for e in logs if e.get('scope') == 'ledger']
    load_errors = [e for e in events if e.get('phase') == 'load' and e.get('status') == 'error']
    persist_errors = [e for e in events if e.get('phase') == 'persist' and e.get('status') == 'error']
    backups = [str(e.get('backup')) for e in events if e.get('backup')]
    return {
        'total': len(events),
        'load_errors': len(load_errors),
        'persist_errors': len(persist_errors),
        'backups': backups[:10],
        'samples': (load_errors + persist_errors)[:5],
    }


def generate_markdown_report(logs: List[Dict], days: int) -> str:
    """生成完整的 Markdown 诊断报告。"""
    
    heal_stat = analyze_heal(logs)
    gc_stat = analyze_gc(logs)
    diff_stat = analyze_diff_stat(logs)
    perf_stat = analyze_performance(logs)
    verify_stat = analyze_verify(logs)
    metrics_stat = analyze_metrics(logs)
    ledger_stat = analyze_ledger(logs)
    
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
        f"- **自愈/首拍事件总数**: {heal_stat['total']:,}",
        f"- **检测到悬空自愈**: {heal_stat['stale_detected']:,}",
        f"- **新会话首拍基线**: {heal_stat['initial_shots']:,}",
        f"- **基线写入/重置 (reset)**: {heal_stat['baselines_reset']:,}",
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
        f"- **GC 事件数**: {gc_stat['gc_operations']:,}",
        f"- **创建 Refs 操作**: {gc_stat['create_refs_ops']:,}",
        f"- **累计 skippedCount**: {gc_stat['total_skipped_count']:,}",
        f"- **样本唯一跳过的 hash**: {gc_stat['unique_skipped']:,}",
        f"- **唯一更新失败的 hash**: {gc_stat['unique_failed_updates']:,}",
    ])

    if gc_stat['repeated_skips']:
        lines.append("\n**⚠️ 反复跳过的 hash **(样本中重复出现)")
        lines.append("```")
        for hash_prefix, count in sorted(gc_stat['repeated_skips'].items(), key=lambda x: -x[1])[:10]:
            lines.append(f"{hash_prefix} ... → {count} 次")
        lines.append("```\n")

    if gc_stat['repeated_failed_updates'] or gc_stat['unique_failed_updates'] > 0:
        lines.append("\n**🔴 update-ref 失败的 hash **(严重问题)")
        lines.append("```")
        for hash_prefix, count in sorted(gc_stat['repeated_failed_updates'].items(), key=lambda x: -x[1])[:10]:
            lines.append(f"{hash_prefix} ... → {count} 次")
        lines.append("```\n")
    else:
        lines.append("*无 update-ref 失败的情况*\n")

    lines.extend([
        "\n## 🔍 DiffStat 可信度与采样说明\n\n",
        "> 注：`<2000ms` 的成功 `diff` 默认不落 JSONL（采样闸），故此处仅统计落盘的慢/异常样本，不能直接作为全量错误率分母。\n",
        f"- **落盘 Diff 事件**: {diff_stat['total_logged']:,}",
        f"- **不可信 / 失败数 (`ok=false` 或 `status=error`)**: {diff_stat['untrustworthy']:,}（`ok=false`: {diff_stat['ok_false']:,} / `error`: {diff_stat['status_errors']:,}）",
        f"- **慢 Diff 样本 (`>=2000ms`)**: {diff_stat['slow_diffs']:,}",
    ])

    if metrics_stat['snapshots'] > 0:
        lines.extend([
            "\n### 📊 全局操作指标分母 (`metrics/summary`)\n\n",
            f"- **指标快照次数**: {metrics_stat['snapshots']:,}",
            f"- **全量已结束操作**: {metrics_stat['total_ops']:,}（成功 {metrics_stat['ok_ops']:,} / 失败 {metrics_stat['error_ops']:,}，错误率 {metrics_stat['global_error_rate_pct']:.2f}%）",
            f"- **全量 Diff 调用**: {metrics_stat['diff_total_ops']:,}（成功 {metrics_stat['diff_ok_ops']:,} / 失败 {metrics_stat['diff_error_ops']:,}，全局失败率 {metrics_stat['diff_error_rate_pct']:.2f}% / 慢样本 {metrics_stat['diff_slow_ops']:,}）",
        ])
        if metrics_stat['errors_by_phase']:
            phase_summary = ', '.join(
                f"{k}={v}" for k, v in sorted(metrics_stat['errors_by_phase'].items(), key=lambda x: -x[1])
            )
            lines.append(f"- **按 phase 失败分布**: `{phase_summary}`")

    lines.extend([
        "\n## ✅ E2 回执核验统计 (`verify/turnScan`)\n\n",
        f"- **核验轮次**: {verify_stat['events']:,}",
        f"- **字节级核验通过 (`verified`)**: {verify_stat['verified_count']:,} / {verify_stat['total_e2']:,}（通过率 {verify_stat['verified_rate_pct']:.1f}%）",
        f"- **内容不符/异常 (`mismatch`)**: {verify_stat['mismatch_count']:,}",
        f"- **退化未知 (`unknown`)**: {verify_stat['unknown_count']:,}",
    ])
    if verify_stat['unknown_by_reason']:
        reason_str = ', '.join(
            f"{k}={v}" for k, v in sorted(verify_stat['unknown_by_reason'].items(), key=lambda x: -x[1])
        )
        lines.append(f"- **Unknown 原因分布**: `{reason_str}`")

    if ledger_stat['total'] > 0:
        lines.extend([
            "\n## ⚠️ 变更台账异常 (`scope=ledger`)\n\n",
            f"- **读取损坏 (`load`)**: {ledger_stat['load_errors']:,}",
            f"- **原子落盘失败 (`persist`)**: {ledger_stat['persist_errors']:,}",
        ])
        if ledger_stat['backups']:
            lines.append(f"- **已隔离备份**: {', '.join(f'`{b}`' for b in ledger_stat['backups'])}")

    lines.extend([
        "\n## 📈 性能基线\n\n",
        "### 各阶段耗时统计 (P95/P99)\n\n",
        "| Scope/Phase | Count | Avg | Max | P95 | P99 |",
        "|-------------|-------|-----|-----|-----|-----|",
    ])

    for phase, stats in sorted(perf_stat['by_phase_stats'].items(), key=lambda x: -x[1]['avg_ms']):
        lines.append(
            f"| {phase} | {stats['count']:,} | {stats['avg_ms']:6.1f}ms | {stats['max_ms']:6.1f}ms | {stats['p95_ms']:6.1f}ms | {stats['p99_ms']:6.1f}ms |"
        )

    lines.extend([
        "\n### 🐌 Top 10 最慢操作\n\n",
        "| # | Trace ID | Session/Caller | Scope/Phase | Duration | Error? |",
        "|---|----------|----------------|-------------|----------|--------|",
    ])

    for i, op in enumerate(perf_stat['top_10_slowest'], 1):
        error_flag = "Yes" if op.get('error') else "No"
        trace_preview = op['traceId'][:8] + '...' if op.get('traceId') else 'N/A'
        sid_part = (op.get('sessionId') or '')[:8]
        caller_part = op.get('caller') or ''
        ctx_col = f"{sid_part or '-'} / {caller_part or '-'}" if (sid_part or caller_part) else '-'
        lines.append(
            f"| {i} | `{trace_preview}` | `{ctx_col}` | {op['scope']}/{op['phase']} | {op['durationMs']:.1f}ms | {error_flag} |"
        )

    # 生成问题与建议部分
    issues = []

    if heal_stat['critical']:
        issues.append({
            'title': 'Baseline 频繁悬空',
            'severity': '高',
            'description': '检测到超过 3 次真实 baseline 悬空自愈或存在重复出现的 staleBaseline hash',
            'possible_causes': [
                'GC 保活集不完整（keepHashes() 未投影某些 hash）',
                'worktree 合流回源 / 换根未重置变更台账',
                'snapshot 拍摄失败（磁盘空间不足/I/O 错误）',
            ],
            'recommended_actions': [
                '运行 `python3 scripts/shadow_git_diag.py --days 7` 观察趋势',
                '运行 `node scripts/check-shadow-baselines.mjs --days 7` 检查悬空会话归属',
                '检查 GC 日志中的 skippedHashes，确认是否包含活跃会话的 baseline',
            ],
        })

    if gc_stat['critical']:
        severity = '极高' if gc_stat['unique_failed_updates'] > 0 else '高'
        issues.append({
            'title': 'GC 保活集异常',
            'severity': severity,
            'description': '发现多个 hash 反复被跳过或 update-ref 失败',
            'possible_causes': [
                'KeepHashes() 逻辑存在 bug（漏投影某些台账字段）',
                'cat-file -e 验证失败（已归档历史会话残余悬空 hash）',
                'update-ref 权限问题或 git 仓库损坏',
            ],
            'recommended_actions': [
                '检查 changeTracker.ts 中 keepHashes() 实现',
                '用 check-shadow-baselines.mjs 区分未归档/已归档悬空会话',
                '查看 GC 日志中的 error 输出，定位具体失败原因',
            ],
        })

    if diff_stat['untrustworthy'] > 5 or metrics_stat['diff_error_ops'] > 5:
        issues.append({
            'title': 'DiffStat 不可信/失败样本偏多',
            'severity': '中',
            'description': f'检测到 {max(diff_stat["untrustworthy"], metrics_stat["diff_error_ops"])} 次 diff 操作返回 ok=false 或 status=error',
            'possible_causes': [
                'index.lock 残留阻塞并发 git add',
                'baselineHash 悬空或 worktree 换根后旧台账未清理',
                '工作区规模超限或瞬时超时',
            ],
            'recommended_actions': [
                '观察最近日期是否已随索引锁自愈收敛',
                '检查 ensureLoaded() / onTurnStart() 自愈机制与 rebindRoot 链路',
            ],
        })

    if verify_stat['mismatch_count'] > 0:
        issues.append({
            'title': 'E2 回执与磁盘现态不一致',
            'severity': '中',
            'description': f'检测到 {verify_stat["mismatch_count"]} 次 E2 回执字节重放与磁盘 afterHash 不一致',
            'possible_causes': [
                '共享工作区并发写入或后台 formatter 在回合结束前修改了同文件',
                '回执顺序/行尾归一化与实际落盘存在偏差',
            ],
            'recommended_actions': [
                '结合 logs 中的 verify 事件与对应 sessionId 检查并发会话',
            ],
        })

    if ledger_stat['load_errors'] + ledger_stat['persist_errors'] > 0:
        issues.append({
            'title': '变更台账损坏或写盘失败',
            'severity': '高',
            'description': f'检测到台账读取损坏 {ledger_stat["load_errors"]} 次、写盘失败 {ledger_stat["persist_errors"]} 次',
            'possible_causes': [
                '磁盘空间不足 / 权限受限 / 异常断电留下半截文件（已尝试保留 *.corrupt.bak）',
            ],
            'recommended_actions': [
                '运行 `node scripts/check-shadow-baselines.mjs` 检查损坏备份与影响会话',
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
    force_utf8_stdio()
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
    
    logs = load_logs(args.days, quiet=args.quiet)

    if not logs:
        print("❌ No logs found. Make sure ShadowGit observability is enabled.")
        print("   Check: src/main/index.ts calls enableObservability() on startup")
        return 1

    if not args.quiet:
        print(f"✅ Loaded {len(logs):,} events from {args.days} day(s)")
    
    try:
        report = generate_markdown_report(logs, args.days)
    except Exception as e:
        print(f"❌ Failed to generate report: {e}")
        import traceback
        traceback.print_exc()
        return 1
    
    if args.output:
        output_path = Path(args.output)
        # 显式 newline='\n'：Windows 的文本模式会把 '\n' 翻译成 '\r\n'，
        # 让同一份报告在不同平台上字节不一致（也污染 diff / 提交）。
        with open(output_path, 'w', encoding='utf-8', newline='\n') as fp:
            fp.write(report)
        print(f"📝 Report written to: {output_path.resolve()}")
    else:
        print("\n" + "="*80)
        print(report)
        print("="*80)
    
    return 0


if __name__ == '__main__':
    exit(main())
