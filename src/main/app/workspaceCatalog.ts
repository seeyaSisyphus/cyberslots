/**
 * WorkspaceCatalogAppService — 最近工程目录、工作区增删改归属、与中性目录浏览的跨端应用服务。
 *
 * 桌面与手机端共用同一 `deriveProjects`（`src/shared/projects.ts`）及 `src/main/fs/browse.ts`，
 * 并统一工作区实体变动后的 `settings.changed` / `session.updated` 领域事件通知。
 */

import type {
  SessionWorkspaceUpdateRequest,
  SessionWorkspaceUpdateResult,
  WorkspaceCreateRequest,
  WorkspaceCreateResult,
} from '@shared/ipc';
import { deriveProjects } from '@shared/projects';
import type { RemoteFsListing, RemoteProjectEntry } from '@shared/remote';
import type { AppSettings, FolderPickerStart, SessionMeta, WorkspaceInfo } from '@shared/types';
import { browseDirectory, listDirs, listRoots, listStart, type FsListing } from '../fs/browse';
import { log } from '../log/logger';
import { AppCodedError } from './appResult';
import type { DomainEventBus } from './domainEventBus';

const SCOPE = 'app.workspaceCatalog';

export interface WorkspaceCatalogSessionsPort {
  list(): SessionMeta[];
  derivedFamilyTimestamps?(metas: SessionMeta[]): Map<string, number>;
  workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult>;
  workspaceRename(id: string, name: string): Promise<WorkspaceCreateResult>;
  workspaceRemove(id: string): AppSettings;
  sessionWorkspaceUpdate(req: SessionWorkspaceUpdateRequest): Promise<SessionWorkspaceUpdateResult>;
}

export interface WorkspaceCatalogDeps {
  sessions: WorkspaceCatalogSessionsPort;
  settings: { get(): AppSettings };
  domainEvents?: Pick<DomainEventBus, 'emit'>;
}

export class WorkspaceCatalogAppService {
  constructor(private readonly deps: WorkspaceCatalogDeps) {}

  projectList(): RemoteProjectEntry[] {
    const metas = this.deps.sessions.list();
    const familyTimes = this.deps.sessions.derivedFamilyTimestamps?.(metas);
    return deriveProjects(
      metas,
      this.deps.settings.get().workspaces ?? [],
      familyTimes ? { familyTimes } : undefined,
    );
  }

  workspaceList(): WorkspaceInfo[] {
    return this.deps.settings.get().workspaces ?? [];
  }

  async workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult> {
    if (!req || !Array.isArray(req.folders) || req.folders.length < 2) {
      throw new AppCodedError('invalid-params', 'invalid_params: folders_min');
    }
    if (req.folders.length > 32) {
      throw new AppCodedError('invalid-params', 'invalid_params: too many folders');
    }
    const folders = req.folders.map((raw) => {
      if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || raw.length > 1024) {
        throw new AppCodedError('invalid-params', 'invalid_params: folders[]');
      }
      return raw.trim();
    });
    const name = typeof req.name === 'string' ? req.name.trim().slice(0, 80) : undefined;
    const before = this.deps.settings.get();
    const res = await this.deps.sessions.workspaceCreate({ ...req, ...(name !== undefined ? { name } : {}), folders });
    if (res.settings !== before) {
      this.deps.domainEvents?.emit({ type: 'settings.changed', next: res.settings, before });
    }
    log.info(SCOPE, 'workspace created', { workspaceId: res.workspace.id, folders: res.workspace.folders.length });
    return res;
  }

  async workspaceRename(id: string, rawName: string): Promise<WorkspaceCreateResult> {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    const name = typeof rawName === 'string' ? rawName.trim().slice(0, 80) : '';
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: id');
    if (!name) throw new AppCodedError('invalid-params', 'invalid_params: name');
    const before = this.deps.settings.get();
    if (!before.workspaces.some((w) => w.id === cleanId)) {
      throw new AppCodedError('not-found', 'workspace_not_found');
    }
    const res = await this.deps.sessions.workspaceRename(cleanId, name);
    if (res.settings !== before) {
      this.deps.domainEvents?.emit({ type: 'settings.changed', next: res.settings, before });
    }
    log.info(SCOPE, 'workspace renamed', { workspaceId: cleanId });
    return res;
  }

  workspaceRemove(id: string): AppSettings {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: id');
    const before = this.deps.settings.get();
    const next = this.deps.sessions.workspaceRemove(cleanId);
    if (next !== before) {
      this.deps.domainEvents?.emit({ type: 'settings.changed', next, before });
    }
    log.info(SCOPE, 'workspace removed', { workspaceId: cleanId });
    return next;
  }

  async sessionWorkspaceUpdate(req: SessionWorkspaceUpdateRequest): Promise<SessionWorkspaceUpdateResult> {
    const before = this.deps.settings.get();
    const res = await this.deps.sessions.sessionWorkspaceUpdate(req);
    if (res.settings !== before) {
      this.deps.domainEvents?.emit({ type: 'settings.changed', next: res.settings, before });
    }
    return res;
  }

  browseRoots(): Promise<FsListing> {
    return listRoots();
  }

  browseStart(start?: FolderPickerStart): Promise<FsListing> {
    return listStart(start ?? this.deps.settings.get().folderPickerStart ?? 'home');
  }

  browseDirs(path: string): Promise<FsListing> {
    return listDirs(path);
  }

  browse(path?: string): Promise<RemoteFsListing> {
    const start: FolderPickerStart = this.deps.settings.get().folderPickerStart ?? 'home';
    return browseDirectory(path, start);
  }
}
