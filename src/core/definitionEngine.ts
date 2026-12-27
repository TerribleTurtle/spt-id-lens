import { normalizeMongoId } from './json.js';
import { buildRawEntityUriString } from './rawEntityExtractor.js';
import type { CompactEntity, EntityKind, EntityLocation } from './types.js';

export type DefinitionTarget =
  | {
      kind: 'virtual';
      uriString: string;
      entityKind: EntityKind;
      id: string;
    }
  | {
      kind: 'file';
      location: EntityLocation;
      source: 'sptids' | 'selfId';
    };

export interface ResolveDefinitionInput {
  id: string;
  vanillaEntity?: CompactEntity;
  customEntityLocation?: EntityLocation;
  selfIdLocations?: readonly EntityLocation[];
  currentFilePath?: string;
  currentLine?: number;
  currentCol?: number;
  currentUriString?: string;
}

function normalizePathForCompare(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isSameCursorLocation(
  loc: EntityLocation,
  currentFilePath?: string,
  currentLine?: number,
  currentCol?: number
): boolean {
  if (!currentFilePath || currentLine === undefined) {
    return false;
  }
  if (loc.line !== currentLine) {
    return false;
  }
  if (normalizePathForCompare(loc.filePath) !== normalizePathForCompare(currentFilePath)) {
    return false;
  }
  if (currentCol === undefined) {
    return true;
  }
  return currentCol >= loc.startCol && currentCol <= loc.endCol;
}

function locationKey(loc: EntityLocation): string {
  return `${normalizePathForCompare(loc.filePath)}:${loc.line}:${loc.startCol}:${loc.endCol}`;
}

/**
 * Resolves Go-to-Definition / Peek targets for a 24-hex SPT ID:
 * 1. Vanilla catalog entity -> read-only `spt-id-lens://entity/<kind>/<id>.jsonc`
 * 2. Custom `.sptids` / external mod declaration -> exact `file://` line/col
 * 3. Workspace self-ID declarations -> exact `file://` line/col(s)
 *
 * When multiple targets exist and the cursor is already standing on one of the file
 * declarations (e.g. a `.sptids` key shadowing a vanilla ID, or a `.sptids` entry
 * paired with a C# `NewId` declaration), that self-location is filtered out so
 * `Ctrl+Click` jumps cleanly to the counterpart definition.
 */
export function resolveDefinitionTargets(input: ResolveDefinitionInput): DefinitionTarget[] {
  const id = normalizeMongoId(input.id);
  if (!id) {
    return [];
  }

  const targets: DefinitionTarget[] = [];
  const seenFileLocs = new Set<string>();

  if (input.vanillaEntity && input.vanillaEntity.kind !== 'custom') {
    const uriString = buildRawEntityUriString(input.vanillaEntity.kind, input.vanillaEntity.id);
    if (uriString) {
      targets.push({
        kind: 'virtual',
        uriString,
        entityKind: input.vanillaEntity.kind,
        id: input.vanillaEntity.id,
      });
    }
  }

  if (input.customEntityLocation) {
    const key = locationKey(input.customEntityLocation);
    seenFileLocs.add(key);
    targets.push({
      kind: 'file',
      location: input.customEntityLocation,
      source: 'sptids',
    });
  }

  if (input.selfIdLocations) {
    for (const loc of input.selfIdLocations) {
      const key = locationKey(loc);
      if (seenFileLocs.has(key)) {
        continue;
      }
      seenFileLocs.add(key);
      targets.push({
        kind: 'file',
        location: loc,
        source: 'selfId',
      });
    }
  }

  if (input.currentUriString) {
    const withoutSelfVirtual = targets.filter(
      (target) => target.kind !== 'virtual' || target.uriString !== input.currentUriString
    );
    if (withoutSelfVirtual.length !== targets.length) {
      return withoutSelfVirtual;
    }
  }

  if (targets.length > 1 && input.currentFilePath !== undefined && input.currentLine !== undefined) {
    const filtered = targets.filter(
      (target) =>
        target.kind !== 'file' ||
        !isSameCursorLocation(
          target.location,
          input.currentFilePath,
          input.currentLine,
          input.currentCol
        )
    );
    if (filtered.length > 0) {
      return filtered;
    }
  }

  return targets;
}
