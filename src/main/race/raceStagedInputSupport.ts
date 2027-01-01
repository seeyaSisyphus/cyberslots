/**
 * raceStagedInputSupport — 分阶段赛马输入预处理、附件清单冻结、宿主改动线索与统一需求出口。
 *
 * 收口以下职责：
 *  - `resolveRaceRequirementSpec`：Builder / 全部 Auditor / 修复 Builder 的唯一需求规格出口；
 *  - `collectHostChangeClue`：先主动调度并等待补账，再严格过滤 committed / suspected 改动线索；
 *  - `buildAndFreezeStagedInputs`：单一附件所有权（规划与分阶段零双发、零丢图、零丢文档）、
 *    图片/文档分桶计限、安全克隆深拷贝、通道 B 第三人称参考数据块构造与 sidecar 原子落盘。
 */

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, dirname, extname, normalize, resolve } from 'node:path';
import type {
  PreparedRaceCreateRequest,
  RaceAttachmentManifestItem,
  RaceCreateRequest,
  RaceGroup,
  RaceInputRoute,
  RaceRole,
} from '@shared/race';
import { participatingRoles, raceFlowSpec, resolveRaceWorkflowMode } from '@shared/race';
import { buildRaceContextSnapshot, parseRaceContextRecipe, type RaceContextRecipe } from '@shared/raceContext';
import { raceImageLimitForEngines } from '@shared/mobileImagePolicy';
import {
  buildStagedTranscript,
  deriveRaceDisplayPrompt,
  evaluateRaceLaunchReadiness,
  shortStableHash,
} from '@shared/raceRequirementContext';
import { isRaceSeedSelectableMessage, type SeedSourceMessage } from '@shared/raceSeed';
import type { UnifiedMessage } from '@shared/types';
import type { SessionQueryPort } from '../app/sessionPort';
import { L, mainLang } from '../i18n';
import { log } from '../log/logger';
import { isSafeStagedId, type RaceStagedBundle, type RaceStagedContextStore } from './RaceStagedContextStore';

const SCOPE = 'race.stagedInput';
/** 独立文档附件数量上限（不占用图片配额）。 */
export const MAX_RACE_DOCUMENTS = 12;
const HOST_CHANGE_CLUE_MAX_CHARS = 8_000;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.heic', '.heif', '.avif']);

export interface ResolvedRaceRequirementSpec {
  readonly finalPlan?: string;
  readonly supplement?: string;
  readonly stagedBlock?: string;
  /** 是否存在任何结构化需求依据（至少一项非空）。 */
  readonly hasAnySpec: boolean;
}

/**
 * 所有 Builder、全部 Auditor、修复 Builder 与重试路径的唯一需求规格出口。
 * 硬铁律：`g.promptDerived === true` 时严禁把系统派生标题 `g.prompt` 当成用户需求读取。
 */
export function resolveRaceRequirementSpec(
  g: Pick<RaceGroup, 'finalPlan' | 'prompt' | 'promptDerived'>,
  bundle?: Pick<RaceStagedBundle, 'launchSupplement' | 'stagedContextBlock'>,
): ResolvedRaceRequirementSpec {
  const finalPlan = g.finalPlan?.trim() || undefined;
  const supplement =
    bundle?.launchSupplement?.trim() ||
    (!g.promptDerived && !finalPlan ? g.prompt.trim() || undefined : undefined);
  const stagedBlock = bundle?.stagedContextBlock?.trim() || undefined;
  return {
    ...(finalPlan ? { finalPlan } : {}),
    ...(supplement ? { supplement } : {}),
    ...(stagedBlock ? { stagedBlock } : {}),
    hasAnySpec: Boolean(finalPlan || supplement || stagedBlock),
  };
}

/**
 * 计算需求规格核哈希（绑定最终方案、补充、参考数据块、附件清单哈希，**不含**首轮宿主线索 `hostChangeClue`）。
 * 供 `roleDeliveredSpecs` 投递账本、附件跳过判据与复审需求省略门禁使用，避免 `audit_repair` 首轮线索导致 round 0/1 必然失配。
 */
export function computeRequirementSpecHash(
  g: Pick<RaceGroup, 'finalPlan' | 'launchSupplementHash' | 'stagedContextHash' | 'attachmentManifest'>,
): string {
  return computeAuditSpecHash(g);
}

/** 计算审计缓存指纹（绑定最终方案、补充、参考数据块、附件清单哈希与宿主线索）。 */
export function computeAuditSpecHash(
  g: Pick<RaceGroup, 'finalPlan' | 'launchSupplementHash' | 'stagedContextHash' | 'attachmentManifest'>,
  hostChangeClue?: string,
): string {
  const h = createHash('sha256');
  h.update(g.finalPlan ?? '');
  h.update('\0');
  h.update(g.launchSupplementHash ?? '');
  h.update('\0');
  h.update(g.stagedContextHash ?? '');
  h.update('\0');
  const manifestHashes = (g.attachmentManifest ?? []).map((it) => `${it.index}:${it.kind}:${it.sha256}`).join(',');
  h.update(manifestHashes);
  h.update('\0');
  h.update(hostChangeClue ? shortStableHash(hostChangeClue) : '');
  return h.digest('hex').slice(0, 16);
}

