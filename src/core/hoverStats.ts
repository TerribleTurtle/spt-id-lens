import {
  getArray,
  getNonEmptyString,
  getNumber,
  getRecord,
  isRecord,
  normalizeMongoId,
  type JsonRecord,
} from './json.js';

export const MAX_HOVER_STAT_KEYS = 6;
const MAX_ANCESTOR_DEPTH = 16;

// Stable Tarkov base node IDs (walk _parent ancestor chains to support SPT 5.0 intermediate nodes)
const ROOT_ITEM_NODE_ID = '54009119af1c881c07000029';
const AMMO_NODE_ID = '5485a8684bdc2da71d8b4567';
const WEAPON_NODE_ID = '5422acb9af1c889c16000029';
const MEDS_NODE_ID = '543be5664bdc2dd4348b4569';
const FOOD_DRINK_NODE_ID = '543be6674bdc2df1348b4569';
const KEY_NODE_ID = '543be5e94bdc2df1348b4568';
const MAGAZINE_NODE_ID = '5448bc234bdc2d3c308b4569';
const MOD_NODE_ID = '5448fe124bdc2da5018b4567';
const GRENADE_NODE_ID = '543be6564bdc2df4348b4568';
const SIGHT_NODE_ID = '5448fe7a4bdc2d6f028b456b';
const THERMAL_NODE_ID = '5d21f59b6dbe99052b54ef83';
const NIGHT_VISION_NODE_ID = '5a2c3a9486f774688b05e574';

const MAX_TREE_DEPTH = 32;

const DAMAGE_EFFECT_LABELS: Readonly<Record<string, string>> = {
  HeavyBleeding: 'Heavy Bleed',
  LightBleeding: 'Light Bleed',
  DestroyedPart: 'Destroyed Part',
  RadExposure: 'Radiation',
  FreshWound: 'Fresh Wound',
};

const ARMOR_COLLIDER_ZONES: Readonly<Record<string, string>> = {
  ParietalHead: 'Top',
  BackHead: 'Nape',
  Ears: 'Ears',
  Eyes: 'Eyes',
  Jaw: 'Jaw',
  HeadCommon: 'Head',
  NeckFront: 'Neck',
  NeckBack: 'Neck',
  RibcageUp: 'Thorax',
  RibcageLow: 'Thorax',
  LeftSideChestDown: 'Thorax',
  RightSideChestDown: 'Thorax',
  SpineTop: 'Back',
  SpineDown: 'Back',
  Pelvis: 'Groin',
  PelvisBack: 'Groin',
  LeftUpperArm: 'Arms',
  RightUpperArm: 'Arms',
};

const GRENADE_TYPE_LABELS: Readonly<Record<string, string>> = {
  frag_grenade: 'Frag',
  flash_grenade: 'Flash',
  smoke_grenade: 'Smoke',
  gas_grenade: 'Gas',
};

const BOSS_ROLE_ALLOWLIST: ReadonlySet<string> = new Set([
  'sectantPriest',
  'infectedTagilla',
]);

function isBossRole(name: string): boolean {
  return /^boss/i.test(name) || BOSS_ROLE_ALLOWLIST.has(name);
}

function normalizeArmorCollider(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const direct = ARMOR_COLLIDER_ZONES[trimmed];
  if (direct) {
    return direct;
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('chest')) {
    return 'Chest';
  }
  if (lower.includes('back')) {
    return 'Back';
  }
  if (lower.includes('side')) {
    return 'Side';
  }
  return null;
}

function collectArmorZoneLabels(props: JsonRecord): string | null {
  const zones = new Set<string>();
  const addFromList = (arr: unknown): void => {
    if (!Array.isArray(arr)) {
      return;
    }
    for (const entry of arr) {
      if (typeof entry !== 'string') {
        continue;
      }
      const mapped = normalizeArmorCollider(entry);
      if (mapped) {
        zones.add(mapped);
      }
    }
  };

  addFromList(props['armorColliders']);
  addFromList(props['armorPlateColliders']);

  const slots = getArray(props, 'Slots');
  if (slots) {
    for (const slot of slots) {
      if (!isRecord(slot)) {
        continue;
      }
      const slotProps = getRecord(slot, '_props');
      const filters = slotProps ? getArray(slotProps, 'filters') : undefined;
      const firstFilter = filters && filters.length > 0 && isRecord(filters[0]) ? filters[0] : undefined;
      if (firstFilter) {
        addFromList(firstFilter['armorColliders']);
        addFromList(firstFilter['armorPlateColliders']);
      }
    }
  }

  if (zones.size === 0) {
    return null;
  }
  const sorted = [...zones].sort((a, b) => a.localeCompare(b));
  return sorted.length > 4
    ? `${sorted.slice(0, 4).join(', ')} +${sorted.length - 4}`
    : sorted.join(', ');
}

function formatSingleStimBuff(buff: JsonRecord): string | null {
  const buffType = getNonEmptyString(buff, 'BuffType');
  if (!buffType) {
    return null;
  }
  const value = parseFiniteNumber(buff['Value']) ?? 0;
  const skillName = getNonEmptyString(buff, 'SkillName');
  if (buffType === 'SkillRate' && skillName) {
    return `${skillName} ${formatSigned(value)}`;
  }
  switch (buffType) {
    case 'HealthRate':
      return value !== 0 ? `Health ${formatSigned(value)}/s` : null;
    case 'EnergyRate':
      return value !== 0 ? `Energy ${formatSigned(value)}/s` : null;
    case 'HydrationRate':
      return value !== 0 ? `Hydration ${formatSigned(value)}/s` : null;
    case 'StaminaRate':
      return value !== 0 ? `Stamina ${formatSigned(value)}/s` : null;
    case 'MaxStamina':
      return value !== 0 ? `Max Stamina ${formatSigned(value)}` : null;
    case 'WeightLimit': {
      if (value === 0) {
        return null;
      }
      const pct = Math.abs(value) <= 2 ? Math.round(value * 100) : value;
      return `Weight ${formatSigned(pct, '%')}`;
    }
    case 'DamageModifier': {
      if (value === 0) {
        return null;
      }
      const pct = Math.abs(value) <= 2 ? Math.round(value * 100) : value;
      return `Dmg Taken ${formatSigned(pct, '%')}`;
    }
    case 'RemoveAllBloodLosses':
      return 'Stops Bleed';
    case 'Pain':
      return 'Pain';
    case 'HandsTremor':
      return 'Tremor';
    case 'Contusion':
      return 'Contusion';
    case 'Antidote':
      return 'Antidote';
    case 'BodyTemperature':
      return value !== 0 ? `Temp ${formatSigned(value)}°C` : null;
    default:
      return value !== 0 ? `${buffType} ${formatSigned(value)}` : buffType;
  }
}

/**
 * Extracts compact human-readable stimulator buff summaries keyed by `StimulatorBuffs` ID
 * from already-loaded `globals.json` (live) or `snapshot.globals` (v2 snapshot).
 */
