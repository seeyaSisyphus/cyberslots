import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, promises as fsp, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RaceStagedContextStore } from './RaceStagedContextStore';
import { buildAndFreezeStagedInputs, collectHostChangeClue, resolvePlanningAttachmentsSafe } from './raceStagedInputSupport';
import { validateRaceCreatePreconditions } from './raceReopenSupport';
import type { RaceCreateRequest, RaceGroup } from '@shared/race';
import type { SessionQueryPort } from '../app/sessionPort';
import { writeJsonAtomic } from '../util/atomicFile';
import { log } from '../log/logger';

vi.mock('../util/atomicFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomicFile')>();
  return { ...actual, writeJsonAtomic: vi.fn(actual.writeJsonAtomic) };
});

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-staged-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('RaceStagedContextStore & buildAndFreezeStagedInputs', () => {
  it('freezes, clones deeply, resolves safely, and invalidates LRU cache on delete/retain', async () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const pdf = join(srcDir, 'spec.pdf');
    writeFileSync(pdf, 'pdf-content-bytes');
    const store = new RaceStagedContextStore(join(root, 'race-staged'));

    const pdfSha = createHash('sha256').update('pdf-content-bytes').digest('hex');
    const attFile = await store.freezeAttachmentFile('race-1', pdf, 1, pdfSha);
    expect(store.resolveAttachmentPath('race-1', '../escape.pdf')).toBeNull();
    expect(store.resolveAttachmentPath('race-1', attFile)).toBeTruthy();

    await store.save({
      version: 1,
      raceId: 'race-1',
      stagedContextBlock: '<originating_conversation-12345678>\nbody\n</originating_conversation-12345678>',
      stagedContextHash: 'h1',
      stagedTurnCount: 1,
      launchSupplement: 'extra',
      launchSupplementHash: 's1',
      attachmentManifest: [
        {
          id: 'race-1:att:1',
          index: 1,
          kind: 'document',
          source: 'direct',
          attFile,
          sha256: pdfSha,
        },
      ],
      createdAt: Date.now(),
    });

    const cloned = await store.cloneBundle('race-1', 'race-2');
    expect(cloned?.raceId).toBe('race-2');
    const clonedPdf = store.resolveAttachmentPath('race-2', attFile)!;
    expect(readFileSync(clonedPdf, 'utf8')).toBe('pdf-content-bytes');

    await store.delete('race-1');
    expect(await store.readStagedBundle('race-1')).toBeUndefined();
    expect((await store.readStagedBundle('race-2'))?.launchSupplement).toBe('extra');

    const removed = await store.retain(new Set(), new Set(['race-2']));
    expect(removed).not.toContain('race-2');
    expect(await store.readStagedBundle('race-2')).toBeDefined();

    const removed2 = await store.retain(new Set(), new Set());
    expect(removed2).toContain('race-2');
    expect(await store.readStagedBundle('race-2')).toBeUndefined();
  });

  it('backfills both frozen images and documents for planning mode without double-sending snapshot files', async () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const snapImg = join(srcDir, 'snap.png');
    const directPdf = join(srcDir, 'req.pdf');
    const histDoc = join(srcDir, 'hist.docx');
    writeFileSync(snapImg, 'img-snap');
    writeFileSync(directPdf, 'pdf-direct');
    writeFileSync(histDoc, 'doc-hist');

    const store = new RaceStagedContextStore(join(root, 'race-staged'));
    const fakeSessions = {
      getMessages: () => [
        {
          kind: 'user',
          id: 'u1',
          turnId: 1,
          text: '历史需求',
          createdAt: 1,
          attachments: [snapImg, histDoc],
        },
      ],
    } as unknown as SessionQueryPort;

    const req: RaceCreateRequest = {
      mode: 'full',
      prompt: '做规划',
      cwd: srcDir,
      parentSessionId: 'host-1',
      attachments: [directPdf],
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'claude', modelId: 'sonnet' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      contextRecipe: {
        version: 1,
        mode: 'conversation',
        includedIds: ['u1'],
      },
    };

    const prepared = await buildAndFreezeStagedInputs({
      preparedId: 'prep-plan-1',
      req,
      sessions: fakeSessions,
      stagedStore: store,
    });

    expect(prepared.id).toBe('prep-plan-1');
    expect(prepared.attachmentManifest?.length).toBe(3);
    // snapshot 已按路径+sha 携带 snapImg 与 histDoc，直传 directPdf 必须回填进 prepared.attachments
    expect(prepared.attachments?.length).toBe(1);
    expect(prepared.attachments?.some((p) => p.endsWith('.pdf'))).toBe(true);
  });

  it('backfills inherited document attachments in user-only planning mode and clone mode', async () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const histPdf = join(srcDir, 'hist.pdf');
    writeFileSync(histPdf, 'hist-pdf-bytes');
    const store = new RaceStagedContextStore(join(root, 'race-staged'));
    const fakeSessions = {
      getMessages: () => [
        { kind: 'user', id: 'u1', turnId: 1, text: '附文档', createdAt: 1, attachments: [histPdf] },
      ],
    } as unknown as SessionQueryPort;

    const preparedUserOnly = await buildAndFreezeStagedInputs({
      preparedId: 'prep-uo-1',
      req: {
        mode: 'plan_only',
        prompt: '评审文档',
        cwd: srcDir,
        parentSessionId: 'host-1',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'claude', modelId: 'sonnet' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
        contextRecipe: { version: 1, mode: 'user-only', includedIds: ['u1'] },
      },
      sessions: fakeSessions,
      stagedStore: store,
    });
    expect(preparedUserOnly.attachments?.length).toBe(1);
    expect(preparedUserOnly.attachments?.[0]).toContain('.pdf');

    const preparedClone = await buildAndFreezeStagedInputs({
      preparedId: 'prep-clone-1',
      req: {
        mode: 'plan_only',
        prompt: '克隆复跑',
        cwd: srcDir,
        parentSessionId: 'host-2',
        cloneFromBundleRef: 'prep-uo-1',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'claude', modelId: 'sonnet' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
      sessions: { getMessages: () => [] } as unknown as SessionQueryPort,
      stagedStore: store,
    });
    expect(preparedClone.attachments?.length).toBe(1);
    expect(preparedClone.attachments?.[0]).toContain('prep-clone-1-att');
  });

  it('excludes own prepared id from same-cwd write conflict check in build_audit', () => {
    const existing = new Map<string, RaceGroup>([
      [
        'prep-1',
        {
          id: 'prep-1',
          mode: 'build_audit',
          prompt: 'task',
          cwd: '/repo',
          stage: 'building',
          roles: {},
          sessions: {},
          annotations: [],
          finalPlanVersion: 1,
          repairRound: 0,
          maxRepairRounds: 2,
          createdAt: 1,
          updatedAt: 1,
        } as unknown as RaceGroup,
      ],
    ]);
    expect(() =>
      validateRaceCreatePreconditions(existing, {
        id: 'prep-1',
        mode: 'build_audit',
        prompt: 'task',
        sourcePlan: 'implement feature x',
        cwd: '/repo',
        roles: {
          racerA: { engine: 'codex', modelId: 'm' },
          racerB: { engine: 'codex', modelId: 'm' },
          judge: { engine: 'codex', modelId: 'm' },
          builder: { engine: 'codex', modelId: 'm' },
          auditor: { engine: 'codex', modelId: 'm' },
        },
      }),
    ).not.toThrow();
  });

  it('rejects symlink escape, missing clone attachments, unavailable cross-host source, empty rawMessages, and preserves critique stripping', async () => {
    const root = makeTmp();
    const storeDir = join(root, 'race-staged');
    const srcDir = join(root, 'src');
    mkdirSync(storeDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    const outsideFile = join(root, 'secret.txt');
    writeFileSync(outsideFile, 'secret');
    const goodFile = join(srcDir, 'ok.txt');
    writeFileSync(goodFile, 'ok-data');
    const store = new RaceStagedContextStore(storeDir);

    // 1. Symlink escape on attDir
    const symAttDir = join(storeDir, 'sym-race-att');
    symlinkSync(srcDir, symAttDir);
    await expect(store.freezeAttachmentFile('sym-race', goodFile, 1, 'a'.repeat(64))).rejects.toThrow(
      'race_attachment_unsafe_path',
    );

    // 2. Missing attachment during clone rolls back and throws
    const okSha = createHash('sha256').update('ok-data').digest('hex');
    const attFile = await store.freezeAttachmentFile('src-race', goodFile, 1, okSha);
    await store.save({
      version: 1,
      raceId: 'src-race',
      stagedContextBlock: 'block',
      attachmentManifest: [
        { id: 'src-race:att:1', index: 1, kind: 'document', source: 'direct', attFile, sha256: okSha },
      ],
      createdAt: Date.now(),
    });
    rmSync(join(storeDir, 'src-race-att', attFile), { force: true });
    await expect(store.cloneBundle('src-race', 'dst-race')).rejects.toThrow('race_attachment_missing');
    expect(existsSync(join(storeDir, 'dst-race-att'))).toBe(false);

    // 3. Cross-host unavailable source rejected
    await expect(
      buildAndFreezeStagedInputs({
        preparedId: 'prep-cross-bad',
        req: {
          mode: 'build_audit',
          prompt: 'clone',
          cwd: srcDir,
          parentSessionId: 'host-2',
          cloneFromBundleRef: 'src-race',
          roles: {
            racerA: { engine: 'codex', modelId: 'm' },
            racerB: { engine: 'codex', modelId: 'm' },
            judge: { engine: 'codex', modelId: 'm' },
            builder: { engine: 'codex', modelId: 'm' },
            auditor: { engine: 'codex', modelId: 'm' },
          },
        },
        sessions: {
          getMessages: () => [],
          hasSession: (id: string) => id !== 'archived-host',
          isArchived: () => false,
        } as unknown as SessionQueryPort,
        stagedStore: store,
        getRaceById: () => ({ id: 'src-race', parentSessionId: 'archived-host' } as RaceGroup),
      }),
    ).rejects.toThrow('clone source host unavailable');

    // 4. Empty rawMessages with non-empty channel-B selection rejected
    await expect(
      buildAndFreezeStagedInputs({
        preparedId: 'prep-empty-msg',
        req: {
          mode: 'audit_repair',
          prompt: '',
          cwd: srcDir,
          parentSessionId: 'host-1',
          contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] },
          roles: {
            racerA: { engine: 'codex', modelId: 'm' },
            racerB: { engine: 'codex', modelId: 'm' },
            judge: { engine: 'codex', modelId: 'm' },
            builder: { engine: 'codex', modelId: 'm' },
            auditor: { engine: 'codex', modelId: 'm' },
          },
        },
        sessions: { getMessages: () => [] } as unknown as SessionQueryPort,
        stagedStore: store,
      }),
    ).rejects.toThrow();

    // 5. critiqueSourceMessageId resolves owning user turn and overrides includeAssistantIds
    const prepCrit = await buildAndFreezeStagedInputs({
      preparedId: 'prep-crit',
      req: {
        mode: 'build_audit',
        prompt: '评审',
        cwd: srcDir,
        parentSessionId: 'host-1',
        critiqueSourceMessageId: 'plan-msg-1',
        inheritedAttachmentTurnIds: [],
        contextRecipe: {
          version: 1,
          mode: 'conversation',
          includedIds: ['u1'],
          includeAssistantIds: ['u1'],
        },
        roles: {
          racerA: { engine: 'codex', modelId: 'm' },
          racerB: { engine: 'codex', modelId: 'm' },
          judge: { engine: 'codex', modelId: 'm' },
          builder: { engine: 'codex', modelId: 'm' },
          auditor: { engine: 'codex', modelId: 'm' },
        },
      },
      sessions: {
        getMessages: () => [
          { kind: 'user', id: 'u1', turnId: 1, text: '需求一', createdAt: 1, attachments: [goodFile] },
          { kind: 'text', id: 'plan-msg-1', turnId: 1, text: '原方案正文不应双注', createdAt: 2, streaming: false, planDoc: true },
        ],
      } as unknown as SessionQueryPort,
      stagedStore: store,
    });
    expect(prepCrit.contextRecipe?.stripAssistantIds).toContain('u1');
    expect(prepCrit.contextRecipe?.includeAssistantIds).toBeUndefined();
    expect(prepCrit.attachmentManifest ?? []).toHaveLength(0);
    expect((await store.readStagedBundle('prep-crit'))?.stagedContextBlock).not.toContain('原方案正文不应双注');

    // 6. retain cleans stale tmp on kept id and removes expired json+att as a group
    const activeTmp = join(storeDir, 'src-race.json.tmp-stale');
    writeFileSync(activeTmp, 'tmp');
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(activeTmp, oldTime, oldTime);
    await store.retain(new Set(['src-race']), new Set(), { maxAgeMs: 1_000, now: Date.now() });
    expect(existsSync(activeTmp)).toBe(false);
    expect(existsSync(join(storeDir, 'src-race.json'))).toBe(true);

    // 7. resolveSafeAttachmentPath rejects symlinked attachment file
    const symFileRace = 'sym-att-race';
    mkdirSync(join(storeDir, `${symFileRace}-att`), { recursive: true });
    symlinkSync(outsideFile, join(storeDir, `${symFileRace}-att`, '01_link.txt'));
    await expect(store.resolveSafeAttachmentPath(symFileRace, '01_link.txt')).rejects.toThrow('race_attachment_unsafe_path');

    // 8. delete & retain abort safely when staged root itself is a symlink
    const realTargetDir = join(root, 'outside-target');
    mkdirSync(realTargetDir, { recursive: true });
    const preciousFile = join(realTargetDir, 'keep-me.json');
    writeFileSync(preciousFile, '{}');
    const symRoot = join(root, 'sym-staged-root');
    symlinkSync(realTargetDir, symRoot);
    const symStore = new RaceStagedContextStore(symRoot);
    await symStore.delete('keep-me');
    await symStore.retain(new Set(), new Set());
    expect(existsSync(preciousFile)).toBe(true);

    // 9. resolvePlanningAttachmentsSafe blocks symlinked sidecar file while preserving non-sidecar paths
    await expect(
      resolvePlanningAttachmentsSafe(
        { resolveStagedAttachmentPath: (id, att) => store.resolveSafeAttachmentPath(id, att) },
        {
          id: symFileRace,
          attachments: [join(storeDir, `${symFileRace}-att`, '01_link.txt')],
          attachmentManifest: [
            { id: `${symFileRace}:att:1`, index: 1, kind: 'document', source: 'direct', attFile: '01_link.txt', sha256: 'x' },
          ],
        },
      ),
    ).rejects.toThrow('race_attachment_unsafe_path');
    await expect(
      resolvePlanningAttachmentsSafe(
        { resolveStagedAttachmentPath: (id, att) => store.resolveSafeAttachmentPath(id, att) },
        {
          id: symFileRace,
          attachments: [goodFile],
          attachmentManifest: [
            { id: `${symFileRace}:att:1`, index: 1, kind: 'document', source: 'direct', attFile: '01_link.txt', sha256: 'x' },
          ],
        },
      ),
    ).resolves.toEqual([goodFile]);
  });

  it('serializes save/delete/clone/retain so stale work cannot remove or resurrect a newer bundle', async () => {
    const store = new RaceStagedContextStore(join(makeTmp(), 'race-staged'));
    await store.save({ version: 1, raceId: 'source', launchSupplement: 'source', createdAt: 1 });
    await store.save({ version: 1, raceId: 'target', launchSupplement: 'initial', createdAt: 1 });

    const writeGate = Promise.withResolvers<void>();
    const events: string[] = [];
    const actualWrite = vi.mocked(writeJsonAtomic).getMockImplementation()!;
    vi.mocked(writeJsonAtomic).mockImplementation(async (file, value) => {
      const supplement = (value as { launchSupplement?: string }).launchSupplement;
      events.push(`write:${supplement}`);
      if (supplement === 'old') await writeGate.promise;
      return actualWrite(file, value);
    });
    const actualRm = fsp.rm.bind(fsp);
    const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
      const path = String(target);
      if (path.endsWith('target.json')) events.push('rm:target');
      if (path.endsWith('source.json')) events.push('rm:source');
      return actualRm(target, options);
    });

    const oldSave = store.save({ version: 1, raceId: 'target', launchSupplement: 'old', createdAt: 2 });
    const deletion = store.delete('target');
    const cloning = store.cloneBundle('source', 'target');
    const retention = store.retain(new Set(), new Set());
    const newerSave = store.save({ version: 1, raceId: 'target', launchSupplement: 'newer', createdAt: 3 });
    await vi.waitFor(() => expect(events).toEqual(['write:old']));
    expect(rmSpy).not.toHaveBeenCalled();
    writeGate.resolve();
    const [, , cloned, removed] = await Promise.all([oldSave, deletion, cloning, retention, newerSave]);

    expect(events).toEqual(['write:old', 'rm:target', 'write:source', 'rm:source', 'rm:target', 'write:newer']);
    expect(cloned?.launchSupplement).toBe('source');
    expect(removed).toEqual(expect.arrayContaining(['source', 'target']));
    expect((await store.readStagedBundle('target'))?.launchSupplement).toBe('newer');
    expect(await store.readStagedBundle('source')).toBeUndefined();
    store.invalidate('target');
    expect((await store.readStagedBundle('target'))?.launchSupplement).toBe('newer');
  });

  it('bounds generation bookkeeping across failed creates and retention without stale cache writes', async () => {
    const store = new RaceStagedContextStore(join(makeTmp(), 'race-staged'));
    const generations = (store as unknown as { cacheGenerations: Map<string, number> }).cacheGenerations;
    for (let index = 0; index < 24; index += 1) {
      const raceId = `failed-create-${index}`;
      await store.save({ version: 1, raceId, launchSupplement: 'rollback', createdAt: index });
      await store.delete(raceId);
      expect(await store.cloneBundle('missing-source', `missing-clone-${index}`)).toBeUndefined();
    }
    store.invalidate('manual-invalidation');
    await store.retain(new Set(), new Set());
    expect(generations.size).toBeLessThanOrEqual(8);

    const oldBundle = { version: 1 as const, raceId: 'pinned', launchSupplement: 'old', createdAt: 1 };
    await store.save(oldBundle);
    store.invalidate('pinned');
    const readGate = Promise.withResolvers<void>();
    const readStarted = Promise.withResolvers<void>();
    const actualReadFile = fsp.readFile.bind(fsp);
    vi.spyOn(fsp, 'readFile').mockImplementation(async (file, options) => {
      if (String(file).endsWith('pinned.json')) {
        readStarted.resolve();
        await readGate.promise;
        return Buffer.from(JSON.stringify(oldBundle));
      }
      return actualReadFile(file, options);
    });
    const staleRead = store.readStagedBundle('pinned');
    await readStarted.promise;
    for (let index = 0; index < 12; index += 1) {
      await store.save({ version: 1, raceId: `live-${index}`, launchSupplement: `live-${index}`, createdAt: index });
    }
    expect(generations.has('pinned')).toBe(true);
    await store.save({ version: 1, raceId: 'pinned', launchSupplement: 'newer', createdAt: 2 });
    readGate.resolve();

    expect((await staleRead)?.launchSupplement).toBe('old');
    expect((await store.readStagedBundle('pinned'))?.launchSupplement).toBe('newer');
    expect(generations.size).toBeLessThanOrEqual(8);
  });

  it('keeps a newly issued ninth generation cached after save and cold read while bounded', async () => {
    const store = new RaceStagedContextStore(join(makeTmp(), 'race-staged'));
    const generations = (store as unknown as { cacheGenerations: Map<string, number> }).cacheGenerations;
    for (let index = 0; index < 8; index += 1) {
      await store.save({ version: 1, raceId: `cached-${index}`, launchSupplement: `cached-${index}`, createdAt: index });
    }
    const readSpy = vi.spyOn(fsp, 'readFile');
    await store.save({ version: 1, raceId: 'ninth', launchSupplement: 'ninth', createdAt: 9 });

    expect((await store.readStagedBundle('ninth'))?.launchSupplement).toBe('ninth');
    expect(readSpy).not.toHaveBeenCalled();
    store.invalidate('ninth');
    expect((await store.readStagedBundle('ninth'))?.launchSupplement).toBe('ninth');
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect((await store.readStagedBundle('ninth'))?.launchSupplement).toBe('ninth');
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(generations.size).toBeLessThanOrEqual(8);
  });

  it('removes a failed async clone destination and preserves the source bundle and attachments', async () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const first = join(srcDir, 'first.txt');
    const second = join(srcDir, 'second.txt');
    writeFileSync(first, 'first');
    writeFileSync(second, 'second');
    const store = new RaceStagedContextStore(join(root, 'race-staged'));
    const firstSha = createHash('sha256').update('first').digest('hex');
    const secondSha = createHash('sha256').update('second').digest('hex');
    const firstAtt = await store.freezeAttachmentFile('source', first, 1, firstSha);
    const secondAtt = await store.freezeAttachmentFile('source', second, 2, secondSha);
    await store.save({
      version: 1,
      raceId: 'source',
      launchSupplement: 'keep-source',
      attachmentManifest: [
        { id: 'source:att:1', index: 1, kind: 'document', source: 'direct', attFile: firstAtt, sha256: firstSha },
        { id: 'source:att:2', index: 2, kind: 'document', source: 'direct', attFile: secondAtt, sha256: secondSha },
      ],
      createdAt: 1,
    });
    const originalCopyFile = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (source, destination, mode) => {
      if (String(source).endsWith(secondAtt) && String(destination).includes('destination-att')) {
        throw new Error('clone-copy-failed');
      }
      return originalCopyFile(source, destination, mode);
    });

    await expect(store.cloneBundle('source', 'destination')).rejects.toThrow('clone-copy-failed');
    expect(existsSync(join(root, 'race-staged', 'destination-att'))).toBe(false);
    expect(existsSync(join(root, 'race-staged', 'destination.json'))).toBe(false);
    expect((await store.readStagedBundle('source'))?.launchSupplement).toBe('keep-source');
    expect(readFileSync(join(root, 'race-staged', 'source-att', firstAtt), 'utf8')).toBe('first');
    expect(readFileSync(join(root, 'race-staged', 'source-att', secondAtt), 'utf8')).toBe('second');
  });

  it('preserves attachment sequence, image indexes, SHA dedup order, and planning backfill order', async () => {
    const srcDir = makeTmp();
    const image = join(srcDir, 'image.png');
    const duplicateImage = join(srcDir, 'image-copy.png');
    const inheritedDoc = join(srcDir, 'inherited.txt');
    const firstDirect = join(srcDir, 'first.pdf');
    const secondDirect = join(srcDir, 'second.pdf');
    writeFileSync(image, 'same-image');
    writeFileSync(duplicateImage, 'same-image');
    writeFileSync(inheritedDoc, 'inherited-doc');
    writeFileSync(firstDirect, 'first-direct');
    writeFileSync(secondDirect, 'second-direct');
    const store = new RaceStagedContextStore(join(makeTmp(), 'race-staged'));

    const prepared = await buildAndFreezeStagedInputs({
      preparedId: 'ordered',
      req: {
        mode: 'full',
        prompt: 'ordered attachments',
        cwd: srcDir,
        parentSessionId: 'host',
        attachments: [duplicateImage, firstDirect, secondDirect],
        contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] },
        roles: {
          racerA: { engine: 'codex', modelId: 'm' },
          racerB: { engine: 'codex', modelId: 'm' },
          judge: { engine: 'codex', modelId: 'm' },
          builder: { engine: 'codex', modelId: 'm' },
          auditor: { engine: 'codex', modelId: 'm' },
        },
      },
      sessions: {
        getMessages: () => [
          { kind: 'user', id: 'u1', turnId: 1, text: 'history', createdAt: 1, attachments: [image, inheritedDoc] },
        ],
      } as unknown as SessionQueryPort,
      stagedStore: store,
    });

    expect(prepared.attachmentManifest?.map((item) => item.id)).toEqual([
      'ordered:att:1',
      'ordered:att:2',
      'ordered:att:3',
      'ordered:att:4',
    ]);
    expect(prepared.attachmentManifest?.map((item) => item.index)).toEqual([1, 2, 3, 4]);
    expect(prepared.attachmentManifest?.map((item) => item.attFile.slice(0, 3))).toEqual(['01_', '02_', '03_', '04_']);
    expect(prepared.attachmentManifest?.filter((item) => item.kind === 'image')).toHaveLength(1);
    expect(prepared.attachments?.map((path) => path.split(/[\\/]/).at(-1)?.slice(0, 3))).toEqual(['03_', '04_']);
  });

  it('skips missing inherited attachments with race.stagedInput warn while keeping direct attachments fail-closed', async () => {
    const srcDir = makeTmp();
    const aliveImg = join(srcDir, 'alive.png');
    const missingImg = join(srcDir, 'swept.png');
    const missingDoc = join(srcDir, 'moved.txt');
    const missingDirect = join(srcDir, 'direct-missing.png');
    writeFileSync(aliveImg, 'alive-image');
    const store = new RaceStagedContextStore(join(makeTmp(), 'race-staged'));
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});

    try {
      // 1. full + user-only：缺失的历史图片与文档跳过并记一条 warn，存活图片仍按序冻结并回填
      const prepared = await buildAndFreezeStagedInputs({
        preparedId: 'skip-missing-inherited',
        req: {
          mode: 'full',
          prompt: 'run race',
          cwd: srcDir,
          parentSessionId: 'host',
          contextRecipe: { version: 1, mode: 'user-only', includedIds: ['u1', 'u2'] },
          roles: {
            racerA: { engine: 'codex', modelId: 'm' },
            racerB: { engine: 'codex', modelId: 'm' },
            judge: { engine: 'codex', modelId: 'm' },
            builder: { engine: 'codex', modelId: 'm' },
            auditor: { engine: 'codex', modelId: 'm' },
          },
        },
        sessions: {
          getMessages: () => [
            { kind: 'user', id: 'u1', turnId: 1, text: 'old turn', createdAt: 1, attachments: [missingImg, missingDoc] },
            { kind: 'user', id: 'u2', turnId: 2, text: 'recent turn', createdAt: 2, attachments: [aliveImg] },
          ],
        } as unknown as SessionQueryPort,
        stagedStore: store,
      });

      expect(prepared.attachmentManifest).toHaveLength(1);
      expect(prepared.attachmentManifest?.[0]).toMatchObject({
        index: 1,
        kind: 'image',
        source: 'inherited',
        sourceTurnId: 'u2',
      });
      expect(prepared.attachments).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'race.stagedInput',
        'skipped missing inherited race attachments',
        expect.objectContaining({
          raceId: 'skip-missing-inherited',
          skippedCount: 2,
          skippedImages: 1,
          skippedDocuments: 1,
          sourceTurnIds: ['u1'],
        }),
      );

      // 2. 全部历史附件均已缺失且无直传附件：正常放行，不向规划端透传失效路径
      warnSpy.mockClear();
      const allMissing = await buildAndFreezeStagedInputs({
        preparedId: 'all-missing-inherited',
        req: {
          mode: 'full',
          prompt: 'run race again',
          cwd: srcDir,
          parentSessionId: 'host',
          contextRecipe: { version: 1, mode: 'user-only', includedIds: ['u1'] },
          roles: {
            racerA: { engine: 'codex', modelId: 'm' },
            racerB: { engine: 'codex', modelId: 'm' },
            judge: { engine: 'codex', modelId: 'm' },
            builder: { engine: 'codex', modelId: 'm' },
            auditor: { engine: 'codex', modelId: 'm' },
          },
        },
        sessions: {
          getMessages: () => [
            { kind: 'user', id: 'u1', turnId: 1, text: 'old turn', createdAt: 1, attachments: [missingImg] },
          ],
        } as unknown as SessionQueryPort,
        stagedStore: store,
      });
      expect(allMissing.attachmentManifest).toEqual([]);
      expect(allMissing.attachments).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // 3. 分阶段 build_audit：缺失历史图片不进入 stagedContextBlock 的 [图 N] 编号
      const staged = await buildAndFreezeStagedInputs({
        preparedId: 'staged-skip-missing',
        req: {
          mode: 'build_audit',
          prompt: 'build it',
          cwd: srcDir,
          parentSessionId: 'host',
          contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1', 'u2'] },
          roles: {
            racerA: { engine: 'codex', modelId: 'm' },
            racerB: { engine: 'codex', modelId: 'm' },
            judge: { engine: 'codex', modelId: 'm' },
            builder: { engine: 'codex', modelId: 'm' },
            auditor: { engine: 'codex', modelId: 'm' },
          },
        },
        sessions: {
          getMessages: () => [
            { kind: 'user', id: 'u1', turnId: 1, text: 'old turn', createdAt: 1, attachments: [missingImg] },
            { kind: 'user', id: 'u2', turnId: 2, text: 'recent turn', createdAt: 2, attachments: [aliveImg] },
          ],
        } as unknown as SessionQueryPort,
        stagedStore: store,
      });
      const bundle = await store.readStagedBundle('staged-skip-missing');
      expect(staged.attachmentManifest).toHaveLength(1);
      expect(bundle?.stagedContextBlock).toContain('[图 1]');
      expect(bundle?.stagedContextBlock).not.toContain('[图 2]');

      // 4. 本次直传附件缺失：仍保持 fail-closed
      await expect(
        buildAndFreezeStagedInputs({
          preparedId: 'direct-missing',
          req: {
            mode: 'full',
            prompt: 'run race',
            cwd: srcDir,
            parentSessionId: 'host',
            attachments: [missingDirect],
            roles: {
              racerA: { engine: 'codex', modelId: 'm' },
              racerB: { engine: 'codex', modelId: 'm' },
              judge: { engine: 'codex', modelId: 'm' },
              builder: { engine: 'codex', modelId: 'm' },
              auditor: { engine: 'codex', modelId: 'm' },
            },
          },
          sessions: { getMessages: () => [] } as unknown as SessionQueryPort,
          stagedStore: store,
        }),
      ).rejects.toThrow('invalid_params: race_attachment_missing');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('分阶段通道 B 遵守 mode 与 assistantPolicy（user-only 不泄助手正文，include-all 解除默认隔离但保留手动剥离）', async () => {
    const srcDir = makeTmp();
    const store = new RaceStagedContextStore(join(makeTmp(), 'race-staged'));
    const hostMessages = [
      { kind: 'user' as const, id: 'u1', turnId: 1, text: '第一轮问题', createdAt: 1 },
      { kind: 'text' as const, id: 'a1', turnId: 1, text: '第一轮排查分析', streaming: false, createdAt: 2 },
      { kind: 'user' as const, id: 'u2', turnId: 2, text: '第二轮问题', createdAt: 3 },
      { kind: 'text' as const, id: 'a2', turnId: 2, text: '第二轮讨论回复', streaming: false, createdAt: 4 },
    ];
    const baseReq = {
      mode: 'build_audit' as const,
      prompt: '执行任务',
      cwd: srcDir,
      parentSessionId: 'host-policy',
      roles: {
        racerA: { engine: 'codex' as const, modelId: 'm' },
        racerB: { engine: 'codex' as const, modelId: 'm' },
        judge: { engine: 'codex' as const, modelId: 'm' },
        builder: { engine: 'codex' as const, modelId: 'm' },
        auditor: { engine: 'codex' as const, modelId: 'm' },
      },
    };
    const fakeSessions = { getMessages: () => hostMessages } as unknown as SessionQueryPort;

    // 1. user-only（无显式 assistantPolicy）→ 排除全部助手回复
    await buildAndFreezeStagedInputs({
      preparedId: 'policy-user-only',
      req: {
        ...baseReq,
        contextRecipe: { version: 1, mode: 'user-only', includedIds: ['u1', 'u2'] },
      },
      sessions: fakeSessions,
      stagedStore: store,
    });
    const userOnlyBlock = (await store.readStagedBundle('policy-user-only'))?.stagedContextBlock ?? '';
    expect(userOnlyBlock).toContain('第一轮问题');
    expect(userOnlyBlock).toContain('第二轮问题');
    expect(userOnlyBlock).not.toContain('第一轮排查分析');
    expect(userOnlyBlock).not.toContain('第二轮讨论回复');

    // 2. conversation + default-isolated → 仅隔离 defaultStrippedIds
    await buildAndFreezeStagedInputs({
      preparedId: 'policy-default-isolated',
      req: {
        ...baseReq,
        contextRecipe: {
          version: 1,
          mode: 'conversation',
          assistantPolicy: 'default-isolated',
          includedIds: ['u1', 'u2'],
          defaultStrippedIds: ['u1'],
        },
      },
      sessions: fakeSessions,
      stagedStore: store,
    });
    const defaultBlock = (await store.readStagedBundle('policy-default-isolated'))?.stagedContextBlock ?? '';
    expect(defaultBlock).not.toContain('第一轮排查分析');
    expect(defaultBlock).toContain('第二轮讨论回复');

    // 3. conversation + include-all → 解除 defaultStrippedIds，但仍尊重手动 stripAssistantIds
    await buildAndFreezeStagedInputs({
      preparedId: 'policy-include-all',
      req: {
        ...baseReq,
        contextRecipe: {
          version: 1,
          mode: 'conversation',
          assistantPolicy: 'include-all',
          includedIds: ['u1', 'u2'],
          defaultStrippedIds: ['u1'],
          stripAssistantIds: ['u2'],
        },
      },
      sessions: fakeSessions,
      stagedStore: store,
    });
    const includeAllBlock = (await store.readStagedBundle('policy-include-all'))?.stagedContextBlock ?? '';
    expect(includeAllBlock).toContain('第一轮排查分析');
    expect(includeAllBlock).not.toContain('第二轮讨论回复');
  });

  it('inheritedImageLimit 按最新出现去重保留最新 N 张历史图，保留继承文档与直传图片，0 表示不带历史图', async () => {
    const root = makeTmp();
    const store = new RaceStagedContextStore(join(root, 'race-staged'));
    const srcDir = join(root, 'src');
    mkdirSync(srcDir, { recursive: true });
    const imgA = join(srcDir, 'a.png');
    const imgB = join(srcDir, 'b.png');
    const imgC = join(srcDir, 'c.png');
    const imgADup = join(srcDir, 'a-dup.png');
    const imgDirect = join(srcDir, 'direct.png');
    const doc1 = join(srcDir, 'spec.txt');
    writeFileSync(imgA, 'IMG-A');
    writeFileSync(imgB, 'IMG-B');
    writeFileSync(imgC, 'IMG-C');
    writeFileSync(imgADup, 'IMG-A');
    writeFileSync(imgDirect, 'IMG-DIRECT');
    writeFileSync(doc1, 'DOC-1');

    const messages = [
      { kind: 'user', id: 'u1', turnId: 1, text: 't1', createdAt: 1, attachments: [imgA, doc1] },
      { kind: 'user', id: 'u2', turnId: 2, text: 't2', createdAt: 2, attachments: [imgB] },
      { kind: 'user', id: 'u3', turnId: 3, text: 't3', createdAt: 3, attachments: [imgC] },
      { kind: 'user', id: 'u4', turnId: 4, text: 't4', createdAt: 4, attachments: [imgADup] },
    ];
    const sessions = { getMessages: () => messages } as unknown as SessionQueryPort;
    const roles = {
      racerA: { engine: 'codex', modelId: 'm' },
      racerB: { engine: 'codex', modelId: 'm' },
      judge: { engine: 'codex', modelId: 'm' },
      builder: { engine: 'codex', modelId: 'm' },
      auditor: { engine: 'codex', modelId: 'm' },
    } as const;

    // 按最新出现顺序：imgB(t2) < imgC(t3) < imgA/imgADup(t4)；limit=2 保留 imgC + imgA，并保留 doc1 与直传 imgDirect。
    const prep = await buildAndFreezeStagedInputs({
      preparedId: 'trim-latest-2',
      req: {
        mode: 'build_audit',
        prompt: '实现',
        cwd: srcDir,
        parentSessionId: 'host-1',
        inheritedAttachmentTurnIds: ['u1', 'u2', 'u3', 'u4'],
        inheritedImageLimit: 2,
        attachments: [imgDirect],
        roles,
      },
      sessions,
      stagedStore: store,
    });
    const manifest = prep.attachmentManifest ?? [];
    const imgs = manifest.filter((m) => m.kind === 'image');
    const docs = manifest.filter((m) => m.kind === 'document');
    expect(docs).toHaveLength(1);
    expect(imgs).toHaveLength(3);
    expect(imgs.map((m) => m.source)).toEqual(['inherited', 'inherited', 'direct']);
    expect(imgs.map((m) => m.index)).toEqual([1, 2, 3]);
    expect(imgs.map((m) => m.sourceTurnId)).toEqual(['u1', 'u3', undefined]);

    // inheritedImageLimit=0 时丢弃全部继承图片，但仍保留文档与直传图片。
    const prepZero = await buildAndFreezeStagedInputs({
      preparedId: 'trim-latest-0',
      req: {
        mode: 'build_audit',
        prompt: '实现',
        cwd: srcDir,
        parentSessionId: 'host-1',
        inheritedAttachmentTurnIds: ['u1', 'u2', 'u3', 'u4'],
        inheritedImageLimit: 0,
        attachments: [imgDirect],
        roles,
      },
      sessions,
      stagedStore: store,
    });
    const zeroManifest = prepZero.attachmentManifest ?? [];
    expect(zeroManifest.filter((m) => m.kind === 'document')).toHaveLength(1);
    expect(zeroManifest.filter((m) => m.kind === 'image').map((m) => m.source)).toEqual(['direct']);
  });

  it('collectHostChangeClue 与 UI 同源过滤 ignored，并携带增删行数', async () => {
    const sessions = {
      awaitChangeRecovery: vi.fn(async () => undefined),
      changesList: vi.fn(async () => [
        { path: 'src/a.ts', name: 'a.ts', adds: 12, dels: 3, status: 'modified', sessions: 1 },
        { path: 'src/ignored.ts', name: 'ignored.ts', adds: 99, dels: 0, status: 'added', sessions: 1, gitState: 'ignored' },
        { path: 'src/committed.ts', name: 'committed.ts', adds: 4, dels: 1, status: 'modified', sessions: 1, gitState: 'committed' },
        { path: 'src/suspect.ts', name: 'suspect.ts', adds: 2, dels: 0, status: 'modified', sessions: 1, confidence: 'suspected' },
        { path: 'src/b.ts', name: 'b.ts', adds: 0, dels: 8, status: 'deleted', sessions: 1 },
      ]),
    } as unknown as SessionQueryPort;
    const result = await collectHostChangeClue(sessions, 'host-1');
    expect(result.fileCount).toBe(2);
    expect(result.ready).toBe(true);
    expect(result.clue).toContain('src/a.ts (+12 / −3)');
    expect(result.clue).toContain('src/b.ts (+0 / −8)');
    expect(result.clue).not.toContain('ignored.ts');
    expect(result.clue).not.toContain('committed.ts');
    expect(result.clue).not.toContain('suspect.ts');
  });
});
