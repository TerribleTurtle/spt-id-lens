export type EntityKind =
  | 'item'
  | 'quest'
  | 'trader'
  | 'location'
  | 'hideoutArea'
  | 'hideoutRecipe'
  | 'scavCaseRecipe'
  | 'customization'
  | 'handbookCategory'
  | 'preset'
  | 'buff'
  | 'achievement'
  | 'slot'
  | 'questCondition'
  | 'bot'
  | 'custom'
  | 'unknown';

export type DataSourceKind = 'spt-data' | 'snapshot';

export interface DataSourceDescriptor {
  kind: DataSourceKind;
  /** Original user-supplied or auto-detected root path (folder or .json.gz file). */
  rootPath: string;
  /** Resolved database directory for live SPT_Data sources. */
  resolvedDatabasePath?: string;
  /** Snapshot schemaVersion (must be 2). */
  snapshotSchemaVersion?: number;
  /** Optional SPT version hint detected from snapshot or directory. */
  sptVersionHint?: string;
}

export interface CompactEntity {
  id: string;
  kind: EntityKind;
  name: string;
  shortName?: string;
  description?: string;
  parentId?: string;
  parentName?: string;
  source?: 'vanilla' | 'sptids';
  /** Compact metadata fields for rich hover tooltips (e.g. price, trader, slots, map). */
  meta?: Record<string, string | number | boolean>;
}

export interface IndexSummary {
  source: DataSourceDescriptor;
  locale: string;
  availableLocales: string[];
  entityCount: number;
  catalogIdCount: number;
  countsByKind: Record<string, number>;
  loadedAtMs: number;
  fromCache: boolean;
  elapsedMs: number;
  warnings: string[];
}

export interface SerializedIndexPayload {
  summary: IndexSummary;
  entities: CompactEntity[];
  /** All valid vanilla catalog IDs (including structural IDs without display cards). */
  catalogIds: string[];
}

export interface LoadIndexRequest {
  type: 'load';
  requestId: number;
  sourcePath: string;
  locale: string;
  cacheDir?: string;
  bypassCache?: boolean;
}

export type WorkerRequest = LoadIndexRequest;

export interface WorkerSuccessResponse {
  type: 'loaded';
  requestId: number;
  payload: SerializedIndexPayload;
}

export interface WorkerErrorResponse {
  type: 'error';
  requestId: number;
  message: string;
  code?: string;
}

export type WorkerResponse = WorkerSuccessResponse | WorkerErrorResponse;