export function extractStimulatorBuffsFromGlobals(globalsRaw: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (!isRecord(globalsRaw)) {
    return result;
  }
  const config = getRecord(globalsRaw, 'config');
  const health = config ? getRecord(config, 'Health') : undefined;
  const effects = health ? getRecord(health, 'Effects') : undefined;
  const stimulator = effects ? getRecord(effects, 'Stimulator') : undefined;
  const buffsMap = stimulator ? getRecord(stimulator, 'Buffs') : undefined;
  if (!buffsMap) {
    return result;
  }

  for (const [buffKey, rawList] of Object.entries(buffsMap)) {
    if (!Array.isArray(rawList) || buffKey.trim().length === 0) {
      continue;
    }
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawList) {
      if (!isRecord(entry)) {
        continue;
      }
      const label = formatSingleStimBuff(entry);
      if (label && !seen.has(label)) {
        seen.add(label);
        labels.push(label);
      }
    }
    if (labels.length === 0) {
      result.set(buffKey, buffKey);
    } else if (labels.length <= 3) {
      result.set(buffKey, `${buffKey} (${labels.join(', ')})`);
    } else {
      result.set(buffKey, `${buffKey} (${labels.slice(0, 3).join(', ')} +${labels.length - 3})`);
    }
  }
  return result;
}

function formatDamageEffectName(raw: string): string {
  return DAMAGE_EFFECT_LABELS[raw] ?? raw;
}

export type HoverMeta = Record<string, string | number | boolean>;

export function parseFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  if (Number.isInteger(value)) {
    return String(value === 0 ? 0 : value);
  }
  const rounded = Math.round(value * 100) / 100;
  return String(rounded === 0 ? 0 : rounded);
}

function formatSigned(value: number, suffix = ''): string {
  const rounded = Math.round(value * 100) / 100;
  const normalized = rounded === 0 ? 0 : rounded;
  return `${normalized > 0 ? '+' : ''}${formatCompactNumber(normalized)}${suffix}`;
}

function formatCaliber(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('Caliber') && trimmed.length > 7 ? trimmed.slice(7) : trimmed;
}

export function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '0s';
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  if (mins > 0) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  return `${secs}s`;
}

export function coerceArmorClass(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
  }
  if (typeof raw === 'string') {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  }
  return 0;
}

function getAncestors(
  id: string,
  parentById: ReadonlyMap<string, string>
): Set<string> {
  const ancestors = new Set<string>();
  let curr = parentById.get(id);
  let depth = 0;
  while (curr && depth < MAX_ANCESTOR_DEPTH && !ancestors.has(curr)) {
    ancestors.add(curr);
    curr = parentById.get(curr);
    depth++;
  }
  return ancestors;
}

function formatClassRange(classes: readonly number[]): string {
  let min = classes[0]!;
  let max = classes[0]!;
  for (const c of classes) {
    if (c < min) {
      min = c;
    }
    if (c > max) {
      max = c;
    }
  }
  return min === max ? `Class ${min}` : `Class ${min}–${max}`;
}

function resolvePlateSlotArmorSummary(
  props: JsonRecord,
  propsById: ReadonlyMap<string, JsonRecord>
): string | null {
  const slots = getArray(props, 'Slots');
  if (!slots || slots.length === 0) {
    return null;
  }

  const hardClasses: number[] = [];
  const softClasses: number[] = [];
  let totalDurability = 0;

  for (const slot of slots) {
    if (!isRecord(slot)) {
      continue;
    }
    const slotProps = getRecord(slot, '_props');
    if (!slotProps) {
      continue;
    }
    const filters = getArray(slotProps, 'filters');
    if (!filters || filters.length === 0 || !isRecord(filters[0])) {
      continue;
    }
    const firstFilter = filters[0];
    const plateId = normalizeMongoId(firstFilter['Plate']);
    if (!plateId) {
      continue;
    }
    const plateProps = propsById.get(plateId);
    if (!plateProps) {
      continue;
    }
    const pClass = coerceArmorClass(plateProps['armorClass']);
    if (pClass <= 0) {
      continue;
    }
    const maxDur = getNumber(plateProps, 'MaxDurability');
    const pDur = (maxDur !== undefined && maxDur > 0 ? maxDur : getNumber(plateProps, 'Durability')) ?? 0;
    if (pDur > 0) {
      totalDurability += pDur;
    }
    if (firstFilter['locked'] === true) {
      softClasses.push(pClass);
    } else {
      hardClasses.push(pClass);
    }
  }

  if (hardClasses.length === 0 && softClasses.length === 0) {
    return null;
  }

  const parts: string[] = [];
  if (hardClasses.length > 0) {
    parts.push(`Plates ${formatClassRange(hardClasses)}`);
  }
  if (softClasses.length > 0) {
    parts.push(`Soft ${formatClassRange(softClasses)}`);
  }
  if (totalDurability > 0) {
    parts.push(`Dur ${formatCompactNumber(totalDurability)}`);
  }
  return parts.join(' · ');
}

function extractGridCapacity(
  props: JsonRecord,
  nameById: ReadonlyMap<string, string>
): string | null {
  const grids = getArray(props, 'Grids');
  if (!grids || grids.length === 0) {
    return null;
  }
  let totalCells = 0;
  let validGrids = 0;
  const allowIds = new Set<string>();
  let allowsRootItem = false;

  for (const grid of grids) {
    if (!isRecord(grid)) {
      continue;
    }
    const gProps = getRecord(grid, '_props');
    if (!gProps) {
      continue;
    }
    const h = getNumber(gProps, 'cellsH');
    const v = getNumber(gProps, 'cellsV');
    if (h !== undefined && v !== undefined && h > 0 && v > 0) {
      totalCells += h * v;
      validGrids++;
    }
    const filters = getArray(gProps, 'filters');
    if (filters) {
      for (const flt of filters) {
        if (!isRecord(flt)) {
          continue;
        }
        const inc = getArray(flt, 'Filter');
        if (!inc) {
          continue;
        }
        for (const rawId of inc) {
          const norm = normalizeMongoId(rawId);
          if (!norm) {
            continue;
          }
          if (norm === ROOT_ITEM_NODE_ID) {
            allowsRootItem = true;
          } else {
            allowIds.add(norm);
          }
        }
      }
    }
  }
  if (totalCells <= 0) {
    return null;
  }

  const gridLabel = `${validGrids} ${validGrids === 1 ? 'grid' : 'grids'}`;
  if (!allowsRootItem && allowIds.size > 0) {
    let filterText: string;
    if (allowIds.size <= 2) {
      const resolved = [...allowIds]
        .map((fid) => nameById.get(fid) ?? fid)
        .sort((a, b) => a.localeCompare(b));
      filterText = `filtered: ${resolved.join(', ')}`;
    } else {
      filterText = `filtered: ${allowIds.size} types`;
    }
    return `${totalCells} slots (${gridLabel} · ${filterText})`;
  }
  return `${totalCells} slots (${gridLabel})`;
}

function setCapped(
  out: HoverMeta,
  key: string,
  value: string | number | boolean,
  cap = MAX_HOVER_STAT_KEYS
): void {
  if (key in out || Object.keys(out).length < cap) {
    out[key] = value;
  }
}

export interface BuildItemHoverMetaInput {
  id: string;
  props: JsonRecord;
  parentById: ReadonlyMap<string, string>;
  propsById: ReadonlyMap<string, JsonRecord>;
  nameById: ReadonlyMap<string, string>;
  stimulatorBuffsByKey?: ReadonlyMap<string, string>;
}

