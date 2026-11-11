/**
 * engineCliUpdateParsers — 一键升级的纯文本解析叶子。
 *
 * 从 `engineCliUpdate.ts` 抽出（该文件受 400 分支预算约束）：这里全是
 * 「把 CLI 输出读成事实」的无副作用函数，可在不 spawn、不读盘的前提下单测。
 * 编排层只负责调用，不复制判据。
 */
import { L } from '../i18n';

/** 自带更新器的检查结果（只用于原生/PATH 形态）。 */
export interface SelfCheckResult {
  /** 更新器报告的当前版本（可选，用于补齐快照缺失）。 */
  current?: string;
  /** 更新器报告的目标版本（可选；没有 check 能力时为空）。 */
  latest?: string;
  /** true = 明确有新版；false = 明确已最新；undefined = 输出不可解析。 */
  hasUpdate?: boolean;
}

/**
 * 解析 `omp update --check` 的输出（纯函数，导出供单测直接钉）。
 *
 * 真机实测（2026-10-19，omp/18.8.7）：
 *   Current version: 18.8.7
 *   New version available: 18.12.2
 * 已最新时输出 `Already up to date.`（无目标版本行）。输出可能带 ANSI 颜色，
 * 先剥掉再匹配；认不出返回 undefined（编排层按「可委托更新」处理，不编造目标）。
 */
export function parseOmpUpdateCheck(out: string): SelfCheckResult | undefined {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const stripV = (v: string | undefined): string | undefined => v?.replace(/^v/i, '');
  // 只取 semver 形状，避免把 `18.12.2.` 这类尾标点带进 compareVersions。
  const VERSION = String.raw`v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?`;
  const current = stripV(new RegExp(`Current version:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  const latest = stripV(new RegExp(`New version available:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  if (latest) return { current, latest, hasUpdate: true };
  // 只认完整的「已最新」行；`Not up to date` 这类否定句不能误判成已最新。
  // 允许行首状态符号（真机输出是 `✔ Already up to date`）。
  if (/^\s*[^\p{L}\p{N}]*\s*(?:already\s+up to date|(?:omp\s+)?is\s+up to date|up to date)\.?\s*$/imu.test(clean)) {
    return { current, latest: current, hasUpdate: false };
  }
  return current ? { current } : undefined;
}

/**
 * 解析 `qodercli update --check` 的输出（纯函数，导出供单测直接钉）。
 *
 * 真机实测（2026-11-10，qodercli/1.1.86，已是最新时）：
 *   Qoder CLI update (check only)
 *
 *   Checking for updates...
 *   Already at the latest version (1.1.86).
 * 有新版时的文案取自 1.1.86 二进制里的字符串 `Update available: `（是否同时打印
 * 当前版本未知），故只认目标版本，`current` 交给快照补齐。
 *
 * 认不出就返回 undefined：编排层按 `delegated` 处理，**不编造目标版本** ——
 * 一个假的「有新版」会换来一次假的升级与一次假回滚。
 */
export function parseQoderUpdateCheck(out: string): SelfCheckResult | undefined {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const VERSION = String.raw`v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?`;
  const upToDate = new RegExp(`already at the latest version\\s*\\(\\s*(${VERSION})\\s*\\)`, 'i').exec(clean);
  const upToDateVersion = upToDate?.[1];
  if (upToDateVersion) {
    const version = upToDateVersion.replace(/^v/i, '');
    return { current: version, latest: version, hasUpdate: false };
  }
  const availableVersion = new RegExp(`update available:\\s*(${VERSION})`, 'i').exec(clean)?.[1];
  if (availableVersion) return { latest: availableVersion.replace(/^v/i, ''), hasUpdate: true };
  return undefined;
}

/**
 * 把 npm 的 `ETARGET` 失败读成「镜像滞后」这一具体事实（读不出返回 undefined）。
 *
 * 只在自定义 registry 下给出提示：官方源报 ETARGET 就是版本真的不存在，
 * 编造「镜像没同步」会误导用户。
 */
export function explainNpmFailure(args: {
  stderr: string;
  registry: string;
  packageName?: string;
  target?: string;
  prefix?: string;
  allowScripts?: string;
}): string | undefined {
  const { stderr, registry, packageName, target, prefix, allowScripts } = args;
  if (!packageName) return undefined;
  if (registry.replace(/\/+$/, '') === 'https://registry.npmjs.org') return undefined;
  const missing = /notarget No matching version found for\s+((?:@[^\s@]+\/)?[^\s@]+)@([^\s]+)/.exec(stderr);
  if (!missing) return undefined;
  const missingName = missing[1] ?? '';
  const missingVersion = (missing[2] ?? '').replace(/[.,;:]+$/, '');
  if (!missingName || !missingVersion) return undefined;
  if (missingName === packageName) return undefined;
  const command =
    `npm_config_registry=https://registry.npmjs.org npm i -g --prefix "${prefix ?? '<npm 全局根>'}"` +
    `${allowScripts ? ` --allow-scripts=${allowScripts}` : ''} ${packageName}@${target ?? 'latest'}`;
  return L(
    `你的 npm 源（${registry}）还没同步 ${missingName}@${missingVersion}：上游已发版、镜像滞后，不是版本不存在。等镜像同步后重试；或本次临时改走官方源（postinstall 里的嵌套 npm 会继承这个环境变量）：\n${command}`,
    `Your npm registry (${registry}) has not synced ${missingName}@${missingVersion} yet — upstream is ahead of the mirror; the version does exist. Retry once the mirror catches up, or install from the official registry for this run (the nested npm in postinstall inherits the env var):\n${command}`,
  );
}