/**
 * 规划首发与重试期附件安全校验：对 `g.attachments` 中属于 sidecar `${bundleRef}-att` 的冻结路径
 * 逐项经 `host.resolveStagedAttachmentPath` 做非符号链接与 `realpath` 校验；
 * 任一缺失、未登记或越界立即抛 `invalid_params: race_attachment_missing`（绝不发送残缺子集）。
 * 快照原生携带的非 sidecar 路径原样透传，避免双发或破坏旧测试。
 */
export async function resolvePlanningAttachmentsSafe(
  host: { resolveStagedAttachmentPath?(raceId: string, attFile: string): Promise<string | null> },
  g: Pick<RaceGroup, 'id' | 'stagedBundleRef' | 'attachments' | 'attachmentManifest'>,
): Promise<string[] | undefined> {
  const rawList = g.attachments;
  if (!rawList?.length) return undefined;
  const manifest = g.attachmentManifest;
  if (!manifest?.length || !host.resolveStagedAttachmentPath) return rawList;
  const bundleRef = g.stagedBundleRef ?? g.id;
  const attDirName = `${bundleRef}-att`;
  const attDirSegment = `/${attDirName.toLowerCase()}/`;
  const manifestByAttFile = new Map(manifest.map((m) => [m.attFile, m]));
  const verified: string[] = [];
  for (const rawPath of rawList) {
    const normAbs = resolve(rawPath);
    const parentName = basename(dirname(normAbs));
    const fileName = basename(normAbs);
    const inAttDir = parentName === attDirName || normalizePathKey(normAbs).includes(attDirSegment);
    if (!inAttDir) {
      verified.push(rawPath);
      continue;
    }
    const item = parentName === attDirName ? manifestByAttFile.get(fileName) : undefined;
    if (!item) {
      throw new Error('invalid_params: race_attachment_missing');
    }
    const safe = await host.resolveStagedAttachmentPath(bundleRef, item.attFile);
    if (!safe) {
      throw new Error('invalid_params: race_attachment_missing');
    }
    verified.push(safe);
  }
  return verified.length ? verified : undefined;
}

/** 识别附件类型：常见图片扩展名判为 image，其余文档/文本判为 document。 */
export function classifyAttachmentKind(filePath: string): 'image' | 'document' {
  return IMAGE_EXTS.has(extname(filePath).toLowerCase()) ? 'image' : 'document';
}

function normalizePathKey(filePath: string): string {
  return normalize(resolve(filePath)).replace(/\\/g, '/').toLowerCase();
}

async function computeFileSha256(absPath: string): Promise<string> {
  return createHash('sha256').update(await fsp.readFile(absPath)).digest('hex');
}