/**
 * Extracts at most 6 compact scalar stat keys for a non-Node EFT item.
 * Identical across live SPT_Data (`_props`) and v2 snapshots (`props`).
 */
export function buildItemHoverMeta(input: BuildItemHoverMetaInput): HoverMeta {
  const { id, props, parentById, propsById, nameById, stimulatorBuffsByKey } = input;
  const meta: HoverMeta = {};
  const ancestors = getAncestors(id, parentById);

  if (ancestors.has(AMMO_NODE_ID)) {
    const caliber = getNonEmptyString(props, 'Caliber');
    if (caliber) {
      setCapped(meta, 'Caliber', formatCaliber(caliber));
    }
    const dmg = getNumber(props, 'Damage');
    const pen = getNumber(props, 'PenetrationPower');
    const armorDmg = getNumber(props, 'ArmorDamage');
    // Always use ProjectileCount (slugs in SPT 5.0 carry buckshotBullets: 8 with ProjectileCount: 1)
    const projCount = getNumber(props, 'ProjectileCount');
    const pellets = projCount !== undefined && projCount > 1 ? Math.trunc(projCount) : 1;
    const ballistics: string[] = [];
    if (dmg !== undefined) {
      ballistics.push(
        pellets > 1
          ? `Dmg ${formatCompactNumber(dmg)}×${pellets} (${formatCompactNumber(dmg * pellets)})`
          : `Dmg ${formatCompactNumber(dmg)}`
      );
    }
    if (pen !== undefined) {
      ballistics.push(`Pen ${formatCompactNumber(pen)}`);
    }
    if (armorDmg !== undefined) {
      ballistics.push(`Armor ${formatCompactNumber(armorDmg)}%`);
    }
    if (ballistics.length > 0) {
      setCapped(meta, 'Ballistics', ballistics.join(' · '));
    }

    const speed = getNumber(props, 'InitialSpeed');
    if (speed !== undefined && speed > 0) {
      setCapped(meta, 'Velocity', `${formatCompactNumber(speed)} m/s`);
    }

    const effects: string[] = [];
    if (props['Tracer'] === true) {
      const color = getNonEmptyString(props, 'TracerColor');
      effects.push(color ? `Tracer (${color})` : 'Tracer');
    }
    const heavyBleed = getNumber(props, 'HeavyBleedingDelta');
    if (heavyBleed !== undefined && heavyBleed > 0) {
      effects.push(`Heavy Bleed +${Math.round(heavyBleed * 100)}%`);
    }
    const lightBleed = getNumber(props, 'LightBleedingDelta');
    if (lightBleed !== undefined && lightBleed > 0) {
      effects.push(`Light Bleed +${Math.round(lightBleed * 100)}%`);
    }
    const frag = getNumber(props, 'FragmentationChance');
    if (frag !== undefined && frag >= 0.05) {
      effects.push(`Frag ${Math.round(frag * 100)}%`);
    }
    if (effects.length > 0) {
      setCapped(meta, 'Effects', effects.join(', '));
    }
  } else if (ancestors.has(WEAPON_NODE_ID)) {
    const caliber = getNonEmptyString(props, 'ammoCaliber');
    if (caliber) {
      setCapped(meta, 'Caliber', formatCaliber(caliber));
    }
    const rpm = getNumber(props, 'bFirerate');
    const fireTypesRaw = getArray(props, 'weapFireType');
    const fireModes = fireTypesRaw
      ? fireTypesRaw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    if (rpm !== undefined && rpm > 0) {
      setCapped(
        meta,
        'Fire',
        fireModes.length > 0
          ? `${formatCompactNumber(rpm)} RPM (${fireModes.join(', ')})`
          : `${formatCompactNumber(rpm)} RPM`
      );
    } else if (fireModes.length > 0) {
      setCapped(meta, 'Fire', fireModes.join(', '));
    }

    const handling: string[] = [];
    const ergo = getNumber(props, 'Ergonomics');
    if (ergo !== undefined) {
      handling.push(`Ergo ${formatCompactNumber(ergo)}`);
    }
    const recUp = getNumber(props, 'RecoilForceUp');
    const recBack = getNumber(props, 'RecoilForceBack');
    if (recUp !== undefined && recBack !== undefined) {
      handling.push(`Recoil ${formatCompactNumber(recUp)} / ${formatCompactNumber(recBack)}`);
    }
    if (handling.length > 0) {
      setCapped(meta, 'Handling', handling.join(' · '));
    }

    const defAmmo = normalizeMongoId(props['defAmmo']);
    if (defAmmo) {
      const ammoName = nameById.get(defAmmo);
      if (ammoName) {
        setCapped(meta, 'Default Ammo', ammoName);
      }
    }
  } else if (ancestors.has(MEDS_NODE_ID)) {
    const maxHp = getNumber(props, 'MaxHpResource');
    const useTime = getNumber(props, 'medUseTime');
    const parts: string[] = [];
    if (maxHp !== undefined && maxHp > 0) {
      parts.push(`${formatCompactNumber(maxHp)} HP`);
    }
    if (useTime !== undefined && useTime > 0) {
      parts.push(`${formatCompactNumber(useTime)}s use`);
    }
    if (parts.length > 0) {
      setCapped(meta, 'Med', parts.join(' · '));
    }
    const effectsDmg = getRecord(props, 'effects_damage');
    if (effectsDmg) {
      const treats = Object.keys(effectsDmg)
        .filter((k) => k.trim().length > 0)
        .sort((a, b) => a.localeCompare(b))
        .map((k) => formatDamageEffectName(k));
      if (treats.length > 0) {
        setCapped(meta, 'Treats', treats.slice(0, 5).join(', '));
      }
    }
  } else if (ancestors.has(FOOD_DRINK_NODE_ID)) {
    const maxRes = getNumber(props, 'MaxResource');
    const useTime = getNumber(props, 'foodUseTime');
    const parts: string[] = [];
    if (maxRes !== undefined && maxRes > 0) {
      parts.push(`${formatCompactNumber(maxRes)} units`);
    }
    if (useTime !== undefined && useTime > 0) {
      parts.push(`${formatCompactNumber(useTime)}s use`);
    }
    if (parts.length > 0) {
      setCapped(meta, 'Consumable', parts.join(' · '));
    }
    const healthEffects = getRecord(props, 'effects_health');
    if (healthEffects) {
      const deltas: string[] = [];
      for (const [k, rawVal] of Object.entries(healthEffects).sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        if (!isRecord(rawVal)) {
          continue;
        }
        const val = getNumber(rawVal, 'value');
        if (val !== undefined && val !== 0) {
          deltas.push(`${k} ${formatSigned(val)}`);
        }
      }
      if (deltas.length > 0) {
        setCapped(meta, 'Effects', deltas.slice(0, 4).join(' · '));
      }
    }
  } else if (ancestors.has(KEY_NODE_ID)) {
    const maxUses = getNumber(props, 'MaximumNumberOfUsage');
    if (maxUses !== undefined) {
      setCapped(meta, 'Uses', maxUses === 0 ? 'Unlimited' : formatCompactNumber(maxUses));
    }
  } else if (ancestors.has(MAGAZINE_NODE_ID)) {
    const carts = getArray(props, 'Cartridges');
    const maxCount =
      carts && carts.length > 0 && isRecord(carts[0])
        ? getNumber(carts[0], '_max_count')
        : undefined;
    const ergo = getNumber(props, 'Ergonomics');
    const parts: string[] = [];
    if (maxCount !== undefined && maxCount > 0) {
      parts.push(`${formatCompactNumber(maxCount)} rds`);
    }
    if (ergo !== undefined && ergo !== 0) {
      parts.push(`Ergo ${formatSigned(ergo)}`);
    }
    if (parts.length > 0) {
      setCapped(meta, 'Mag', parts.join(' · '));
    }
  } else if (ancestors.has(GRENADE_NODE_ID)) {
    const rawType = getNonEmptyString(props, 'ThrowType');
    const typeLabel = rawType ? (GRENADE_TYPE_LABELS[rawType] ?? rawType) : 'Grenade';
    const fuse = getNumber(props, 'ExplDelay');
    const contact = getNumber(props, 'MinTimeToContactExplode');
    const emit = getNumber(props, 'EmitTime');
    const gParts: string[] = [typeLabel];
    if (contact !== undefined && contact > 0) {
      gParts.push(
        fuse !== undefined && fuse > 0
          ? `Impact ${formatCompactNumber(contact)}s (${formatCompactNumber(fuse)}s fuse)`
          : `Impact ${formatCompactNumber(contact)}s`
      );
    } else if (fuse !== undefined && fuse > 0) {
      gParts.push(`${formatCompactNumber(fuse)}s fuse`);
    }
    if (emit !== undefined && emit > 0) {
      gParts.push(`${formatCompactNumber(emit)}s cloud`);
    }
    setCapped(meta, 'Grenade', gParts.join(' · '));

    const frags = getNumber(props, 'FragmentsCount');
    const minDist = getNumber(props, 'MinExplosionDistance');
    const maxDist = getNumber(props, 'MaxExplosionDistance');
    const contDist = getNumber(props, 'ContusionDistance');
    const blastParts: string[] = [];
    if (frags !== undefined && frags > 0) {
      blastParts.push(`${formatCompactNumber(frags)} frags`);
    }
    if (maxDist !== undefined && maxDist > 0) {
      blastParts.push(
        minDist !== undefined && minDist > 0 && minDist !== maxDist
          ? `${formatCompactNumber(minDist)}–${formatCompactNumber(maxDist)}m`
          : `${formatCompactNumber(maxDist)}m`
      );
    }
    if (blastParts.length > 0) {
      setCapped(meta, 'Blast', blastParts.join(' · '));
    } else if (contDist !== undefined && contDist > 0) {
      setCapped(meta, 'Blast', `${formatCompactNumber(contDist)}m stun`);
    }
  } else if (ancestors.has(MOD_NODE_ID)) {
    const parts: string[] = [];
    const ergo = getNumber(props, 'Ergonomics');
    if (ergo !== undefined && ergo !== 0) {
      parts.push(`Ergo ${formatSigned(ergo)}`);
    }
    const recoil = getNumber(props, 'Recoil');
    if (recoil !== undefined && recoil !== 0) {
      parts.push(`Recoil ${formatSigned(recoil, '%')}`);
    }
    const acc = getNumber(props, 'Accuracy');
    if (acc !== undefined && acc !== 0) {
      parts.push(`Acc ${formatSigned(acc, '%')}`);
    }
    const vel = getNumber(props, 'Velocity');
    if (vel !== undefined && vel !== 0) {
      parts.push(`Vel ${formatSigned(vel, '%')}`);
    }
    if (parts.length > 0) {
      setCapped(meta, 'Mod Stats', parts.join(' · '));
    }
  }

  // Optics / Sights (descend from MOD_NODE_ID, so runs alongside Mod Stats; suppresses 1x clutter)
  if (ancestors.has(SIGHT_NODE_ID)) {
    const isThermal = ancestors.has(THERMAL_NODE_ID);
    const isNvg = ancestors.has(NIGHT_VISION_NODE_ID);
    const zoomsRaw = getArray(props, 'Zooms');
    const zoomVals: number[] = [];
    if (zoomsRaw) {
      for (const row of zoomsRaw) {
        if (!Array.isArray(row)) {
          continue;
        }
        for (const z of row) {
          const parsed = parseFiniteNumber(z);
          if (parsed !== undefined && parsed > 0) {
            zoomVals.push(parsed);
          }
        }
      }
    }
    const minZoom = zoomVals.length > 0 ? Math.min(...zoomVals) : 0;
    const maxZoom = zoomVals.length > 0 ? Math.max(...zoomVals) : 0;
    if (maxZoom > 1 || isThermal || isNvg) {
      const opticParts: string[] = [];
      if (isThermal) {
        opticParts.push('Thermal');
      } else if (isNvg) {
        opticParts.push('NVG');
      }
      if (maxZoom > 1) {
        opticParts.push(
          minZoom === maxZoom
            ? `${formatCompactNumber(maxZoom)}x`
            : `${formatCompactNumber(minZoom)}–${formatCompactNumber(maxZoom)}x`
        );
      }
      const range = getNumber(props, 'SightingRange');
      if (range !== undefined && range > 0) {
        opticParts.push(`${formatCompactNumber(range)}m`);
      }
      if (opticParts.length > 0) {
        setCapped(meta, 'Optic', opticParts.join(' · '));
      }
    }
  }

  // Stimulator buffs (injectors & buffed consumables)
  const stimBuffKey = getNonEmptyString(props, 'StimulatorBuffs');
  if (stimBuffKey) {
    setCapped(meta, 'Buffs', stimulatorBuffsByKey?.get(stimBuffKey) ?? stimBuffKey);
  }

  // Armor / Plate / Helmet / Carrier stats (zones fold directly into Armor line)
  const armorZones = collectArmorZoneLabels(props);
  const ownArmorClass = coerceArmorClass(props['armorClass']);
  if (ownArmorClass > 0) {
    const parts: string[] = [`Class ${ownArmorClass}`];
    const maxDur = getNumber(props, 'MaxDurability');
    const dur = maxDur !== undefined && maxDur > 0 ? maxDur : getNumber(props, 'Durability');
    if (dur !== undefined && dur > 0) {
      parts.push(`Dur ${formatCompactNumber(dur)}`);
    }
    const mat = getNonEmptyString(props, 'ArmorMaterial');
    if (mat) {
      parts.push(mat);
    }
    if (armorZones) {
      parts.push(armorZones);
    }
    setCapped(meta, 'Armor', parts.join(' · '));
  } else {
    const plateSummary = resolvePlateSlotArmorSummary(props, propsById);
    if (plateSummary) {
      setCapped(
        meta,
        'Armor',
        armorZones ? `${plateSummary} · ${armorZones}` : plateSummary
      );
    }
  }

  const deaf = getNonEmptyString(props, 'DeafStrength');
  if (deaf && deaf !== 'None') {
    setCapped(meta, 'Deafness', deaf);
  }

  const speedPen = getNumber(props, 'speedPenaltyPercent');
  const ergoPen = getNumber(props, 'weaponErgonomicPenalty');
  if (
    (speedPen !== undefined && speedPen !== 0) ||
    (ergoPen !== undefined && ergoPen !== 0)
  ) {
    const penParts: string[] = [];
    if (speedPen !== undefined && speedPen !== 0) {
      penParts.push(`Speed ${formatSigned(speedPen, '%')}`);
    }
    if (ergoPen !== undefined && ergoPen !== 0) {
      penParts.push(`Ergo ${formatSigned(ergoPen)}`);
    }
    setCapped(meta, 'Penalties', penParts.join(' · '));
  }

  const gridCapacity = extractGridCapacity(props, nameById);
  if (gridCapacity) {
    setCapped(meta, 'Capacity', gridCapacity);
  }

  const sparseFlags: string[] = [];
  if (props['IsSpecialSlotOnly'] === true) {
    sparseFlags.push('Special slot only');
  }
  if (props['IsUnremovable'] === true) {
    sparseFlags.push('Unremovable');
  }
  if (sparseFlags.length > 0) {
    setCapped(meta, 'Flags', sparseFlags.join(' · '));
  }

  const weight = getNumber(props, 'Weight');
  if (weight !== undefined && weight > 0) {
    setCapped(meta, 'Weight', `${formatCompactNumber(weight)} kg`);
  }

  return meta;
}

