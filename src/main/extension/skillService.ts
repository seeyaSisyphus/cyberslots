/**
 * skillService — 统一扩展管理 Phase 2 主编排：托管 skill 注册表
 * （settings.skills，SSOT）+ 单点投影器（skillProjector）+ 发现列表
 * （slashService 全量扫描叠加托管标记）。
 *
 * 语义（方案 Phase 2）：
 * - 托管 skill 实体在 userData/skills/<name>/；启用 = 投影（symlink 优先、
 *   copy 回退）到目标目录，禁用 = 移除 origin 自证属于自己的投影（真禁用，
 *   不做「菜单隐藏」式的假禁用）；
 * - 目标目录表严格按 slashService 实测可见性矩阵（codex/kimi/claude/opencode
 *   本引擎目录 + generic ~/.agents/skills 跨引擎便捷项；omp 暂不开放）；
 * - 硬性安全：目标已存在非我方投影的真实目录 → 绝不覆盖，交 UI 三选
 *   （重命名安装 / 接管现有 / 取消）；清理只删自证且与 projections 清单
 *   吻合的产物，幂等可重建；
 * - skillManager flag 关闭 = 拒绝一切写操作（只读查询放行），已存在投影保持；
 * - 日志 scope 'extension'：只记 id/name/target/method/计数摘要，skill 正文
 *   与文件内容绝不落盘。
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { app } from 'electron';

import type {
  SkillInstallResult,
  SkillConflictAction,
  SkillOpResult,
  SkillProposalConflictCode,
  SkillProposalItemStatus,
  SkillProposalSaveFailureCode,
  SkillProposalSaveResult,
  SkillProposalTargetInfo,
  SkillProposalTargetOutcome,
  SkillStateItem,
  SlashItem,
} from '@shared/ipc';
import type { ManagedSkillEntry, EngineId, SkillTargetId } from '@shared/types';
import { isValidSkillName, SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import { rebuildSkillMd, validateProposal, type SkillProposalItem } from '@shared/skillProposal';

import { claudeConfigDir, codexHomeDir, kimiHomeDir } from '../config/engineConfigs';
import type { SettingsStore } from '../config/settings';
import { L } from '../i18n';
import { log } from '../log/logger';
import { listAllGlobalSkills, listSlashItems } from '../slash/slashService';
import { isSamePath } from '../util/pathFlavor';
import {
  computeContentHash,
  copyDirFiltered,
  hashFile,
  hashSkillMd,
  hashSkillMdText,
  installFromDir,
  installSkillFromContent,
  managedSkillsRoot,
  ORIGIN_MARKER,
  removeManagedDir,
  renameManagedDir,
  replaceFileAtomic,
  replaceSkillMdAtomic,
} from './skillStore';
import { skillProposalReceiptKey, SkillProposalReceipts } from './skillProposalReceipts';
import { defaultSkillTargetDir, project, projectionDrifted, unproject } from './skillProjector';

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function missingSkillMdText(kind: 'managed' | 'dir', name: string, withReinstallHint: boolean): string {
  if (kind === 'dir') {
    return L(
      `目录「${name}」已存在但缺少可读的 SKILL.md`,
      `Directory "${name}" already exists but is missing a readable SKILL.md`,
    );
  }
  return withReinstallHint
    ? L(
        `托管技能「${name}」缺少可读的 SKILL.md，请先在设置页重装`,
        `Managed skill "${name}" is missing a readable SKILL.md; please reinstall it in Settings`,
      )
    : L(
        `托管技能「${name}」缺少可读的 SKILL.md`,
        `Managed skill "${name}" is missing a readable SKILL.md`,
      );
}

function missingManagedDirText(name: string): string {
  return L(
    `托管技能「${name}」的目录缺失，请先在设置页重装`,
    `Directory for managed skill "${name}" is missing; please reinstall it in Settings`,
  );
}

function skillConflictText(kind: 'managedNew' | 'managedDiff' | 'dirDiff', name: string): string {
  switch (kind) {
    case 'managedNew':
      return L(
        `已存在同名技能「${name}」，v1 不覆盖；请在设置页处理`,
        `A skill named "${name}" already exists and v1 does not overwrite; please resolve it in Settings`,
      );
    case 'managedDiff':
      return L(
        `同名技能「${name}」已存在且内容不同；请在设置页处理`,
        `A skill named "${name}" already exists with different content; please resolve it in Settings`,
      );
    case 'dirDiff':
      return L(
        `同名目录「${name}」已存在且内容不同；请在设置页处理`,
        `Directory "${name}" already exists with different content; please resolve it in Settings`,
      );
  }
}

/** 一次请求内复用的技能扫描结果（批量状态查询只扫一次）。 */
type SkillScan = { items: SlashItem[] } | { error: string };

/** improvement 目标解析结果（save 与 status 共用）。 */
type ImprovementResolution =
  | {
      kind: 'managed';
      entry: ManagedSkillEntry;
      dir: string;
      name: string;
      canonical: string;
      currentHash?: string;
    }
  | {
      kind: 'discovered';
      item: SlashItem;
      file: string;
      name: string;
      mode: number;
      canonical: string;
      currentHash?: string;
    }
  | {
      error: {
        code: SkillProposalSaveFailureCode;
        reason:
          | 'not-found'
          | 'managed-projection'
          | 'target-missing'
          | 'not-writable'
          | 'invalid-proposal'
          | 'scan-error';
        message: string;
      };
    };

/** 状态查询入口（主进程只读；渲染层只传定位信息）。 */
export interface SkillProposalStatusInput {
  sessionId: string;
  messageId: string;
  index: number;
  proposal: SkillProposalItem;
  /** 会话工作目录（解析项目级发现技能用；'' = 纯聊天，仅全局技能）。 */
  cwd?: string;
  /** 会话引擎（与斜线菜单可见性同源；缺省按 claude 处理）。 */
  engine?: EngineId;
  /** 多根工作区的额外根（与 slashList 同源，避免额外根里的技能解析不到）。 */
  extraRoots?: string[];
}

