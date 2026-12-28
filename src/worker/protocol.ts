import type {
  CompactEntity,
  DataSourceKind,
  EntityKind,
  EntityLocation,
  ExtractRawEntityHint,
  SerializedIndexPayload,
} from '../core/types.js';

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