export interface BuildQuestHoverMetaInput {
  rawQuest: JsonRecord;
  resolveLocationName: (locationId: string) => string | undefined;
  resolveQuestName: (questId: string) => string | undefined;
}

/**
 * Extracts normalized quest hover stats (handles both live SPT_Data PascalCase
 * and v2 snapshot camelCase condition/reward keys identically).
 */
export function buildQuestHoverMeta(input: BuildQuestHoverMetaInput): HoverMeta {
  const { rawQuest, resolveLocationName, resolveQuestName } = input;
  const meta: HoverMeta = {};

  const rawLoc = getNonEmptyString(rawQuest, 'location') ?? 'any';
  const lower = rawLoc.toLowerCase();
  if (lower === 'any') {
    setCapped(meta, 'Map', 'Any');
  } else if (lower === 'event_maptab') {
    setCapped(meta, 'Map', 'Event');
  } else {
    const locId = normalizeMongoId(rawLoc);
    if (locId) {
      setCapped(meta, 'Map', resolveLocationName(locId) ?? locId);
    }
  }

  const conds = getRecord(rawQuest, 'conditions');
  if (conds) {
    const startList =
      getArray(conds, 'AvailableForStart') ?? getArray(conds, 'availableForStart');
    if (startList && startList.length > 0) {
      let minLevel: number | undefined;
      const prereqIds: string[] = [];
      const seenPrereq = new Set<string>();

      for (const cond of startList) {
        if (!isRecord(cond)) {
          continue;
        }
        const cType = getNonEmptyString(cond, 'conditionType');
        if (cType === 'Level') {
          const val = parseFiniteNumber(cond['value']);
          const lv = val !== undefined ? Math.trunc(val) : 0;
          if (lv > 0 && (minLevel === undefined || lv > minLevel)) {
            minLevel = lv;
          }
        } else if (cType === 'Quest') {
          const targetList = getArray(cond, 'targets') ?? getArray(cond, 'target');
          if (targetList && targetList.length > 0) {
            for (const t of targetList) {
              const qid = normalizeMongoId(t);
              if (qid && !seenPrereq.has(qid)) {
                seenPrereq.add(qid);
                prereqIds.push(qid);
              }
            }
          } else {
            const single = normalizeMongoId(cond['target']);
            if (single && !seenPrereq.has(single)) {
              seenPrereq.add(single);
              prereqIds.push(single);
            }
          }
        }
      }

      const reqParts: string[] = [];
      if (minLevel !== undefined) {
        reqParts.push(`Lv ${minLevel}`);
      }
      if (prereqIds.length === 1) {
        const qid = prereqIds[0]!;
        reqParts.push(`Prereq: ${resolveQuestName(qid) ?? qid}`);
      } else if (prereqIds.length > 1) {
        const sortedNames = prereqIds
          .map((qid) => resolveQuestName(qid) ?? qid)
          .sort((a, b) => a.localeCompare(b));
        reqParts.push(`Prereq: ${sortedNames[0]!} +${sortedNames.length - 1}`);
      }
      if (reqParts.length > 0) {
        setCapped(meta, 'Requirements', reqParts.join(' · '));
      }
    }

    const finishList =
      getArray(conds, 'AvailableForFinish') ?? getArray(conds, 'availableForFinish');
    if (finishList && finishList.length > 0) {
      setCapped(meta, 'Objectives', finishList.length);
    }
  }

  const rewards = getRecord(rawQuest, 'rewards');
  if (rewards) {
    const successList = getArray(rewards, 'Success') ?? getArray(rewards, 'success');
    if (successList && successList.length > 0) {
      let totalXp = 0;
      let totalRep = 0;
      let itemRewards = 0;
      let offerUnlocks = 0;
      let craftUnlocks = 0;
      let traderUnlocks = 0;
      let mapUnlocks = 0;
      let skillRewards = 0;
      let achievementRewards = 0;
      let outfitRewards = 0;

      for (const rew of successList) {
        if (!isRecord(rew)) {
          continue;
        }
        const rType = getNonEmptyString(rew, 'type');
        const val = parseFiniteNumber(rew['value']);
        if (rType === 'Experience' && val !== undefined && val > 0) {
          totalXp += Math.round(val);
        } else if (rType === 'TraderStanding' && val !== undefined && val !== 0) {
          totalRep += val;
        } else if (rType === 'Item') {
          itemRewards++;
        } else if (rType === 'AssortmentUnlock') {
          offerUnlocks++;
        } else if (rType === 'ProductionScheme') {
          craftUnlocks++;
        } else if (rType === 'TraderUnlock') {
          traderUnlocks++;
        } else if (rType === 'LocationUnlock') {
          mapUnlocks++;
        } else if (rType === 'Skill') {
          skillRewards++;
        } else if (rType === 'Achievement') {
          achievementRewards++;
        } else if (rType === 'CustomizationDirect') {
          outfitRewards++;
        }
      }

      const rewParts: string[] = [];
      if (totalXp > 0) {
        rewParts.push(`${totalXp.toLocaleString('en-US')} XP`);
      }
      const roundedRep = Math.round(totalRep * 100) / 100;
      if (roundedRep !== 0) {
        rewParts.push(`${formatSigned(roundedRep)} rep`);
      }
      if (itemRewards > 0) {
        rewParts.push(`${itemRewards} ${itemRewards === 1 ? 'item' : 'items'}`);
      }
      if (offerUnlocks > 0) {
        rewParts.push(`${offerUnlocks} ${offerUnlocks === 1 ? 'offer unlock' : 'offer unlocks'}`);
      }
      if (craftUnlocks > 0) {
        rewParts.push(`${craftUnlocks} ${craftUnlocks === 1 ? 'craft unlock' : 'craft unlocks'}`);
      }
      if (traderUnlocks > 0) {
        rewParts.push(
          `${traderUnlocks} ${traderUnlocks === 1 ? 'trader unlock' : 'trader unlocks'}`
        );
      }
      if (mapUnlocks > 0) {
        rewParts.push(`${mapUnlocks} ${mapUnlocks === 1 ? 'map unlock' : 'map unlocks'}`);
      }
      if (skillRewards > 0) {
        rewParts.push(`${skillRewards} ${skillRewards === 1 ? 'skill' : 'skills'}`);
      }
      if (achievementRewards > 0) {
        rewParts.push(
          `${achievementRewards} ${achievementRewards === 1 ? 'achievement' : 'achievements'}`
        );
      }
      if (outfitRewards > 0) {
        rewParts.push(`${outfitRewards} ${outfitRewards === 1 ? 'outfit' : 'outfits'}`);
      }
      if (rewParts.length > 0) {
        setCapped(meta, 'Rewards', rewParts.join(' · '));
      }
    }
  }

  const questFlags: string[] = [];
  if (rawQuest['isStoryQuest'] === true) {
    questFlags.push('Story');
  }
  const failList = conds ? (getArray(conds, 'Fail') ?? getArray(conds, 'fail')) : undefined;
  if (failList && failList.length > 0) {
    questFlags.push('Can fail');
  }
  if (rawQuest['restartable'] === true) {
    questFlags.push('Restartable');
  }
  if (questFlags.length > 0) {
    setCapped(meta, 'Flags', questFlags.join(' · '));
  }

  return meta;
}

