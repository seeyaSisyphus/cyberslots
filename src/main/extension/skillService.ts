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
import { rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { app } from 'electron';

import type { SkillInstallResult, SkillConflictAction, SkillOpResult, SkillStateItem, SlashItem } from '@shared/ipc';
import type { ManagedSkillEntry, SkillTargetId } from '@shared/types';
import { isValidSkillName, SKILL_TARGET_IDS } from '@shared/extensionRegistry';

import { codexHomeDir, kimiHomeDir } from '../config/engineConfigs';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { listAllGlobalSkills } from '../slash/slashService';
import {
  computeContentHash,
  copyDirFiltered,
  installFromDir,
  managedSkillsRoot,
  removeManagedDir,
  renameManagedDir,
} from './skillStore';
import { defaultSkillTargetDir, project, projectionDrifted, unproject } from './skillProjector';

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** engines 布尔集里显式为 true 的目标（显式勾选才投影，无隐式全量）。 */
function enabledTargets(entry: ManagedSkillEntry): SkillTargetId[] {
  return SKILL_TARGET_IDS.filter((t) => entry.engines[t] === true);
}

export class SkillService {
  constructor(private readonly settings: SettingsStore) {}

  private root(): string {
    return managedSkillsRoot(app.getPath('userData'));
  }

  private resolver(): ReturnType<typeof defaultSkillTargetDir> {
    return defaultSkillTargetDir(homedir(), codexHomeDir(), kimiHomeDir());
  }

  private entries(): ManagedSkillEntry[] {
    return this.settings.get().skills;
  }

  private mustFind(id: string): ManagedSkillEntry {
    const entry = this.entries().find((e) => e.id === id);
    if (!entry) throw new Error(`托管 skill 不存在：${id}`);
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
      throw new Error('skill 管理器已关闭（settings.skillManager=false）');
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
        if (!isValidSkillName(nextName)) throw new Error(`非法名称：${nextName}`);
        if (this.entries().some((e) => e.id !== id && e.name === nextName)) {
          throw new Error(`名称已存在：${nextName}`);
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
