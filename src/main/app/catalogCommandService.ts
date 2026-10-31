/**
 * CatalogCommandService - Fixed version with correct API
 */

import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import type { RemoteEngineSettingsCatalog, RemoteEngineModelOption } from '@shared/remote';
import { readEngineConfigs } from '../config/engineConfigs';
import { fetchOmpCatalogCached } from '../engine/ompShared/resolveOmp';
import { getPiCatalog } from '../engine/pi/piCatalog';

export class CatalogCommandService {
  constructor(
    private readonly dshCatalog?: DshCatalogService,
  ) {}

  async listEngineSettings(): Promise<RemoteEngineSettingsCatalog | null> {
    if (!this.dshCatalog) return null;
    
    try {
      const catalog = await this.dshCatalog.get();
      // Return models from DshCatalog as generic record
      return Object.fromEntries(catalog?.models.map(m => [m.slug, { config: {} }])) ?? {};
    } catch (err: unknown) {
      console.error('catalog list failed', err);
      return null;
    }
  }

  async updateEngineSettings(patch: Partial<RemoteEngineSettingsCatalog>): Promise<RemoteEngineSettingsCatalog | null> {
    // For now, just return the patch as-is since DshCatalogService doesn't have save()
    return patch;
  }

  async validateEngineConfig(engineId: string): Promise<boolean> {
    const configs = await readEngineConfigs();
    return engineId in configs;
  }

  async getOMPCatalog(): Promise<Record<string, unknown> | null> {
    try {
      const catalog = await fetchOmpCatalogCached();
      if (!catalog) return null;
      return { ...catalog };
    } catch (err: unknown) {
      console.error('OMP catalog fetch failed', err);
      return null;
    }
  }

  async getPICatalog(): Promise<Record<string, unknown> | null> {
    try {
      const catalog = await getPiCatalog();
      if (!catalog) return null;
      return { ...catalog };
    } catch (err: unknown) {
      console.error('PI catalog fetch failed', err);
      return null;
    }
  }
}