/**
 * Extracts normalized hideout area stats, explicitly excluding unbuilt stage "0".
 */
export function buildHideoutAreaHoverMeta(rawArea: JsonRecord): HoverMeta {
  const meta: HoverMeta = {};
  const stages = getRecord(rawArea, 'stages');
  if (stages) {
    let maxStage = 0;
    for (const key of Object.keys(stages)) {
      const num = Number(key);
      if (Number.isInteger(num) && num > maxStage) {
        maxStage = num;
      }
    }
    if (maxStage > 0) {
      setCapped(meta, 'Stages', `Max Lv ${maxStage}`);
    }
  }
  if (rawArea['needsFuel'] === true) {
    setCapped(meta, 'Fuel', 'Required');
  }
  return meta;
}

/**
 * Extracts normalized hideout production recipe stats (craft duration & requirements).
 */
export function buildHideoutRecipeHoverMeta(rawRecipe: JsonRecord): HoverMeta {
  const meta: HoverMeta = {};
  const prodTime = parseFiniteNumber(rawRecipe['productionTime']);
  if (prodTime !== undefined && prodTime > 0) {
    setCapped(meta, 'Craft Time', formatDurationSeconds(prodTime));
  }

  const reqs = getArray(rawRecipe, 'requirements');
  if (reqs && reqs.length > 0) {
    const recipeAreaType = getNumber(rawRecipe, 'areaType');
    let matchedAreaLevel: number | undefined;
    let fallbackAreaLevel: number | undefined;
    let itemCount = 0;
    let toolCount = 0;

    for (const req of reqs) {
      if (!isRecord(req)) {
        continue;
      }
      const rType = getNonEmptyString(req, 'type');
      if (rType === 'Area') {
        const rawLv = getNumber(req, 'requiredLevel');
        const lv = rawLv !== undefined ? Math.trunc(rawLv) : 0;
        if (lv > 0) {
          const reqAreaType = getNumber(req, 'areaType');
          if (recipeAreaType !== undefined && reqAreaType === recipeAreaType) {
            matchedAreaLevel = matchedAreaLevel === undefined ? lv : Math.max(matchedAreaLevel, lv);
          } else {
            fallbackAreaLevel = fallbackAreaLevel === undefined ? lv : Math.max(fallbackAreaLevel, lv);
          }
        }
      } else if (rType === 'Item') {
        itemCount++;
      } else if (rType === 'Tool') {
        toolCount++;
      }
    }

    const areaLevel = matchedAreaLevel ?? fallbackAreaLevel;

    const parts: string[] = [];
    if (areaLevel !== undefined) {
      parts.push(`Lv ${areaLevel}`);
    }
    const ingParts: string[] = [];
    if (itemCount > 0) {
      ingParts.push(`${itemCount} ${itemCount === 1 ? 'item' : 'items'}`);
    }
    if (toolCount > 0) {
      ingParts.push(`${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`);
    }
    if (ingParts.length > 0) {
      parts.push(ingParts.join(', '));
    }
    if (parts.length > 0) {
      setCapped(meta, 'Requires', parts.join(' · '));
    }
  }

  const recipeFlags: string[] = [];
  if (rawRecipe['locked'] === true) {
    recipeFlags.push('Locked');
  }
  if (rawRecipe['continuous'] === true) {
    recipeFlags.push('Continuous');
  }
  if (recipeFlags.length > 0) {
    setCapped(meta, 'Flags', recipeFlags.join(' · '));
  }

  return meta;
}