/** 技能提案保存入口（IPC / 远程 RPC 共用）。
 *
 * `proposal` 必须来自主进程回读的权威消息（渲染层传入的正文不可信）；
 * 服务层仍会再做一次 `validateProposal` 兜底。 */
export interface SkillProposalSaveInput extends SkillProposalStatusInput {
  /** 请求投影的目标；空 = 默认 claude。 */
  targets: SkillTargetId[];
  /** 状态查询返回的当前目标 hash；improvement 保存前复核（缺省 = 跳过）。 */
  expectedHash?: string;
}

/** 目标归一化：只认已知目标、去重；空 = 默认 claude（不隐式全量投影）。 */
function normalizeSaveTargets(targets: SkillTargetId[]): SkillTargetId[] {
  const out: SkillTargetId[] = [];
  for (const t of Array.isArray(targets) ? targets : []) {
    if (SKILL_TARGET_IDS.includes(t) && !out.includes(t)) out.push(t);
  }
  return out.length ? out : ['claude'];
}

/** engines 布尔集里显式为 true 的目标（显式勾选才投影，无隐式全量）。 */
function enabledTargets(entry: ManagedSkillEntry): SkillTargetId[] {
  return SKILL_TARGET_IDS.filter((t) => entry.engines[t] === true);
}

