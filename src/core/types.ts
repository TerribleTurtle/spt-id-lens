export type EntityKind =
  | 'item'
  | 'node'
  | 'itemSlot'
  | 'itemPrototype'
  | 'quest'
  | 'storyChapter'
  | 'questCondition'
  | 'questVariable'
  | 'trader'
  | 'suit'
  | 'location'
  | 'handbookCategory'
  | 'hideoutArea'
  | 'hideoutRecipe'
  | 'hideoutCustomisation'
  | 'itemPreset'
  | 'customization'
  | 'customizationNode'
  | 'achievement'
  | 'config'
  | 'custom';

export type DataSourceKind = 'spt-data' | 'snapshot';

export interface DataSourceDescriptor {
  kind: DataSourceKind;
  /** Original user-supplied or auto-detected root path (folder or .json.gz file). */
  rootPath: string;
  /** Resolved database directory for live SPT_Data sources. */
  resolvedDatabasePath?: string;
  /** Resolved data root containing database/ and optional configs/. */
  resolvedDataRoot?: string;
  /** Snapshot schemaVersion (must be 2). */
  snapshotSchemaVersion?: number;
}

export interface EntityLocation {
  filePath: string;
  line: number;
  startCol: number;
  endCol: number;
}

export interface CompactEntity {
  id: string;
  kind: EntityKind;
  name: string;
  shortName?: string;
  description?: string;
  parentId?: string;
  parentName?: string;
  /** Optional handbook.json category ID for items (distinct from template _parent node). */
  handbookCategoryId?: string;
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
  /** All valid vanilla catalog IDs (including structural IDs). */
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

export interface CollectSelfIdsRequest {
  type: 'collectSelfIds';
  requestId: number;
  workspaceFolders: string[];
  includeTests?: boolean;
}

export interface WorkspaceDiagnosticItem {
  code: string;
  id: string;
  raw: string;
  line: number;
  startCol: number;
  endCol: number;
  message: string;
}

export interface WorkspaceScanFileDiagnostics {
  filePath: string;
  diagnostics: WorkspaceDiagnosticItem[];
}

export interface ScanWorkspaceRequest {
  type: 'scanWorkspace';
  requestId: number;
  workspaceFolders: string[];
  openFileOverrides?: Array<{ filePath: string; text: string }>;
  catalogIds?: string[];
  /** Custom IDs from trusted external sources (kept separate from vanilla catalogIds). */
  externalCustomIds?: string[];
  /** Preferred locale for legacy `.sptids` files (defaults to `'en'`). */
  preferredLocale?: string;
  includeTests?: boolean;
}

export interface IndexExternalModsRequest {
  type: 'indexExternalMods';
  requestId: number;
  extraIdFiles: string[];
  installedModsDir?: string | null;
  workspaceFolders?: string[];
  /** Preferred locale for legacy `.sptids` files (defaults to `'en'`). */
  preferredLocale?: string;
}

export interface ExtractRawEntityHint {
  parentId?: string;
  mapKey?: string;
  configFile?: string;
}

export interface ExtractRawEntityRequest {
  type: 'extractRawEntity';
  requestId: number;
  sourcePath: string;
  id: string;
  kind: EntityKind;
  hint?: ExtractRawEntityHint;
}

export type WorkerRequest =
  | LoadIndexRequest
  | CollectSelfIdsRequest
  | ScanWorkspaceRequest
  | ExtractRawEntityRequest
  | IndexExternalModsRequest;

export interface WorkerSuccessResponse {
  type: 'loaded';
  requestId: number;
  payload: SerializedIndexPayload;
}

export interface WorkerSelfIdsResponse {
  type: 'selfIds';
  requestId: number;
  selfIds: string[];
  selfIdLocations: Record<string, EntityLocation[]>;
  elapsedMs: number;
}

export interface WorkerWorkspaceScanResponse {
  type: 'workspaceScan';
  requestId: number;
  filesScanned: number;
  totalDiagnostics: number;
  results: WorkspaceScanFileDiagnostics[];
  elapsedMs: number;
}

export interface WorkerRawEntityResponse {
  type: 'rawEntity';
  requestId: number;
  found: boolean;
  sourceKind: DataSourceKind;
  sourceRelPath?: string;
  rawJson?: string;
  reason?: string;
  elapsedMs: number;
}

export interface WorkerExternalModsResponse {
  type: 'externalMods';
  requestId: number;
  entities: CompactEntity[];
  locations: Record<string, EntityLocation>;
  filesLoaded: string[];
  warnings: string[];
  elapsedMs: number;
}

export interface WorkerErrorResponse {
  type: 'error';
  requestId: number;
  message: string;
  code?: string;
}

export type WorkerResponse =
  | WorkerSuccessResponse
  | WorkerSelfIdsResponse
  | WorkerWorkspaceScanResponse
  | WorkerRawEntityResponse
  | WorkerExternalModsResponse
  | WorkerErrorResponse;

export const ENTITY_KIND_LABELS: Readonly<Record<EntityKind, string>> = {
  item: 'Item',
  node: 'Item Node',
  itemSlot: 'Item Slot',
  itemPrototype: 'Item Prototype',
  quest: 'Quest',
  storyChapter: 'Story Chapter',
  questCondition: 'Quest Condition',
  questVariable: 'Quest Variable',
  trader: 'Trader',
  suit: 'Trader Suit',
  location: 'Location',
  handbookCategory: 'Handbook Category',
  hideoutArea: 'Hideout Area',
  hideoutRecipe: 'Hideout Recipe',
  hideoutCustomisation: 'Hideout Customisation',
  itemPreset: 'Item Preset',
  customization: 'Customization',
  customizationNode: 'Customization Node',
  achievement: 'Achievement',
  config: 'Config ID',
  custom: 'Custom (.sptids)',
};

const VALID_ENTITY_KINDS: ReadonlySet<string> = new Set<string>(
  Object.keys(ENTITY_KIND_LABELS)
);

export function isValidEntityKind(value: unknown): value is EntityKind {
  return typeof value === 'string' && VALID_ENTITY_KINDS.has(value);
}