export interface BuildLocationHoverMetaInput {
  mapKey: string;
  base: JsonRecord;
  bossSpawns?: readonly unknown[];
  exits?: readonly unknown[];
  secretExits?: readonly unknown[];
  resolveItemName: (itemId: string) => string | undefined;
}

/**
 * Extracts compact <= 4 line location hover stats with exact live/snapshot parity.
 * Intentionally omits `Insurance` (divergent in live base.json vs v2 snapshot) and `allExtracts.json`.
 */
export function buildLocationHoverMeta(input: BuildLocationHoverMetaInput): HoverMeta {
  const { mapKey, base, resolveItemName } = input;
  const meta: HoverMeta = { MapKey: mapKey };

  const raidParts: string[] = [];
  const timer = parseFiniteNumber(base['EscapeTimeLimit'] ?? base['escapeTimeLimit']);
  if (timer !== undefined && timer > 0 && timer < 1440) {
    raidParts.push(`${Math.trunc(timer)}m`);
  }
  const botMax = parseFiniteNumber(base['BotMax'] ?? base['botMax']);
  if (botMax !== undefined && botMax > 0) {
    raidParts.push(`max ${Math.trunc(botMax)} bots`);
  }
  const lvMin = parseFiniteNumber(
    base['RequiredPlayerLevelMin'] ?? base['requiredPlayerLevelMin']
  );
  const lvMax = parseFiniteNumber(
    base['RequiredPlayerLevelMax'] ?? base['requiredPlayerLevelMax']
  );
  const minVal = lvMin !== undefined ? Math.trunc(lvMin) : 0;
  const maxVal = lvMax !== undefined ? Math.trunc(lvMax) : 0;
  if (minVal > 1 || (maxVal > 0 && maxVal < 99)) {
    if (maxVal > 0 && minVal === maxVal) {
      raidParts.push(`Lv ${minVal}`);
    } else if (maxVal > 0) {
      raidParts.push(`Lv ${minVal}–${maxVal}`);
    } else {
      raidParts.push(`Lv ${minVal}+`);
    }
  }
  if (raidParts.length > 0) {
    setCapped(meta, 'Raid', raidParts.join(' · '));
  }

  const exitsList = input.exits ?? getArray(base, 'exits') ?? [];
  const secretList = input.secretExits ?? getArray(base, 'secretExits') ?? [];
  const accessKeysRaw = getArray(base, 'AccessKeys') ?? getArray(base, 'accessKeys') ?? [];
  const accessKeyIds: string[] = [];
  const seenKeys = new Set<string>();
  for (const rawKey of accessKeysRaw) {
    const kid = normalizeMongoId(rawKey);
    if (kid && !seenKeys.has(kid)) {
      seenKeys.add(kid);
      accessKeyIds.push(kid);
    }
  }
  accessKeyIds.sort((a, b) => a.localeCompare(b));

  const extractParts: string[] = [];
  if (exitsList.length > 0 || secretList.length > 0) {
    extractParts.push(
      secretList.length > 0
        ? `${exitsList.length} (+${secretList.length} secret)`
        : `${exitsList.length}`
    );
  }
  if (accessKeyIds.length > 0) {
    const firstKey = accessKeyIds[0]!;
    const keyLabel = resolveItemName(firstKey) ?? firstKey;
    extractParts.push(
      accessKeyIds.length > 1 ? `Key: ${keyLabel} +${accessKeyIds.length - 1}` : `Key: ${keyLabel}`
    );
  }
  if (extractParts.length > 0) {
    setCapped(meta, 'Extracts', extractParts.join(' · '));
  }

  const bossList = input.bossSpawns ?? getArray(base, 'BossLocationSpawn') ?? [];
  const bossNames = new Set<string>();
  for (const entry of bossList) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = getNonEmptyString(entry, 'BossName') ?? getNonEmptyString(entry, 'bossName');
    if (name && isBossRole(name)) {
      bossNames.add(name);
    }
  }
  if (bossNames.size > 0) {
    const sorted = [...bossNames].sort((a, b) => a.localeCompare(b));
    setCapped(
      meta,
      'Bosses',
      sorted.length > 4
        ? `${sorted.slice(0, 4).join(', ')} +${sorted.length - 4}`
        : sorted.join(', ')
    );
  }

  return meta;
}