export class SkillService {
  private receiptsStore?: SkillProposalReceipts;
  /** 保存串行队列：双端并发保存同一提案时，第二个在锁内重解析并返回 alreadySaved。 */
  private saveQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly settings: SettingsStore,
    receipts?: SkillProposalReceipts,
  ) {
    this.receiptsStore = receipts;
  }

  /** 回执 store 懒初始化：构造函数保持无 electron 副作用（测试可直接 new）。 */
  private receipts(): SkillProposalReceipts {
    return (this.receiptsStore ??= new SkillProposalReceipts(app.getPath('userData')));
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.saveQueue.catch(() => {}).then(fn);
    this.saveQueue = run.catch(() => {});
    return run;
  }

  private root(): string {
    return managedSkillsRoot(app.getPath('userData'));
  }

  private resolver(): ReturnType<typeof defaultSkillTargetDir> {
    return defaultSkillTargetDir(homedir(), codexHomeDir(), kimiHomeDir(), claudeConfigDir());
  }

  private entries(): ManagedSkillEntry[] {
    return this.settings.get().skills;
  }

  private mustFind(id: string): ManagedSkillEntry {
    const entry = this.entries().find((e) => e.id === id);
    if (!entry) throw new Error(L(`托管 skill 不存在：${id}`, `Managed skill does not exist: ${id}`));
    return entry;
  }

  private saveEntry(updated: ManagedSkillEntry): void {
    this.settings.set({ skills: this.entries().map((e) => (e.id === updated.id ? updated : e)) });
  }

  private srcDir(entry: ManagedSkillEntry): string {
    return join(this.root(), entry.name);
  }

  /** flag 门：关闭时拒绝一切写操作（只读查询放行）。 */
  private ensureOn(): void {
    if (!this.settings.get().skillManager) {
      throw new Error(L('skill 管理器已关闭（settings.skillManager=false）', 'Skill manager is disabled (settings.skillManager=false)'));
    }
  }

  // ------------------------------------------------------------ 只读查询

  /** 托管列表 + 运行态：copy 投影漂移（托管目录与副本内容不一致）/ 托管目录缺失。 */
  async state(): Promise<SkillStateItem[]> {
    const out: SkillStateItem[] = [];
    for (const entry of this.entries()) {
      const missing = !existsSync(this.srcDir(entry));
      const driftedTargets: SkillTargetId[] = [];
      for (const rec of entry.projections) {
        if (rec.method === 'copy' && (await projectionDrifted(rec.path, 'copy', entry.contentHash))) {
          driftedTargets.push(rec.target);
        }
      }
      out.push({ entry, driftedTargets, missing });
    }
    return out;
  }

  /** 发现列表（引擎自管，只读）：全量扫描项中剔除我方投影
   *  （symlink 项 realpath 在托管根内；copy 项带 .cyberslots-origin.json 标记）。 */
  async discovered(): Promise<SlashItem[]> {
    const items = await listAllGlobalSkills(this.root());
    return items.filter(
      (it) => !it.managed && !existsSync(join(dirname(it.path), '.cyberslots-origin.json')),
    );
  }

  // ------------------------------------------------------------ 安装 / 接管

  /** 从本地目录安装为托管 skill（拷贝进 userData/skills；engines 全不勾选，
   *  由用户显式启用后才投影 —— 新条目默认不挂载）。 */
  async install(srcDir: string): Promise<SkillInstallResult> {
    try {
      this.ensureOn();
      const installed = await installFromDir(app.getPath('userData'), srcDir);
      const entry: ManagedSkillEntry = {
        id: randomUUID(),
        name: installed.name,
        description: installed.description,
        engines: {},
        contentHash: installed.contentHash,
        installedAt: Date.now(),
        projections: [],
      };
      this.settings.set({ skills: [...this.entries(), entry] });
      log.info('extension', 'skill installed', { id: entry.id, name: entry.name });
      return { ok: true, entry };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }

  /** 接管发现 skill：复制进托管目录转为受管（引擎目录里的原目录不动）。 */
  adopt(path: string): Promise<SkillInstallResult> {
    return this.install(path);
  }

  // ------------------------------------------------------------ 元数据 / 启停

  /** 更新名称/描述。改名 = 先移除全部投影 → 改目录名 → 按启用位重建投影。 */
  async updateMeta(id: string, patch: { name?: string; description?: string }): Promise<SkillOpResult> {
    try {
      this.ensureOn();
      const entry = this.mustFind(id);
      const nextName = patch.name?.trim() || entry.name;
      const nextDesc = patch.description ?? entry.description;
      if (nextName !== entry.name) {
        if (!isValidSkillName(nextName)) throw new Error(L(`非法名称：${nextName}`, `Invalid name: ${nextName}`));
        if (this.entries().some((e) => e.id !== id && e.name === nextName)) {
          throw new Error(L(`名称已存在：${nextName}`, `Name already exists: ${nextName}`));
        }
      }
      if (nextName === entry.name && nextDesc === entry.description) return { ok: true };
      if (nextName === entry.name) {
        this.saveEntry({ ...entry, description: nextDesc });
        return { ok: true };
      }
      const targets = enabledTargets(entry);
      await this.unprojectAll(entry);
      await renameManagedDir(app.getPath('userData'), entry.name, nextName);
      const updated: ManagedSkillEntry = { ...entry, name: nextName, description: nextDesc, projections: [] };
      for (const target of targets) {
        const outcome = await project(updated, {
          srcDir: this.srcDir(updated),
          destDir: join(this.resolver()(target), nextName),
          target,
        });
        if (outcome.status === 'conflict') {
          // 改名后新名在某目标撞上真实目录：跳过该目标（ engines 位已在下方
          // 按实际投影结果重算），用户在列表里可再处理。
          log.warn('extension', 're-project after rename hit conflict, target left disabled', { id, target });
          continue;
        }
        updated.projections.push(outcome.record);
      }
      const engines: ManagedSkillEntry['engines'] = {};
      for (const p of updated.projections) engines[p.target] = true;
      updated.engines = engines;
      this.saveEntry(updated);
      log.info('extension', 'skill renamed', { id, name: nextName, reprojected: updated.projections.length });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }

  /** 启停投影目标：启用 = 投影（冲突返回 conflict 供 UI 三选）；禁用 = 移除
   *  origin 自证属于自己的投影（自证失败绝不删，记 warn 并清清单条目）。 */
  async setTarget(id: string, target: SkillTargetId, enabled: boolean): Promise<SkillOpResult> {
    try {
      this.ensureOn();
      const entry = this.mustFind(id);
      if (enabled) {
        const outcome = await project(entry, {
          srcDir: this.srcDir(entry),
          destDir: join(this.resolver()(target), entry.name),
          target,
        });
        if (outcome.status === 'conflict') {
          log.warn('extension', 'skill projection conflict (foreign dir exists, not overwritten)', { id, target, path: outcome.path });
          return { ok: false, conflict: { target, path: outcome.path } };
        }
        this.saveEntry({
          ...entry,
          engines: { ...entry.engines, [target]: true },
          projections: [...entry.projections.filter((p) => p.target !== target), outcome.record],
        });
        log.info('extension', 'skill projected', { id, target, method: outcome.record.method, fallback: outcome.fallback });
      } else {
        const rec = entry.projections.find((p) => p.target === target);
        if (rec) {
          const r = await unproject(rec.path, this.root(), entry.id);
          if (r === 'skipped-foreign') {
            log.warn('extension', 'projection not removed: origin check failed', { id, target });
          }
        }
        this.saveEntry({
          ...entry,
          engines: { ...entry.engines, [target]: false },
          projections: entry.projections.filter((p) => p.target !== target),
        });
        log.info('extension', 'skill projection removed', { id, target, hadRecord: !!rec });
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }

  /** 冲突三选：重命名安装（改名后投影）/ 接管现有（目标目录内容并入托管）
   *  / 取消（不动）。 */
  async resolveConflict(id: string, target: SkillTargetId, action: SkillConflictAction, newName?: string): Promise<SkillOpResult> {
    if (action === 'cancel') return { ok: true };
    try {
      this.ensureOn();
      const entry = this.mustFind(id);
      if (action === 'rename-install') {
        const renamed = await this.updateMeta(id, { name: newName ?? '' });
        if (!renamed.ok) return renamed;
        return this.setTarget(id, target, true);
      }
      // adopt-existing：先把目标目录内容拷入临时目录并重算 hash（数据先保住），
      // 再替换托管目录、删原目录，最后投影回原位。一次性 UI 确认覆盖该语义。
      const destDir = join(this.resolver()(target), entry.name);
      const tmpDir = join(this.root(), `.adopt-${entry.id}`);
      await rm(tmpDir, { recursive: true, force: true });
      await copyDirFiltered(destDir, tmpDir);
      const hash = await computeContentHash(tmpDir);
      await removeManagedDir(app.getPath('userData'), entry.name);
      await rm(destDir, { recursive: true, force: true });
      await rename(tmpDir, this.srcDir(entry));
      this.saveEntry({ ...entry, contentHash: hash });
      log.info('extension', 'foreign dir adopted into managed skill', { id, target });
      return this.setTarget(id, target, true);
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }

  // ------------------------------------------------------------ 删除 / 重投影 / 清理

  /** 删除托管 skill：移除全部投影 + 删托管目录 + 删注册表条目。 */
  async delete(id: string): Promise<SkillOpResult> {
    try {
      this.ensureOn();
      const entry = this.mustFind(id);
      await this.unprojectAll(entry);
      await removeManagedDir(app.getPath('userData'), entry.name);
      this.settings.set({ skills: this.entries().filter((e) => e.id !== id) });
      log.info('extension', 'skill deleted', { id, name: entry.name });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }

  /** 一键重投影（copy 漂移修复）：重算托管 hash → 移除旧投影 → 重新投影。
   *  target 省略 = 全部已启用目标。 */
  async reproject(id: string, target?: SkillTargetId): Promise<SkillOpResult> {
    try {
      this.ensureOn();
      let current = this.mustFind(id);
      const hash = await computeContentHash(this.srcDir(current));
      if (hash && hash !== current.contentHash) current = { ...current, contentHash: hash };
      const targets = target ? [target] : enabledTargets(current);
      for (const t of targets) {
        const rec = current.projections.find((p) => p.target === t);
        if (rec) await unproject(rec.path, this.root(), current.id);
        current = { ...current, projections: current.projections.filter((p) => p.target !== t) };
        const outcome = await project(current, {
          srcDir: this.srcDir(current),
          destDir: join(this.resolver()(t), current.name),
          target: t,
        });
        if (outcome.status === 'conflict') {
          this.saveEntry(current);
          return { ok: false, conflict: { target: t, path: outcome.path } };
        }
        current = { ...current, projections: [...current.projections, outcome.record] };
      }
      this.saveEntry(current);
      log.info('extension', 'skill reprojected', { id, targets: targets.length });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: msgOf(err) };
    }
  }

  /** 清理全部投影（一键）：按 projections 清单逐一 origin 校验后删除，幂等
   *  可重建（engines 启用位保留；skipped-foreign 的清单条目保留并记 warn）。 */
  async cleanupAll(): Promise<{ ok: boolean; removed: number; error?: string }> {
    try {
      this.ensureOn();
      let removed = 0;
      for (const entry of this.entries()) {
        const kept = [];
        for (const rec of entry.projections) {
          const r = await unproject(rec.path, this.root(), entry.id);
          if (r === 'removed') removed++;
          if (r === 'skipped-foreign') {
            kept.push(rec);
            log.warn('extension', 'projection not removed in cleanup: origin check failed', { id: entry.id, target: rec.target });
          }
        }
        if (kept.length !== entry.projections.length) this.saveEntry({ ...entry, projections: kept });
      }
      log.info('extension', 'all skill projections cleaned up', { removed });
      return { ok: true, removed };
    } catch (err) {
      return { ok: false, removed: 0, error: msgOf(err) };
    }
  }

  // ------------------------------------------------------------ 技能提案保存

  /**
   * 保存 Claude `ProposeSkills` 提案（主进程权威链路）。
   *
   * 语义：
   *  - new：canonical SKILL.md → 同盘 staging → 原子 rename 到托管目录 → 登记
   *    `settings.skills` → 按 targets 投影（默认 claude）。同名且 SKILL.md 内容
   *    相同 = already-saved（幂等）；同名但内容不同 = conflict-name，v1 明确拒绝，
   *    不覆盖既有技能（指引用户去设置页处理）。
   *  - improvement：target 必须是托管技能或当前会话可见的项目/全局发现技能
   *    （**target 是保存身份**；name 仅展示，不要求与 target 相同）；托管目标
   *    原子替换 SKILL.md，发现技能就地原子替换；保留附件、更新 contentHash。
   *  - 投影冲突/部分成功如实返回逐 target 结果，**绝不把部分成功当成功**。
   *
   * 日志只记定位信息与结果（sessionId/messageId/index/name/kind/targets），
   * 不记 description / skillMd / evidence。
   */
  async saveProposal(input: SkillProposalSaveInput): Promise<SkillProposalSaveResult> {
    return this.serialize(() => this.saveProposalSerialized(input));
  }

  private async saveProposalSerialized(input: SkillProposalSaveInput): Promise<SkillProposalSaveResult> {
    const { sessionId, messageId, index } = input;
    const logBase = { sessionId, messageId, index };
    try {
      if (!this.settings.get().skillManager) {
        log.warn('extension', 'skill proposal save rejected: manager off', logBase);
        return {
          ok: false,
          code: 'manager-off',
          error: L('skill 管理器已关闭，无法保存技能提案', 'Skill manager is disabled; cannot save skill proposal'),
        };
      }
      const proposal = validateProposal(input.proposal);
      if (!proposal) {
        log.warn('extension', 'skill proposal save rejected: invalid proposal', logBase);
        return {
          ok: false,
          code: 'invalid-proposal',
          error: L('提案内容不合法，无法保存', 'Invalid proposal content; cannot save'),
        };
      }
      const targets = normalizeSaveTargets(input.targets);
      const result =
        proposal.kind === 'new'
          ? await this.saveNewProposal(proposal, targets, logBase, input)
          : await this.saveImprovementProposal(proposal, targets, logBase, input);
      if (result.ok) {
        log.info('extension', 'skill proposal saved', {
          ...logBase,
          name: proposal.name,
          kind: proposal.kind,
          targets: targets.join(','),
          alreadySaved: result.alreadySaved,
          projected: result.targets.length,
        });
      } else {
        log.warn('extension', 'skill proposal save failed', {
          ...logBase,
          name: proposal.name,
          kind: proposal.kind,
          code: result.code,
        });
      }
      return result;
    } catch (err) {
      log.error('extension', 'skill proposal save error', logBase, err);
      return { ok: false, code: 'io-error', error: msgOf(err) };
    }
  }

  private async saveNewProposal(
    proposal: SkillProposalItem,
    targets: SkillTargetId[],
    logBase: { sessionId: string; messageId: string; index: number },
    input: SkillProposalSaveInput,
  ): Promise<SkillProposalSaveResult> {
    const canonical = rebuildSkillMd(proposal.name, proposal.description, proposal.skillMd);
    // 与 improvement 查找/斜线菜单去重同口径（大小写不敏感）：否则 `Foo` 已存在时
    // 再以 `foo` 新建会 miss 冲突检查，注册出大小写变体双条目。
    const existing = this.entries().find((e) => e.name.toLowerCase() === proposal.name.toLowerCase());
    if (existing) {
      // 只有 SKILL.md 文件 hash 相同才算 already-saved；目录 hash 含附件，不能拿来判。
      const currentHash = await hashSkillMd(this.srcDir(existing));
      if (!currentHash) {
        return {
          ok: false,
          code: 'not-managed',
          error: missingSkillMdText('managed', existing.name, true),
        };
      }
      if (currentHash === hashSkillMdText(canonical)) {
        this.receipts().record(skillProposalReceiptKey(input.sessionId, input.messageId, input.index), {
          entryId: existing.id,
          savedAt: Date.now(),
        });
        const outcomes = await this.applyProposalTargets(existing.id, targets);
        return this.finishProposalOutcome(existing, outcomes, true);
      }
      log.warn('extension', 'skill proposal rejected: name conflict (not overwritten)', {
        ...logBase,
        name: proposal.name,
      });
      return {
        ok: false,
        code: 'conflict-name',
        error: skillConflictText('managedNew', proposal.name),
      };
    }
    let installed: { name: string; contentHash: string; dir: string };
    try {
      installed = await installSkillFromContent(app.getPath('userData'), proposal.name, canonical);
    } catch (err) {
      const message = msgOf(err);
      if (/(已存在|already exists)/i.test(message)) {
        // 目录在但注册表没有条目 = 上次 install 成功后登记前崩溃留下的孤儿。
        // 若目录里的 SKILL.md 与本次 canonical 完全一致，直接补登记（adopt），
        // 否则维持 v1 的同名冲突拒绝（绝不覆盖用户内容）。
        const dir = join(managedSkillsRoot(app.getPath('userData')), proposal.name);
        const existingHash = await hashSkillMd(dir);
        if (existingHash && existingHash === hashSkillMdText(canonical)) {
          const contentHash = await computeContentHash(dir);
          if (contentHash) {
            const adopted: ManagedSkillEntry = {
              id: randomUUID(),
              name: proposal.name,
              description: proposal.description,
              engines: {},
              contentHash,
              installedAt: Date.now(),
              projections: [],
            };
            this.settings.set({ skills: [...this.entries(), adopted] });
            this.receipts().record(skillProposalReceiptKey(input.sessionId, input.messageId, input.index), {
              entryId: adopted.id,
              savedAt: Date.now(),
            });
            const outcomes = await this.applyProposalTargets(adopted.id, targets);
            log.info('extension', 'skill proposal adopted orphaned managed dir', {
              ...logBase,
              name: proposal.name,
            });
            return this.finishProposalOutcome(adopted, outcomes, true);
          }
        }
        return {
          ok: false,
          code: 'conflict-name',
          error: L(`已存在同名技能「${proposal.name}」`, `A skill named "${proposal.name}" already exists`),
        };
      }
      throw err;
    }
    // 目录已落盘但登记失败时必须回滚，否则重试会命中「已存在」→ conflict-name，
    // 而设置页（只扫注册表）看不到它，用户没有恢复入口。
    if (!installed.contentHash) {
      await removeManagedDir(app.getPath('userData'), proposal.name).catch(() => {});
      throw new Error(L('技能目录内容 hash 计算失败', 'Failed to compute content hash for skill directory'));
    }
    const entry: ManagedSkillEntry = {
      id: randomUUID(),
      name: installed.name,
      description: proposal.description,
      engines: {},
      contentHash: installed.contentHash,
      installedAt: Date.now(),
      projections: [],
    };
    try {
      this.settings.set({ skills: [...this.entries(), entry] });
    } catch (err) {
      await removeManagedDir(app.getPath('userData'), proposal.name).catch(() => {});
      throw err;
    }
    this.receipts().record(skillProposalReceiptKey(input.sessionId, input.messageId, input.index), {
      entryId: entry.id,
      savedAt: Date.now(),
    });
    const outcomes = await this.applyProposalTargets(entry.id, targets);
    return this.finishProposalOutcome(entry, outcomes, false);
  }

  private async saveImprovementProposal(
    proposal: SkillProposalItem,
    targets: SkillTargetId[],
    logBase: { sessionId: string; messageId: string; index: number },
    input: SkillProposalSaveInput,
  ): Promise<SkillProposalSaveResult> {
    const resolved = await this.resolveImprovementTarget(proposal, input);
    if ('error' in resolved) {
      return { ok: false, code: resolved.error.code, error: resolved.error.message };
    }
    if (resolved.kind === 'managed' && resolved.entry.name !== proposal.name) {
      log.info('extension', 'skill proposal improvement: display name differs from target', {
        ...logBase,
        name: proposal.name,
        target: resolved.entry.name,
      });
    }
    const canonicalHash = hashSkillMdText(resolved.canonical);
    const alreadySaved = !!resolved.currentHash && resolved.currentHash === canonicalHash;
    // 状态查询到用户确认之间目标被外部修改：保存前一刻复核，拒绝静默覆盖。
    // 复核与原子 rename 之间仍有极小窗口（已知残余风险）。
    if (!alreadySaved && input.expectedHash && resolved.currentHash && resolved.currentHash !== input.expectedHash) {
      return {
        ok: false,
        code: 'stale-target',
        error: L(
          '目标技能在确认后已被修改，请重新检查后再覆盖',
          'Target skill was modified after confirmation; please re-check before overwriting',
        ),
      };
    }
    const receiptKey = skillProposalReceiptKey(input.sessionId, input.messageId, input.index);
    if (resolved.kind === 'managed') {
      const { entry, dir } = resolved;
      if (!alreadySaved) {
        await replaceSkillMdAtomic(dir, resolved.canonical);
        const contentHash = await computeContentHash(dir);
        this.saveEntry({ ...entry, description: proposal.description, contentHash });
      } else {
        // 幂等重存也要对账：上次可能在「替换 SKILL.md 之后、saveEntry 之前」崩溃，
        // 注册表 contentHash 会永久陈旧（copy 投影被判 drift）。始终重算一次。
        const contentHash = await computeContentHash(dir);
        if (entry.description !== proposal.description || (contentHash && contentHash !== entry.contentHash)) {
          this.saveEntry({ ...entry, description: proposal.description, ...(contentHash ? { contentHash } : {}) });
        }
      }
      this.receipts().record(receiptKey, { entryId: entry.id, savedAt: Date.now() });
      const updated = this.mustFind(entry.id);
      const outcomes = await this.applyProposalTargets(updated.id, targets);
      return this.finishProposalOutcome(updated, outcomes, alreadySaved);
    }
    if (!alreadySaved) await replaceFileAtomic(resolved.file, resolved.canonical, resolved.mode);
    this.receipts().record(receiptKey, { targetPath: resolved.file, savedAt: Date.now() });
    log.info('extension', 'skill proposal improvement applied in place', {
      ...logBase,
      name: resolved.name,
      scope: resolved.item.scope,
      engine: resolved.item.engine,
      alreadySaved,
    });
    return {
      ok: true,
      inPlace: { name: resolved.name, path: resolved.file, scope: resolved.item.scope, engine: resolved.item.engine },
      targets: [],
      alreadySaved,
    };
  }

  /** 解析 improvement 目标（托管优先，其次项目/全局发现技能）。
   *
   *  保存与状态查询共用；canonical 一律用解析后的 `entry.name` / `item.name`
   *  （target 才是保存身份，`proposal.name` 只作展示）。 */
  private async resolveImprovementTarget(
    proposal: SkillProposalItem,
    input: SkillProposalStatusInput,
    scan?: SkillScan,
  ): Promise<ImprovementResolution> {
    const targetName = proposal.target ?? '';
    if (!targetName) {
      return {
        error: {
          code: 'invalid-proposal',
          reason: 'invalid-proposal',
          message: L('改进提案缺少 target', 'Improvement proposal is missing target'),
        },
      };
    }
    const entry = this.entries().find((e) => e.name.toLowerCase() === targetName.toLowerCase());
    if (entry) {
      const dir = this.srcDir(entry);
      if (!existsSync(dir)) {
        return {
          error: {
            code: 'not-managed',
            reason: 'target-missing',
            message: missingManagedDirText(targetName),
          },
        };
      }
      const canonical = rebuildSkillMd(entry.name, proposal.description, proposal.skillMd);
      const currentHash = await hashSkillMd(dir);
      if (!currentHash) {
        return {
          error: {
            code: 'not-managed',
            reason: 'target-missing',
            message: missingSkillMdText('managed', targetName, true),
          },
        };
      }
      return { kind: 'managed', entry, dir, name: entry.name, canonical, currentHash };
    }
    if (scan && 'error' in scan) {
      return {
        error: {
          code: 'io-error',
          reason: 'scan-error',
          message: L(`技能目录扫描失败：${scan.error}`, `Failed to scan skill directory: ${scan.error}`),
        },
      };
    }
    const items = scan ? scan.items : await this.scanSkills(input);
    const lower = targetName.toLowerCase();
    const item = items.find((it) => it.kind === 'skill' && !!it.path && it.name.toLowerCase() === lower);
    if (!item) {
      return {
        error: {
          code: 'not-managed',
          reason: 'not-found',
          message: L(
            `当前会话看不到技能「${targetName}」；请确认它存在于项目或全局技能目录`,
            `Skill "${targetName}" is not visible in the current session; verify it exists in the project or global skills directory`,
          ),
        },
      };
    }
    if (item.managed) {
      return {
        error: {
          code: 'not-managed',
          reason: 'managed-projection',
          message: L(
            `技能「${targetName}」是托管投影，但注册表条目未匹配；请在设置页处理`,
            `Skill "${targetName}" is a managed projection without a matching registry entry; please resolve it in Settings`,
          ),
        },
      };
    }
    if (this.hasProjectionOrigin(item.path)) {
      return {
        error: {
          code: 'not-managed',
          reason: 'managed-projection',
          message: L(
            `技能「${targetName}」是 CyberSlots 的投影副本，不能就地改进；请在设置页处理`,
            `Skill "${targetName}" is a CyberSlots projected copy and cannot be improved in place; please manage it in Settings`,
          ),
        },
      };
    }
    const file = item.path;
    if (!/\.md$/i.test(file)) {
      return {
        error: {
          code: 'not-writable',
          reason: 'not-writable',
          message: L(
            `技能「${targetName}」的来源不是 Markdown 文件，无法就地改进`,
            `Skill "${targetName}" source is not a Markdown file and cannot be improved in place`,
          ),
        },
      };
    }
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(file);
    } catch (err) {
      return {
        error: {
          code: 'not-writable',
          reason: 'not-writable',
          message: L(`技能文件不可读：${msgOf(err)}`, `Skill file is unreadable: ${msgOf(err)}`),
        },
      };
    }
    // lstat：符号链接的 isFile() 为 false，和目录/设备等非普通文件一并拒绝。
    if (!stat.isFile()) {
      return {
        error: {
          code: 'not-writable',
          reason: 'not-writable',
          message: L(
            '技能文件不是常规文件（可能是符号链接），拒绝覆盖',
            'Skill file is not a regular file (may be a symlink); overwrite rejected',
          ),
        },
      };
    }
    const canonical = rebuildSkillMd(item.name, proposal.description, proposal.skillMd);
    const currentHash = await hashFile(file);
    if (!currentHash) {
      return {
        error: {
          code: 'not-writable',
          reason: 'not-writable',
          message: L(`技能文件不可读：${file}`, `Skill file is unreadable: ${file}`),
        },
      };
    }
    return { kind: 'discovered', item, file, name: item.name, mode: stat.mode, canonical, currentHash };
  }

  /** 单条状态查询（只读）：save 与 status 共用 resolver 与 canonical hash。 */
  async proposalStatus(input: SkillProposalStatusInput, scan?: SkillScan): Promise<SkillProposalItemStatus> {
    const proposal = validateProposal(input.proposal);
    if (!proposal) {
      return {
        index: input.index,
        state: 'unsupported',
        reason: 'invalid-proposal',
        message: L('提案内容不合法', 'Invalid proposal content'),
      };
    }
    const receipt = this.receipts().get(skillProposalReceiptKey(input.sessionId, input.messageId, input.index));
    if (proposal.kind === 'new') return this.newProposalStatus(proposal, input.index, receipt);
    const resolved = await this.resolveImprovementTarget(proposal, input, scan);
    if ('error' in resolved) {
      if (resolved.error.reason === 'scan-error') {
        return { index: input.index, state: 'unknown', message: resolved.error.message };
      }
      const code: SkillProposalConflictCode =
        resolved.error.reason === 'managed-projection'
          ? 'managed-projection'
          : resolved.error.reason === 'target-missing'
            ? 'target-missing'
            : resolved.error.reason === 'not-writable'
              ? 'not-writable'
              : resolved.error.reason === 'invalid-proposal'
                ? 'invalid-proposal'
                : 'not-found';
      return { index: input.index, state: 'conflict', code, message: resolved.error.message };
    }
    const target: SkillProposalTargetInfo =
      resolved.kind === 'managed'
        ? { kind: 'managed', name: resolved.entry.name, path: resolved.dir }
        : {
            kind: 'discovered',
            name: resolved.item.name,
            scope: resolved.item.scope,
            engine: resolved.item.engine,
            path: resolved.file,
          };
    const canonicalHash = hashSkillMdText(resolved.canonical);
    if (resolved.currentHash && resolved.currentHash === canonicalHash) {
      const savedAt = receipt && this.receiptMatches(receipt, resolved) ? receipt.savedAt : undefined;
      return {
        index: input.index,
        state: 'saved',
        target,
        currentHash: resolved.currentHash,
        ...(savedAt ? { savedAt } : {}),
      };
    }
    if (receipt && this.receiptMatches(receipt, resolved)) {
      return {
        index: input.index,
        state: 'drifted',
        target,
        currentHash: resolved.currentHash ?? '',
        savedAt: receipt.savedAt,
        reason: 'content-changed',
      };
    }
    return { index: input.index, state: 'ready', target, currentHash: resolved.currentHash ?? '' };
  }

  /** 批量状态查询：同一请求内同根发现技能只扫一次；扫描失败只影响 discovered 项。 */
  async proposalStatusBatch(inputs: SkillProposalStatusInput[]): Promise<SkillProposalItemStatus[]> {
    if (inputs.length === 0) return [];
    const scans = new Map<string, SkillScan>();
    const managedNames = new Set(this.entries().map((entry) => entry.name.toLowerCase()));
    for (const input of inputs) {
      if (input.proposal.kind !== 'improvement') continue;
      // 托管目标由注册表直接解析，不需要扫项目/全局技能目录。
      if (managedNames.has((input.proposal.target ?? '').toLowerCase())) continue;
      const key = this.scanKey(input);
      if (scans.has(key)) continue;
      try {
        scans.set(key, { items: await this.scanSkills(input) });
      } catch (err) {
        scans.set(key, { error: msgOf(err) });
      }
    }
    const out: SkillProposalItemStatus[] = [];
    for (const input of inputs) {
      const scan = input.proposal.kind === 'improvement' ? scans.get(this.scanKey(input)) : undefined;
      out.push(await this.proposalStatus(input, scan));
    }
    return out;
  }

  private scanKey(input: Pick<SkillProposalStatusInput, 'cwd' | 'engine' | 'extraRoots'>): string {
    return `${input.cwd ?? ''}\u0000${input.engine ?? 'claude'}\u0000${(input.extraRoots ?? []).join('\u0000')}`;
  }

  private async newProposalStatus(
    proposal: SkillProposalItem,
    index: number,
    receipt: ReturnType<SkillProposalReceipts['get']>,
  ): Promise<SkillProposalItemStatus> {
    const canonical = rebuildSkillMd(proposal.name, proposal.description, proposal.skillMd);
    const entry = this.entries().find((e) => e.name.toLowerCase() === proposal.name.toLowerCase());
    if (!entry) {
      // 注册表没有条目但托管目录已存在 = 上次 install 后登记前崩溃的孤儿。
      // 保存路径会走 adopt/conflict；状态必须同判，不能显示 ready 让用户点了才失败。
      const orphanDir = join(this.root(), proposal.name);
      if (existsSync(orphanDir)) {
        const orphanHash = await hashSkillMd(orphanDir);
        const orphanTarget: SkillProposalTargetInfo = { kind: 'managed', name: proposal.name, path: orphanDir };
        if (!orphanHash) {
          return {
            index,
            state: 'conflict',
            code: 'target-missing',
            message: missingSkillMdText('dir', proposal.name, false),
            target: orphanTarget,
          };
        }
        if (orphanHash === hashSkillMdText(canonical)) {
          // 同内容孤儿：保存路径会 adopt 并登记注册表。状态保持 ready，
          // 否则卡片在 saved 态禁用按钮，用户失去唯一的 adopt 入口。
          return { index, state: 'ready', target: orphanTarget, currentHash: orphanHash };
        }
        return {
          index,
          state: 'conflict',
          code: 'conflict-name',
          message: skillConflictText('dirDiff', proposal.name),
          target: orphanTarget,
        };
      }
      return { index, state: 'ready', target: { kind: 'managed', name: proposal.name }, currentHash: '' };
    }
    const dir = this.srcDir(entry);
    const target: SkillProposalTargetInfo = { kind: 'managed', name: entry.name, path: dir };
    if (!existsSync(dir)) {
      return {
        index,
        state: 'conflict',
        code: 'target-missing',
        message: missingManagedDirText(entry.name),
        target,
      };
    }
    const currentHash = await hashSkillMd(dir);
    if (!currentHash) {
      return {
        index,
        state: 'conflict',
        code: 'target-missing',
        message: missingSkillMdText('managed', entry.name, false),
        target,
      };
    }
    if (currentHash === hashSkillMdText(canonical)) {
      const savedAt = receipt && receipt.entryId === entry.id ? receipt.savedAt : undefined;
      return { index, state: 'saved', target, currentHash, ...(savedAt ? { savedAt } : {}) };
    }
    return {
      index,
      state: 'conflict',
      code: 'conflict-name',
      message: skillConflictText('managedDiff', entry.name),
      target,
    };
  }

  private receiptMatches(
    receipt: { entryId?: string; targetPath?: string },
    resolved: ImprovementResolution,
  ): boolean {
    if ('error' in resolved) return false;
    if (resolved.kind === 'managed') return !!receipt.entryId && receipt.entryId === resolved.entry.id;
    return !!receipt.targetPath && isSamePath(receipt.targetPath, resolved.file);
  }

  private async scanSkills(
    input: Pick<SkillProposalStatusInput, 'cwd' | 'engine' | 'extraRoots'>,
  ): Promise<SlashItem[]> {
    return listSlashItems(
      input.cwd ?? '',
      input.engine ?? 'claude',
      undefined,
      this.root(),
      input.extraRoots ?? [],
    );
  }

  /** copy 投影会在目标目录写 `.cyberslots-origin.json`；存在即托管产物，不就地改。 */
  private hasProjectionOrigin(file: string): boolean {
    return existsSync(join(dirname(file), ORIGIN_MARKER));
  }

  /** 逐个 target 启用投影，收集结构化结果（冲突/异常不中断其余目标）。 */
  private async applyProposalTargets(id: string, targets: SkillTargetId[]): Promise<SkillProposalTargetOutcome[]> {
    const outcomes: SkillProposalTargetOutcome[] = [];
    for (const target of targets) {
      try {
        const r = await this.setTarget(id, target, true);
        if (r.ok) {
          const entry = this.mustFind(id);
          const rec = entry.projections.find((p) => p.target === target);
          outcomes.push({ target, status: 'projected', ...(rec ? { method: rec.method } : {}) });
        } else if ('conflict' in r) {
          outcomes.push({ target, status: 'conflict', path: r.conflict.path });
        } else {
          outcomes.push({ target, status: 'error', error: r.error });
        }
      } catch (err) {
        outcomes.push({ target, status: 'error', error: msgOf(err) });
      }
    }
    return outcomes;
  }

  /** 逐目标结果 → 保存结果：全部 projected 才 ok；否则结构化失败（partial/conflict/error）。 */
  private finishProposalOutcome(
    entry: ManagedSkillEntry,
    outcomes: SkillProposalTargetOutcome[],
    alreadySaved: boolean,
  ): SkillProposalSaveResult {
    const failures = outcomes.filter((o) => o.status !== 'projected');
    if (failures.length === 0) {
      // 返回投影后的最新条目（applyProposalTargets 可能已写入 engines/projections，
      // 传参 entry 是投影前快照，消费方会读到「已保存但未投影」）。
      const latest = this.entries().find((e) => e.id === entry.id) ?? entry;
      return { ok: true, entry: latest, targets: outcomes, alreadySaved };
    }
    const projected = outcomes.length - failures.length;
    const hasError = failures.some((o) => o.status === 'error');
    const code: 'projection-partial' | 'projection-conflict' | 'projection-error' =
      projected > 0 ? 'projection-partial' : hasError ? 'projection-error' : 'projection-conflict';
    const detail = failures
      .map((o) =>
        o.status === 'conflict'
          ? L(`${o.target}: 目标目录被占用（${o.path}）`, `${o.target}: target directory is occupied (${o.path})`)
          : `${o.target}: ${o.error}`,
      )
      .join('; ');
    return {
      ok: false,
      code,
      error:
        projected > 0
          ? L(`部分目标投影失败：${detail}`, `Projection failed for some targets: ${detail}`)
          : L(`投影失败：${detail}`, `Projection failed: ${detail}`),
      targets: outcomes,
    };
  }

  // ------------------------------------------------------------ private

  /** 移除某 skill 的全部投影（自证失败的保留 artifact 并记 warn，绝不误删）。 */
  private async unprojectAll(entry: ManagedSkillEntry): Promise<void> {
    for (const rec of entry.projections) {
      const r = await unproject(rec.path, this.root(), entry.id);
      if (r === 'skipped-foreign') {
        log.warn('extension', 'projection not removed: origin check failed', { id: entry.id, target: rec.target });
      }
    }
  }
}

/** 生产进程的 SkillService 单例（按 settings 实例键控）。
 *
 *  全局保存串行队列与回执 ledger 的唯一性由该实例承载：桌面 IPC 与远程 RPC
 *  必须共用同一实例；WeakMap 让测试用不同 settings 时自然隔离，不会跨用例串实例。 */
const sharedSkillServices = new WeakMap<SettingsStore, SkillService>();

export function getSharedSkillService(settings: SettingsStore): SkillService {
  let service = sharedSkillServices.get(settings);
  if (!service) {
    service = new SkillService(settings);
    sharedSkillServices.set(settings, service);
  }
  return service;
}