function isMissingAttachmentError(err: unknown): boolean {
  if (err instanceof Error && err.message === 'invalid_params: race_attachment_missing') return true;
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

async function assertFileReadable(absPath: string): Promise<string> {
  if (!absPath) throw new Error('invalid_params: race_attachment_missing');
  let st;
  try {
    st = await fsp.stat(absPath);
  } catch {
    throw new Error('invalid_params: race_attachment_missing');
  }
  if (!st.isFile()) throw new Error('invalid_params: race_attachment_missing');
  return computeFileSha256(absPath);
}

/**
 * 采集宿主当前未提交且非存疑的改动线索（`hostChangeClue`）。
 * 严禁混入契约 483 的 `builderChangesDigest`。
 */
export async function collectHostChangeClue(
  sessions: Pick<SessionQueryPort, 'awaitChangeRecovery' | 'changesList'> | undefined,
  parentSessionId: string | undefined,
): Promise<{ clue: string; fileCount: number; ready: boolean }> {
  if (!sessions || !parentSessionId) return { clue: '', fileCount: 0, ready: false };
  let recoveryFailed = false;
  try {
    await sessions.awaitChangeRecovery(parentSessionId);
  } catch (err) {
    recoveryFailed = true;
    log.warn(SCOPE, 'awaitChangeRecovery failed while collecting host change clue', { parentSessionId }, err instanceof Error ? err : undefined);
  }
  let entries: Awaited<ReturnType<SessionQueryPort['changesList']>>;
  try {
    entries = await sessions.changesList(parentSessionId);
  } catch (err) {
    log.warn(SCOPE, 'changesList failed while collecting host change clue', { parentSessionId }, err instanceof Error ? err : undefined);
    return { clue: '', fileCount: 0, ready: false };
  }
  const filtered = entries.filter(
    (entry) => entry.gitState !== 'committed' && entry.gitState !== 'ignored' && entry.confidence !== 'suspected',
  );
  if (filtered.length === 0) return { clue: '', fileCount: 0, ready: !recoveryFailed };
  const lines: string[] = [];
  let used = 0;
  for (const e of filtered) {
    const kind = e.status ? `[${e.status}] ` : '';
    const line = `- ${kind}${e.path} (+${e.adds} / −${e.dels})`;
    if (used + line.length + 1 > HOST_CHANGE_CLUE_MAX_CHARS) {
      lines.push('…');
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return { clue: lines.join('\n'), fileCount: filtered.length, ready: !recoveryFailed };
}

export interface InheritedImageOccurrence {
  readonly absPath: string;
  readonly sourceTurnId: string;
  readonly sha256: string;
}

/** 通道 A 与最终附件冻结共用的历史图片选择器：跳过缺失文件、按 SHA 去重、可仅保留最新 N 张。 */
export async function selectInheritedImageOccurrences(
  rawMessages: readonly SeedSourceMessage[],
  includedIds: readonly string[],
  maxImages?: number,
): Promise<{ occurrences: InheritedImageOccurrence[]; skippedTurnIds: string[] }> {
  const wanted = new Set(includedIds);
  const occurrences: InheritedImageOccurrence[] = [];
  const latestIndexBySha = new Map<string, number>();
  const skippedTurnIds: string[] = [];
  for (const m of rawMessages) {
    if (m.kind !== 'user' || !wanted.has(m.id) || !m.attachments?.length) continue;
    for (const att of m.attachments) {
      if (classifyAttachmentKind(att) !== 'image') continue;
      let sha256: string;
      try {
        sha256 = await assertFileReadable(att);
      } catch (err) {
        if (isMissingAttachmentError(err)) {
          skippedTurnIds.push(m.id);
          continue;
        }
        throw err;
      }
      const occIdx = occurrences.length;
      occurrences.push({ absPath: att, sourceTurnId: m.id, sha256 });
      latestIndexBySha.set(sha256, occIdx);
    }
  }
  if (maxImages === undefined) return { occurrences, skippedTurnIds };
  const uniqueShas = [...latestIndexBySha.entries()].sort((a, b) => a[1] - b[1]).map(([sha]) => sha);
  const keep = new Set(maxImages > 0 ? uniqueShas.slice(-Math.max(0, Math.floor(maxImages))) : []);
  return { occurrences: occurrences.filter((occ) => keep.has(occ.sha256)), skippedTurnIds };
}

async function collectSnapshotAttachmentKeys(
  rawMessages: readonly UnifiedMessage[],
  recipe: RaceContextRecipe | undefined,
): Promise<{ pathKeys: Set<string>; shaKeys: Set<string>; imageShaKeys: Set<string> }> {
  const pathKeys = new Set<string>();
  const shaKeys = new Set<string>();
  const imageShaKeys = new Set<string>();
  if (!recipe || recipe.mode !== 'conversation' || !recipe.includedIds.length) {
    return { pathKeys, shaKeys, imageShaKeys };
  }
  const included = new Set(recipe.includedIds);
  for (const m of rawMessages) {
    if (m.kind !== 'user' || !included.has(m.id)) continue;
    for (const p of m.attachments ?? []) {
      const kind = classifyAttachmentKind(p);
      pathKeys.add(normalizePathKey(p));
      try {
        if ((await fsp.stat(p)).isFile()) {
          const sha = await computeFileSha256(p);
          shaKeys.add(sha);
          if (kind === 'image') imageShaKeys.add(sha);
        }
      } catch {
        // 缺失校验在主清单构建中统一报错
      }
    }
  }
  return { pathKeys, shaKeys, imageShaKeys };
}

function assertBucketLimits(
  manifest: readonly RaceAttachmentManifestItem[],
  roles: RaceCreateRequest['roles'],
  mode: ReturnType<typeof resolveRaceWorkflowMode>,
  extraSnapshotImageCount = 0,
): void {
  const active = participatingRoles({ mode, roles });
  const engines = active.length
    ? active.map((r: RaceRole) => roles[r]?.engine)
    : [roles.racerA?.engine, roles.racerB?.engine, roles.racerC?.engine];
  const imgLimit = raceImageLimitForEngines(engines);
  const imgCount = manifest.filter((it) => it.kind === 'image').length + extraSnapshotImageCount;
  if (imgCount > imgLimit) {
    throw new Error(
      L(
        `图片数量超过本场比赛上限（最多 ${imgLimit} 张，含宿主继承图片）。`,
        `Too many images for this race (max ${imgLimit}, including inherited images).`,
      ),
    );
  }
  const docCount = manifest.filter((it) => it.kind === 'document').length;
  if (docCount > MAX_RACE_DOCUMENTS) {
    throw new Error(
      L(
        `文档附件数量超过本场比赛上限（最多 ${MAX_RACE_DOCUMENTS} 个）。`,
        `Too many document attachments for this race (max ${MAX_RACE_DOCUMENTS}).`,
      ),
    );
  }
}

export interface PrepareStagedRaceInputOptions {
  preparedId: string;
  req: RaceCreateRequest;
  sessions?: SessionQueryPort;
  stagedStore: RaceStagedContextStore;
  /** 可选：校验克隆源赛马是否存在且可访问（防任意 bundle 引用）。 */
  getRaceById?: (raceId: string) => RaceGroup | null | undefined;
}

/**
 * 异步预取并冻结全部需求、附件 manifest 与通道 B 第三人称参考数据块，产出 `PreparedRaceCreateRequest`。
 * 调用方在 `race.create(prepared)` 抛错时负责调用 `stagedStore.delete(preparedId)` 即时回滚。
 */
export async function buildAndFreezeStagedInputs(
  opts: PrepareStagedRaceInputOptions,
): Promise<PreparedRaceCreateRequest> {
  const { preparedId, req, sessions, stagedStore, getRaceById } = opts;
  const mode = resolveRaceWorkflowMode(req.mode);
  const spec = raceFlowSpec(mode);
  const lang = mainLang();
  const recipe = req.contextRecipe ? parseRaceContextRecipe(req.contextRecipe) : undefined;
  if (req.contextRecipe && !recipe) {
    throw new Error(L('上下文选择格式无效。', 'Invalid race context recipe.'));
  }

  const rawMessages: UnifiedMessage[] =
    req.parentSessionId && sessions ? sessions.getMessages(req.parentSessionId) : [];
  const seedSourceMessages = rawMessages as unknown as SeedSourceMessage[];

  // 1. 宿主未提交变动线索（仅 audit_repair 空框需预检准入；补账失败时保持 undefined 不伪造 ready）
  let preparedHostChanges: boolean | undefined;
  if (mode === 'audit_repair' && !req.prompt.trim() && req.parentSessionId && sessions) {
    const clueRes = await collectHostChangeClue(sessions, req.parentSessionId);
    if (clueRes.ready) {
      preparedHostChanges = clueRes.fileCount > 0;
    }
  }

  // 2. 克隆源 bundle 安全校验（含源宿主存活/未归档校验）与深拷贝
  let clonedBundle: RaceStagedBundle | undefined;
  const cloneRef = req.cloneFromBundleRef?.trim() || undefined;
  if (cloneRef) {
    if (!isSafeStagedId(cloneRef)) {
      throw new Error('invalid_params: invalid cloneFromBundleRef');
    }
    if (getRaceById) {
      const srcRace = getRaceById(cloneRef);
      if (!srcRace) throw new Error('invalid_params: clone source race not found');
      if (srcRace.parentSessionId && sessions) {
        if (!sessions.hasSession(srcRace.parentSessionId) || sessions.isArchived(srcRace.parentSessionId)) {
          throw new Error('invalid_params: clone source host unavailable');
        }
      }
      if (srcRace.parentSessionId && req.parentSessionId && srcRace.parentSessionId !== req.parentSessionId) {
        // 跨宿主克隆只允许读取已冻结 bundle，不回查旧宿主消息
        log.info(SCOPE, 'cross-host race bundle clone', {
          fromRaceId: cloneRef,
          toRaceId: preparedId,
          toParent: req.parentSessionId,
        });
      }
    }
    clonedBundle = await stagedStore.cloneBundle(cloneRef, preparedId);
    if (!clonedBundle) {
      throw new Error('invalid_params: clone source bundle not found');
    }
  }

  // 2.5 服务端权威 critiqueSourceMessageId 剥离（同时作用于通道 B 与规划 conversation 快照）
  let effectiveRecipe: RaceContextRecipe | undefined = recipe;
  const critId = req.critiqueSourceMessageId?.trim() || undefined;
  if (critId && effectiveRecipe && effectiveRecipe.mode !== 'none' && effectiveRecipe.includedIds.length > 0 && rawMessages.length > 0) {
    const msgIdx = rawMessages.findIndex((m) => m.id === critId);
    if (msgIdx < 0) {
      throw new Error('invalid_params: critique source message not found');
    }
    let turnUserId: string | undefined;
    if (rawMessages[msgIdx]!.kind === 'user') {
      turnUserId = rawMessages[msgIdx]!.id;
    } else {
      for (let j = msgIdx - 1; j >= 0; j -= 1) {
        if (rawMessages[j]!.kind === 'user') {
          turnUserId = rawMessages[j]!.id;
          break;
        }
      }
    }
    if (turnUserId && effectiveRecipe.includedIds.includes(turnUserId)) {
      const nextStrip = [...new Set([...(effectiveRecipe.stripAssistantIds ?? []), turnUserId])];
      const nextInclude = effectiveRecipe.includeAssistantIds?.filter((id) => id !== turnUserId);
      const nextDefaultStrip = effectiveRecipe.defaultStrippedIds?.filter((id) => id !== turnUserId);
      effectiveRecipe = {
        ...effectiveRecipe,
        stripAssistantIds: nextStrip,
        ...(nextInclude && nextInclude.length ? { includeAssistantIds: nextInclude } : { includeAssistantIds: undefined }),
        ...(nextDefaultStrip && nextDefaultStrip.length ? { defaultStrippedIds: nextDefaultStrip } : { defaultStrippedIds: undefined }),
      };
      if (!effectiveRecipe.includeAssistantIds) delete effectiveRecipe.includeAssistantIds;
      if (!effectiveRecipe.defaultStrippedIds) delete effectiveRecipe.defaultStrippedIds;
    }
  }

  // 3. 构造去重有序附件 manifest（图片 + 文档统一冻结，分桶计限）
  const manifest: RaceAttachmentManifestItem[] = [];
  const seenPathKeys = new Set<string>();
  const seenShaKeys = new Set<string>();
  const shaToImageIndex = new Map<string, number>();
  const frozenAbsById = new Map<string, string>();
  const imageIndicesByTurn = new Map<string, number[]>();
  const directImageIndices: number[] = [];
  const skippedInherited: Array<{ kind: 'image' | 'document'; sourceTurnId?: string }> = [];
  let nextSeq = 1;
  let nextImgIndex = 1;
  let hasManifestWork = false;

  const pushTurnImageIndex = (sourceTurnId: string | undefined, idx: number): void => {
    if (!sourceTurnId) return;
    const list = imageIndicesByTurn.get(sourceTurnId) ?? [];
    if (!list.includes(idx)) list.push(idx);
    imageIndicesByTurn.set(sourceTurnId, list);
  };

  const pushFrozenItem = async (
    absPath: string,
    source: 'inherited' | 'direct',
    sourceTurnId?: string,
    precomputedSha?: string,
  ): Promise<void> => {
    const pk = normalizePathKey(absPath);
    const kind = classifyAttachmentKind(absPath);
    let sha256: string;
    if (precomputedSha) {
      sha256 = precomputedSha;
    } else {
      try {
        sha256 = await assertFileReadable(absPath);
      } catch (err) {
        if (source === 'inherited' && isMissingAttachmentError(err)) {
          skippedInherited.push({ kind, sourceTurnId });
          return;
        }
        throw err;
      }
    }
    if (seenShaKeys.has(sha256)) {
      const existingImgIdx = shaToImageIndex.get(sha256);
      if (existingImgIdx !== undefined) {
        if (source === 'inherited') pushTurnImageIndex(sourceTurnId, existingImgIdx);
        else if (!directImageIndices.includes(existingImgIdx)) directImageIndices.push(existingImgIdx);
      }
      return;
    }
    if (seenPathKeys.has(pk)) return;
    let attFile: string;
    try {
      attFile = await stagedStore.freezeAttachmentFile(preparedId, absPath, nextSeq, sha256);
    } catch (err) {
      if (source === 'inherited' && isMissingAttachmentError(err)) {
        skippedInherited.push({ kind, sourceTurnId });
        return;
      }
      throw err;
    }
    const index = kind === 'image' ? nextImgIndex++ : nextSeq;
    const item: RaceAttachmentManifestItem = {
      id: `${preparedId}:att:${nextSeq}`,
      index,
      kind,
      source,
      ...(sourceTurnId ? { sourceTurnId } : {}),
      attFile,
      sha256,
    };
    nextSeq += 1;
    manifest.push(item);
    seenPathKeys.add(pk);
    seenShaKeys.add(sha256);
    const resolved = stagedStore.resolveAttachmentPath(preparedId, attFile);
    if (resolved) frozenAbsById.set(item.id, resolved);
    if (kind === 'image') {
      shaToImageIndex.set(sha256, index);
      if (source === 'inherited') pushTurnImageIndex(sourceTurnId, index);
      else directImageIndices.push(index);
    }
  };

  // 先纳入克隆 bundle 里已经冻结的附件（保持原编号，任一缺失由 cloneBundle 已抛错回滚）
  if (clonedBundle?.attachmentManifest?.length) {
    hasManifestWork = true;
    for (const prev of clonedBundle.attachmentManifest) {
      const resolved = await stagedStore.resolveSafeAttachmentPath(preparedId, prev.attFile);
      if (!resolved) throw new Error('invalid_params: race_attachment_missing');
      if (seenShaKeys.has(prev.sha256)) continue;
      seenShaKeys.add(prev.sha256);
      const item: RaceAttachmentManifestItem = {
        ...prev,
        id: `${preparedId}:att:${nextSeq}`,
      };
      nextSeq += 1;
      if (prev.kind === 'image' && prev.index >= nextImgIndex) nextImgIndex = prev.index + 1;
      manifest.push(item);
      frozenAbsById.set(item.id, resolved);
      if (item.kind === 'image') {
        shaToImageIndex.set(item.sha256, item.index);
        if (item.source === 'inherited') pushTurnImageIndex(item.sourceTurnId, item.index);
        else directImageIndices.push(item.index);
      }
    }
  }

  // 非克隆（或附加宿主轮次）：采集 inheritedAttachmentTurnIds（显式 [] 绝不回落 recipe.includedIds）
  const inheritedTurnIds =
    !cloneRef && req.inheritedAttachmentTurnIds !== undefined
      ? req.inheritedAttachmentTurnIds
      : !cloneRef && effectiveRecipe && effectiveRecipe.mode !== 'none' && effectiveRecipe.includedIds.length
        ? effectiveRecipe.includedIds
        : [];

  if (inheritedTurnIds.length > 0 && rawMessages.length > 0) {
    hasManifestWork = true;
    const wanted = new Set(inheritedTurnIds);
    const maxInheritedImages =
      req.inheritedImageLimit !== undefined && Number.isFinite(req.inheritedImageLimit)
        ? Math.max(0, Math.floor(req.inheritedImageLimit))
        : undefined;
    if (maxInheritedImages === undefined) {
      for (const m of seedSourceMessages) {
        if (m.kind !== 'user' || !wanted.has(m.id)) continue;
        if (!m.attachments?.length) continue;
        for (const att of m.attachments) {
          await pushFrozenItem(att, 'inherited', m.id);
        }
      }
    } else {
      // 文档不受图片配额影响；图片与通道 A 共用同一个存在性 / SHA / 最新 N 张选择结果。
      for (const m of seedSourceMessages) {
        if (m.kind !== 'user' || !wanted.has(m.id) || !m.attachments?.length) continue;
        for (const att of m.attachments) {
          if (classifyAttachmentKind(att) !== 'image') await pushFrozenItem(att, 'inherited', m.id);
        }
      }
      const { occurrences, skippedTurnIds } = await selectInheritedImageOccurrences(
        seedSourceMessages,
        inheritedTurnIds,
        maxInheritedImages,
      );
      for (const sourceTurnId of skippedTurnIds) skippedInherited.push({ kind: 'image', sourceTurnId });
      const keptImageCount = new Set(occurrences.map((occ) => occ.sha256)).size;
      log.info(SCOPE, 'selected inherited race images with shared reference plan', {
        raceId: preparedId,
        keptInheritedImages: keptImageCount,
        limit: maxInheritedImages,
      });
      for (const occ of occurrences) {
        await pushFrozenItem(occ.absPath, 'inherited', occ.sourceTurnId, occ.sha256);
      }
    }
    if (skippedInherited.length > 0) {
      const skippedImages = skippedInherited.filter((x) => x.kind === 'image').length;
      const skippedDocuments = skippedInherited.length - skippedImages;
      const sourceTurnIds = [...new Set(skippedInherited.map((x) => x.sourceTurnId).filter(Boolean))] as string[];
      log.warn(SCOPE, 'skipped missing inherited race attachments', {
        raceId: preparedId,
        skippedCount: skippedInherited.length,
        skippedImages,
        skippedDocuments,
        sourceTurnIds: sourceTurnIds.slice(0, 20),
      });
    }
  }

  // 再纳入用户本次直传附件
  if (req.attachments?.length) {
    hasManifestWork = true;
    for (const att of req.attachments) {
      await pushFrozenItem(att, 'direct');
    }
  }

  // 规划模式 conversation 快照：按路径 + SHA-256 去重，避免重复发送，同时回填未入快照的全部类型（图+文档）附件
  const snapshotKeys =
    spec.participatesInPlanning && effectiveRecipe?.mode === 'conversation'
      ? await collectSnapshotAttachmentKeys(rawMessages, effectiveRecipe)
      : { pathKeys: new Set<string>(), shaKeys: new Set<string>(), imageShaKeys: new Set<string>() };

  // 统计快照内未被 manifest 覆盖的图片数（仅计图片，确保文档不占图片配额）
  let extraSnapshotImageCount = 0;
  if (snapshotKeys.imageShaKeys.size > 0) {
    for (const sha of snapshotKeys.imageShaKeys) {
      if (!seenShaKeys.has(sha)) extraSnapshotImageCount += 1;
    }
  }

  if (hasManifestWork) {
    assertBucketLimits(manifest, req.roles, mode, extraSnapshotImageCount);
  }

  // 4. 构造通道 B 第三人称参考数据块（只要勾选非空，即使 rawMessages 为空也必须校验并拒绝）
  let stagedContextBlock: string | undefined;
  let stagedContextHash: string | undefined;
  let stagedTurnCount: number | undefined;
  const shouldBuildChannelB = spec.contextChannel === 'staged-block';

  if (shouldBuildChannelB && effectiveRecipe && effectiveRecipe.mode !== 'none' && effectiveRecipe.includedIds.length > 0) {
    const available = new Set(rawMessages.filter((m) => isRaceSeedSelectableMessage(m)).map((m) => m.id));
    const missing = effectiveRecipe.includedIds.filter((id) => !available.has(id));
    if (missing.length > 0) {
      throw new Error(
        L(
          '部分所选历史已变化，请重新打开赛马面板选择。',
          'Some selected history changed; reopen the race panel and select again.',
        ),
      );
    }
    const assistantPolicy =
      effectiveRecipe.assistantPolicy ??
      (effectiveRecipe.mode === 'user-only' ? 'exclude-all' : 'default-isolated');
    const built = buildStagedTranscript({
      messages: seedSourceMessages,
      includedIds: effectiveRecipe.includedIds,
      includeAssistantIds: effectiveRecipe.includeAssistantIds ? new Set(effectiveRecipe.includeAssistantIds) : undefined,
      stripAssistantIds: effectiveRecipe.stripAssistantIds ? new Set(effectiveRecipe.stripAssistantIds) : undefined,
      defaultStrippedIds: effectiveRecipe.defaultStrippedIds ? new Set(effectiveRecipe.defaultStrippedIds) : undefined,
      assistantPolicy,
      editedTexts: effectiveRecipe.editedTexts,
      imageIndicesByTurn,
      directImageIndices,
      lang,
      channel: 'channel-b',
    });
    stagedTurnCount = built.turnCount;
    if (built.truncated) {
      log.warn(SCOPE, 'staged context truncated to budget', {
        parentSessionId: req.parentSessionId,
        mode,
        totalChars: built.totalChars,
        emittedChars: built.block.length,
        keptTurns: built.turnCount,
        droppedTurns: built.droppedTurnCount,
        clippedTurns: built.clippedTurnCount,
      });
    }
    if (built.block) {
      stagedContextBlock = built.block;
      stagedContextHash = built.contentHash;
    }
  } else if (shouldBuildChannelB && clonedBundle?.stagedContextBlock) {
    stagedContextBlock = clonedBundle.stagedContextBlock;
    stagedContextHash = clonedBundle.stagedContextHash ?? shortStableHash(clonedBundle.stagedContextBlock);
    stagedTurnCount = clonedBundle.stagedTurnCount;
  }

  // 5. 用户手写补充（统一经 req.prompt 运输；克隆空框沿用原 bundle 的 launchSupplement）
  const rawPromptTrimmed = req.prompt.trim();
  const userAuthoredPrompt = !req.promptDerived && rawPromptTrimmed ? rawPromptTrimmed : undefined;
  const launchSupplement = shouldBuildChannelB
    ? (userAuthoredPrompt ?? clonedBundle?.launchSupplement?.trim() ?? undefined)
    : undefined;
  const launchSupplementHash = launchSupplement ? shortStableHash(launchSupplement) : undefined;

  // 6. 校验宣言式准入（分阶段模式严格以实际 stagedTurnCount 为准，绝不回落原始 id 数）
  const checkedCount = shouldBuildChannelB
    ? (stagedTurnCount ?? 0)
    : effectiveRecipe && effectiveRecipe.mode !== 'none'
      ? effectiveRecipe.includedIds.length
      : 0;
  const rawMsgById = new Map(rawMessages.map((m) => [m.id, m]));
  const checkedUserCount =
    effectiveRecipe && effectiveRecipe.mode !== 'none' && effectiveRecipe.includedIds.length > 0
      ? effectiveRecipe.includedIds.reduce((acc, id) => {
          const msg = rawMsgById.get(id);
          if (msg?.kind === 'user') return acc + 1;
          if (msg?.kind === 'race_result' && msg.raceResult?.finalPlan?.trim()) return acc + 1;
          return acc;
        }, 0)
      : undefined;
  const hasCloneBundle = Boolean(clonedBundle?.stagedContextBlock || clonedBundle?.launchSupplement);
  const readiness = evaluateRaceLaunchReadiness(mode, {
    prompt: req.prompt,
    sourcePlan: req.sourcePlan,
    checkedContextCount: checkedCount,
    ...(checkedUserCount !== undefined ? { checkedUserCount } : {}),
    hasCloneBundle,
    ...(req.auditGenericDefectOnly ? { auditGenericDefectOnly: true } : {}),
    hostChanges:
      preparedHostChanges !== undefined
        ? { ready: true, hasChanges: preparedHostChanges }
        : undefined,
  });
  if (!readiness.canSubmit) {
    if (readiness.reason === 'confirm_generic_audit_only') {
      throw new Error('invalid_params: audit_repair requires requirement or explicit generic audit confirmation');
    }
    if (mode === 'build_audit') {
      throw new Error('invalid_params: build_audit requires non-empty plan');
    }
    throw new Error('invalid_params: prompt');
  }

  // 7. 空主框派生展示标题（持久化置 promptDerived: true）
  let finalPrompt = req.prompt;
  let promptDerived = req.promptDerived === true ? true : undefined;
  if (!rawPromptTrimmed) {
    const firstCheckedId = effectiveRecipe?.includedIds[0];
    const firstCheckedMsg = firstCheckedId
      ? rawMessages.find((m) => m.id === firstCheckedId && (m.kind === 'user' || m.kind === 'race_result'))
      : undefined;
    finalPrompt = deriveRaceDisplayPrompt({
      mode,
      sourcePlan: req.sourcePlan,
      firstCheckedSeedText:
        firstCheckedMsg && (firstCheckedMsg.kind === 'user' || firstCheckedMsg.kind === 'race_result')
          ? firstCheckedMsg.text
          : undefined,
      hasHostChanges: preparedHostChanges === true,
      lang,
    });
    promptDerived = true;
  }

  // 8. 确定 inputRoute
  const inputRoute: RaceInputRoute = req.inputRoute
    ? req.inputRoute
    : cloneRef
      ? 'clone'
      : req.sourcePlan?.trim()
        ? 'source-plan'
        : stagedContextBlock
          ? 'staged-context'
          : preparedHostChanges
            ? 'host-changes'
            : 'direct';

  // 9. 预检规划快照兼容性（在写 sidecar bundle 之前完成，避免失败落盘）
  if (spec.participatesInPlanning && effectiveRecipe?.mode === 'conversation' && effectiveRecipe.includedIds.length > 0 && req.parentSessionId && rawMessages.length > 0) {
    const available = new Set(rawMessages.filter((m) => isRaceSeedSelectableMessage(m)).map((m) => m.id));
    const missing = effectiveRecipe.includedIds.filter((id) => !available.has(id));
    if (missing.length > 0) {
      throw new Error(L('部分所选历史已变化，请重新打开赛马面板选择。', 'Some selected history changed; reopen the race panel and select again.'));
    }
    const probe = buildRaceContextSnapshot(rawMessages, effectiveRecipe, preparedId, Date.now(), lang);
    if (!probe) {
      throw new Error(L('所选历史无法构建快照，请重新选择。', 'Selected history cannot form a snapshot; select again.'));
    }
  }

  // 10. 原子保存 sidecar bundle（有参考数据块 / 补充 / 附件清单任一即落盘）
  const shouldPersistBundle = Boolean(
    stagedContextBlock || launchSupplement || manifest.length > 0,
  );
  if (shouldPersistBundle) {
    const bundle: RaceStagedBundle = {
      version: 1,
      raceId: preparedId,
      ...(stagedContextBlock ? { stagedContextBlock, stagedContextHash, stagedTurnCount } : {}),
      ...(launchSupplement ? { launchSupplement, launchSupplementHash } : {}),
      ...(manifest.length > 0 ? { attachmentManifest: manifest } : {}),
      createdAt: Date.now(),
    };
    await stagedStore.save(bundle);
  } else if (clonedBundle) {
    await stagedStore.delete(preparedId);
  }

  // 11. 规划模式回填全部未随规划快照原生携带的冻结附件绝对路径（图片 + 文档均完整回填）
  let planningAttachments: string[] | undefined = req.attachments;
  if (spec.participatesInPlanning && hasManifestWork) {
    const backfilled: string[] = [];
    for (const item of manifest) {
      const abs = frozenAbsById.get(item.id);
      if (!abs) continue;
      const inSnapshotBySha = snapshotKeys.shaKeys.has(item.sha256);
      const inSnapshotByPath = snapshotKeys.pathKeys.has(normalizePathKey(abs));
      if (inSnapshotBySha || inSnapshotByPath) continue;
      if (item.source === 'direct' && req.attachments?.some((orig) => snapshotKeys.pathKeys.has(normalizePathKey(orig)))) {
        let matchOrig: string | undefined;
        for (const orig of req.attachments) {
          try {
            if ((await computeFileSha256(orig)) === item.sha256) {
              matchOrig = orig;
              break;
            }
          } catch {
            // Try the next original attachment.
          }
        }
        if (matchOrig && snapshotKeys.pathKeys.has(normalizePathKey(matchOrig))) continue;
      }
      backfilled.push(abs);
    }
    planningAttachments = backfilled.length ? backfilled : undefined;
  }

  const {
    stagedBundleRef: _dropBundleRef,
    stagedContextHash: _dropCtxHash,
    stagedTurnCount: _dropTurnCount,
    hasLaunchSupplement: _dropHasSupp,
    launchSupplementHash: _dropSuppHash,
    attachmentManifest: _dropManifest,
    preparedHostChanges: _dropHostChanges,
    contextSnapshotId: _dropSnapshotId,
    ...cleanBaseReq
  } = req as PreparedRaceCreateRequest;

  return {
    ...cleanBaseReq,
    id: preparedId,
    prompt: finalPrompt,
    ...(promptDerived ? { promptDerived: true } : {}),
    inputRoute,
    attachments: planningAttachments,
    contextRecipe: effectiveRecipe,
    ...(shouldPersistBundle ? { stagedBundleRef: preparedId } : {}),
    ...(stagedContextHash ? { stagedContextHash, stagedTurnCount } : {}),
    ...(launchSupplement ? { hasLaunchSupplement: true, launchSupplementHash } : {}),
    ...(hasManifestWork ? { attachmentManifest: manifest } : {}),
    ...(preparedHostChanges !== undefined ? { preparedHostChanges } : {}),
    ...(shouldBuildChannelB && stagedTurnCount !== undefined ? { stagedTurnCount } : {}),
  };
}