export interface BuildTraderHoverMetaInput {
  base?: JsonRecord;
  uniqueSuitCount?: number;
}

/**
 * Extracts compact <= 3 line trader hover stats (Currency, Loyalty, Services)
 * across live `base.json` (snake_case) and v2 snapshot `base` (camelCase).
 */
export function buildTraderHoverMeta(input: BuildTraderHoverMetaInput): HoverMeta {
  const { base, uniqueSuitCount = 0 } = input;
  const meta: HoverMeta = {};
  if (!base) {
    return meta;
  }

  const currency = getNonEmptyString(base, 'currency');
  if (currency) {
    setCapped(meta, 'Currency', currency);
  }

  const loyaltyParts: string[] = [];
  const levels = getArray(base, 'loyaltyLevels');
  if (levels && levels.length > 0) {
    let minLv: number | undefined;
    let maxLv = 0;
    for (const lvl of levels) {
      if (!isRecord(lvl)) {
        continue;
      }
      const ml = parseFiniteNumber(lvl['minLevel']);
      if (ml !== undefined && ml > 0) {
        const iv = Math.trunc(ml);
        if (minLv === undefined || iv < minLv) {
          minLv = iv;
        }
        if (iv > maxLv) {
          maxLv = iv;
        }
      }
    }
    const tierText = `${levels.length} ${levels.length === 1 ? 'tier' : 'tiers'}`;
    loyaltyParts.push(
      levels.length > 1 && minLv !== undefined && maxLv > 1 && maxLv > minLv
        ? `${tierText} (Lv ${minLv}–${maxLv})`
        : tierText
    );
  }
  if (base['availableInRaid'] === true) {
    loyaltyParts.push('In-Raid');
  }
  if (uniqueSuitCount > 0) {
    loyaltyParts.push(`${uniqueSuitCount} ${uniqueSuitCount === 1 ? 'suit' : 'suits'}`);
  }
  if (loyaltyParts.length > 0) {
    setCapped(meta, 'Loyalty', loyaltyParts.join(' · '));
  }

  const serviceParts: string[] = [];
  const insurance = getRecord(base, 'insurance');
  if (insurance && insurance['availability'] === true) {
    const minH = parseFiniteNumber(insurance['min_return_hour'] ?? insurance['minReturnHour']);
    const maxH = parseFiniteNumber(insurance['max_return_hour'] ?? insurance['maxReturnHour']);
    const holdH = parseFiniteNumber(insurance['max_storage_time'] ?? insurance['maxStorageTime']);
    const ret =
      minH !== undefined && maxH !== undefined && maxH > 0
        ? minH === maxH
          ? ` ${Math.trunc(minH)}h`
          : ` ${Math.trunc(minH)}–${Math.trunc(maxH)}h`
        : '';
    const hold = holdH !== undefined && holdH > 0 ? ` (${Math.trunc(holdH)}h hold)` : '';
    serviceParts.push(`Insurance${ret}${hold}`);
  }
  const repair = getRecord(base, 'repair');
  if (repair && repair['availability'] === true) {
    const quality = parseFiniteNumber(repair['quality']);
    serviceParts.push(
      quality !== undefined && quality > 0 ? `Repair Q ${formatCompactNumber(quality)}` : 'Repair'
    );
  }
  if (serviceParts.length > 0) {
    setCapped(meta, 'Services', serviceParts.join(' · '));
  }

  return meta;
}

export interface BuildScavCaseHoverMetaInput {
  rawRecipe: JsonRecord;
  resolveItemName: (itemId: string) => string | undefined;
}

const SCAV_YIELD_TIER_ORDER: readonly string[] = ['Common', 'Rare', 'Superrare'];

/**
 * Extracts compact 3-line Scav Case recipe stats (Cost, Duration, Yields).
 */
export function buildScavCaseHoverMeta(input: BuildScavCaseHoverMetaInput): HoverMeta {
  const { rawRecipe, resolveItemName } = input;
  const meta: HoverMeta = {};

  const reqs = getArray(rawRecipe, 'requirements');
  if (reqs && reqs.length > 0) {
    const costEntries: Array<{ id: string; count: number }> = [];
    for (const req of reqs) {
      if (!isRecord(req)) {
        continue;
      }
      const rType = getNonEmptyString(req, 'type');
      if (rType && rType !== 'Item') {
        continue;
      }
      const tpl = normalizeMongoId(req['templateId'] ?? req['_tpl'] ?? req['tpl']);
      const count = parseFiniteNumber(req['count']);
      if (tpl && count !== undefined && count > 0) {
        costEntries.push({ id: tpl, count: Math.round(count) });
      }
    }
    costEntries.sort((a, b) => a.id.localeCompare(b.id));
    if (costEntries.length > 0) {
      const first = costEntries[0]!;
      const name = resolveItemName(first.id) ?? first.id;
      const baseText = `${first.count.toLocaleString('en-US')} × ${name}`;
      setCapped(
        meta,
        'Cost',
        costEntries.length > 1 ? `${baseText} +${costEntries.length - 1}` : baseText
      );
    }
  }

  const prodTime = parseFiniteNumber(rawRecipe['productionTime']);
  if (prodTime !== undefined && prodTime > 0) {
    setCapped(meta, 'Duration', formatDurationSeconds(prodTime));
  }

  const endProducts = getRecord(rawRecipe, 'endProducts');
  if (endProducts) {
    const orderedKeys = [
      ...SCAV_YIELD_TIER_ORDER.filter((k) => k in endProducts),
      ...Object.keys(endProducts)
        .filter((k) => !SCAV_YIELD_TIER_ORDER.includes(k))
        .sort((a, b) => a.localeCompare(b)),
    ];
    const yields: string[] = [];
    for (const tier of orderedKeys) {
      const range = getRecord(endProducts, tier);
      if (!range) {
        continue;
      }
      const min = parseFiniteNumber(range['min']) ?? 0;
      const max = parseFiniteNumber(range['max']) ?? 0;
      if (min <= 0 && max <= 0) {
        continue;
      }
      const minI = Math.trunc(min);
      const maxI = Math.trunc(max);
      yields.push(minI === maxI ? `${tier} ${minI}` : `${tier} ${minI}–${maxI}`);
    }
    if (yields.length > 0) {
      setCapped(meta, 'Yields', yields.join(' · '));
    }
  }

  return meta;
}

