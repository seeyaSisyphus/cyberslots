/**
 * CommandServiceContainer - Final version with proper undefined handling
 */

import type { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { AppSettings } from '@shared/types';
import { PromptCommandService } from './promptCommandService';
import { QueueCommandService } from './queueCommandService';
import { SettingsCommandService, type SettingsPatchSanitizer } from './settingsCommandService';
import { CatalogCommandService } from './catalogCommandService';
import { getSharedSkillService, SkillService } from '../extension/skillService';

export interface ServiceDeps {
  sessions: SessionManager;
  settings: SettingsStore;
  dshCatalog?: DshCatalogService;
  onSettingsChanged?: (next: AppSettings, before: AppSettings) => void;
  sanitizeSettingsPatch?: SettingsPatchSanitizer;
  skillService?: SkillService;
}

export class CommandServiceContainer {
  readonly prompt: PromptCommandService;
  readonly queue: QueueCommandService;
  readonly settings: SettingsCommandService;
  readonly catalog: CatalogCommandService;
  readonly skill: SkillService;

  constructor(deps: ServiceDeps) {
    this.prompt = new PromptCommandService(deps.sessions);
    this.queue = new QueueCommandService(deps.sessions);
    this.settings = new SettingsCommandService(
      deps.settings,
      deps.sessions,
      typeof deps.onSettingsChanged === 'function' ? deps.onSettingsChanged : undefined,
      deps.sanitizeSettingsPatch,
    );
    this.catalog = new CatalogCommandService(deps.dshCatalog);
    this.skill = deps.skillService ?? getSharedSkillService(deps.settings);
  }
}
