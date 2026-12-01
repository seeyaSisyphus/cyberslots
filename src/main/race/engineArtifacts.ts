/**
 * 引擎私有工件解析 —— 赛马产物交接的兜底桥。
 *
 * omp plan 模式的模型惯于把方案写进 `local://<name>` 虚拟路径（真实落盘在
 * `~/.omp/agent/sessions/<工作区编码>/<时间戳>_<引擎会话id>/local/<name>`），
 * 而下一环节是另一个引擎进程，根本读不到这个引用 —— 2026-08-08 实测裁判
 * 把完整方案写进 local://fork-branch-plan.md 后正文只剩一句摘要，执行者
 * （codex）只能靠残篇实施。此处按引擎会话 id 定位工件目录、把全文内联回
 * 交接文本，让虚拟引用对下游变为可读。
 *
 * 解析失败（非 omp 会话 / 目录布局变化 / 文件不存在）时原文返回，由
 * finalPlanProblems 的虚拟引用门槛兜底触发裁判重出，两层防线不互相依赖。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { cutText } from '@shared/text';
import { L } from '../i18n';

/** 单个工件内联上限（字符）：防巨型文件把下游提示词撑爆。 */
const MAX_ARTIFACT_CHARS = 32_000;

/** 交接文本里的 omp local:// 引用（指向具体工件的才算，占位符示例忽略；
 *  字符集收紧到工件命名实际的 slug 字符，防中文标点被吞进引用名）。 */
const LOCAL_REF_RE = /\blocal:\/\/([A-Za-z0-9][A-Za-z0-9._~/-]*)/g;

export interface InlineArtifactsResult {
  text: string;
  /** 成功解析并内联的工件名（日志摘要用）。 */
  resolved: string[];
}

/**
 * 把文本中的 `local://<name>` 引用解析为引擎工件全文并追加到文末。
 * 找不到文件 / 非 omp 会话目录时原样返回（resolved 为空）。
 * sessionsRoot 可注入（单测用），默认 omp 的用户级会话根。
 */
export function inlineOmpLocalArtifacts(
  text: string,
  engineSessionId: string,
  sessionsRoot: string = join(homedir(), '.omp', 'agent', 'sessions'),
): InlineArtifactsResult {
  const names = [...text.matchAll(LOCAL_REF_RE)]
    .map((m) => m[1] ?? '')
    // 只取 basename：防 ../ 逃逸出 local 目录。
    .map((raw) => basename(raw))
    .filter((name, i, all) => name.length > 0 && all.indexOf(name) === i);
  if (!names.length || !engineSessionId || !existsSync(sessionsRoot)) return { text, resolved: [] };

  // 会话目录名 = <时间戳>_<引擎会话id>：按 id 后缀定位，不依赖工作区编码规则。
  const localDirs: string[] = [];
  for (const ws of readdirSync(sessionsRoot)) {
    try {
      for (const entry of readdirSync(join(sessionsRoot, ws))) {
        if (entry.endsWith(`_${engineSessionId}`)) localDirs.push(join(sessionsRoot, ws, entry, 'local'));
      }
    } catch {
      /* 非目录 / 不可读 → 跳过 */
    }
  }

  const resolved: string[] = [];
  let out = text;
  for (const name of names) {
    for (const dir of localDirs) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      try {
        const content = readFileSync(file, 'utf8');
        const cut = cutText(content, MAX_ARTIFACT_CHARS);
        const body =
          cut.length < content.length
            ? `${cut}\n${L(`…（工件过长，已截断至 ${cut.length} 字符）`, `… (artifact too long, truncated to ${cut.length} chars)`)}`
            : content;
        out += `\n\n${L(`【引擎工件全文 · local://${name}】`, `[Full Engine Artifact · local://${name}]`)}\n${body}`;
        resolved.push(name);
      } catch {
        /* 读失败按未解析处理 */
      }
      break;
    }
  }
  return { text: out, resolved };
}