export interface BuildSuitHoverMetaInput {
  rawSuit: JsonRecord;
  resolveItemName: (itemId: string) => string | undefined;
}

/**
 * Extracts compact 2-line trader suit unlock metadata (Unlock, Cost)
 * normalizing live `itemRequirements[*]._tpl` and v2 snapshot `itemRequirements[*].tpl`.
 */
export function buildSuitHoverMeta(input: BuildSuitHoverMetaInput): HoverMeta {
  const { rawSuit, resolveItemName } = input;
  const meta: HoverMeta = {};
  const reqs = getRecord(rawSuit, 'requirements');
  if (!reqs) {
    return meta;
  }

  const unlockParts: string[] = [];
  const profileLv = parseFiniteNumber(reqs['profileLevel']);
  if (profileLv !== undefined && profileLv > 0) {
    unlockParts.push(`Lv ${Math.trunc(profileLv)}`);
  }
  const ll = parseFiniteNumber(reqs['loyaltyLevel']);
  if (ll !== undefined && ll > 0) {
    unlockParts.push(`LL ${Math.trunc(ll)}`);
  }
  const standing = parseFiniteNumber(reqs['standing']);
  if (standing !== undefined && standing > 0) {
    unlockParts.push(`Rep ${formatCompactNumber(standing)}`);
  }
  const questReqs = getArray(reqs, 'questRequirements');
  if (questReqs && questReqs.length > 0) {
    unlockParts.push(`${questReqs.length} ${questReqs.length === 1 ? 'quest' : 'quests'}`);
  }
  const achReqs = getArray(reqs, 'achievementRequirements');
  if (achReqs && achReqs.length > 0) {
    unlockParts.push(`${achReqs.length} ${achReqs.length === 1 ? 'achievement' : 'achievements'}`);
  }
  const prestige = parseFiniteNumber(reqs['prestigeLevel']);
  if (prestige !== undefined && prestige > 0) {
    unlockParts.push(`Prestige ${Math.trunc(prestige)}`);
  }
  if (unlockParts.length > 0) {
    setCapped(meta, 'Unlock', unlockParts.join(' · '));
  }

  const itemReqs = getArray(reqs, 'itemRequirements');
  if (itemReqs && itemReqs.length > 0) {
    const items: Array<{ id: string; count: number }> = [];
    for (const ir of itemReqs) {
      if (!isRecord(ir)) {
        continue;
      }
      const tpl = normalizeMongoId(ir['_tpl'] ?? ir['tpl']);
      const count = parseFiniteNumber(ir['count']);
      if (tpl && count !== undefined && count > 0) {
        items.push({ id: tpl, count: Math.round(count) });
      }
    }
    items.sort((a, b) => a.id.localeCompare(b.id) || a.count - b.count);
    if (items.length > 0) {
      const first = items[0]!;
      const itemName = resolveItemName(first.id) ?? first.id;
      const baseText = `${first.count.toLocaleString('en-US')} × ${itemName}`;
      setCapped(meta, 'Cost', items.length > 1 ? `${baseText} +${items.length - 1}` : baseText);
    }
  }

  return meta;
}

export interface BuildCustomizationHoverMetaInput {
  props?: JsonRecord;
  mergedSuitMeta?: HoverMeta;
}

/**
 * Extracts compact <= 3 line customization hover metadata (`Details` + optional merged suit `Unlock`/`Cost`).
 * Explicitly omits verbose Unity `Prefab.path` strings.
 */
export function buildCustomizationHoverMeta(input: BuildCustomizationHoverMetaInput): HoverMeta {
  const { props, mergedSuitMeta } = input;
  const meta: HoverMeta = {};

  if (props) {
    const detailParts: string[] = [];
    const bodyPart = getNonEmptyString(props, 'BodyPart');
    if (bodyPart) {
      detailParts.push(bodyPart);
    }
    const sideRaw = getArray(props, 'Side');
    if (sideRaw && sideRaw.length > 0) {
      const sides = [
        ...new Set(
          sideRaw
            .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .map((s) => s.trim())
        ),
      ].sort((a, b) => a.localeCompare(b));
      if (sides.length > 0) {
        detailParts.push(sides.join(', '));
      }
    }
    if (detailParts.length > 0) {
      setCapped(meta, 'Details', detailParts.join(' · '));
    }
  }

  if (mergedSuitMeta) {
    if (mergedSuitMeta['Unlock'] !== undefined) {
      setCapped(meta, 'Unlock', mergedSuitMeta['Unlock']);
    }
    if (mergedSuitMeta['Cost'] !== undefined) {
      setCapped(meta, 'Cost', mergedSuitMeta['Cost']);
    }
  }

  return meta;
}

function countCanonicalTreeNodes(nodes: readonly unknown[], depth = 0): number {
  if (depth > MAX_TREE_DEPTH) {
    return 0;
  }
  let count = 0;
  for (const node of nodes) {
    if (!isRecord(node)) {
      continue;
    }
    count++;
    const children = getArray(node, 'children');
    if (children && children.length > 0) {
      count += countCanonicalTreeNodes(children, depth + 1);
    }
  }
  return count;
}

export interface BuildItemPresetHoverMetaInput {
  rawPreset: JsonRecord;
}

/**
 * Extracts compact 1-line preset summary (`Build: N parts · Default`) across live
 * flat `_items` and v2 snapshot nested `canonicalItems`.
 */
export function buildItemPresetHoverMeta(input: BuildItemPresetHoverMetaInput): HoverMeta {
  const { rawPreset } = input;
  const meta: HoverMeta = {};

  const flatItems = getArray(rawPreset, '_items');
  const canonicalItems = getArray(rawPreset, 'canonicalItems');
  const partCount = flatItems
    ? flatItems.filter((item) => isRecord(item)).length
    : canonicalItems
      ? countCanonicalTreeNodes(canonicalItems)
      : 0;

  const isDefault =
    normalizeMongoId(rawPreset['_encyclopedia'] ?? rawPreset['encyclopedia']) !== null;

  const parts: string[] = [];
  if (partCount > 0) {
    parts.push(`${partCount} ${partCount === 1 ? 'part' : 'parts'}`);
  }
  if (isDefault) {
    parts.push('Default');
  }
  if (parts.length > 0) {
    setCapped(meta, 'Build', parts.join(' · '));
  }

  return meta;
}
