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
const AMMO_NODE_ID = '5485a8684bdc2da71d8b4567';
const WEAPON_NODE_ID = '5422acb9af1c889c16000029';
const MEDS_NODE_ID = '543be5664bdc2dd4348b4569';
const FOOD_DRINK_NODE_ID = '543be6674bdc2df1348b4569';
const KEY_NODE_ID = '543be5e94bdc2df1348b4568';
const MAGAZINE_NODE_ID = '5448bc234bdc2d3c308b4569';
const MOD_NODE_ID = '5448fe124bdc2da5018b4567';

const DAMAGE_EFFECT_LABELS: Readonly<Record<string, string>> = {
  HeavyBleeding: 'Heavy Bleed',
  LightBleeding: 'Light Bleed',
  DestroyedPart: 'Destroyed Part',
  RadExposure: 'Radiation',
  FreshWound: 'Fresh Wound',
};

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

function extractGridCapacity(props: JsonRecord): string | null {
  const grids = getArray(props, 'Grids');
  if (!grids || grids.length === 0) {
    return null;
  }
  let totalCells = 0;
  let validGrids = 0;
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
  }
  if (totalCells <= 0) {
    return null;
  }
  return `${totalCells} slots (${validGrids} ${validGrids === 1 ? 'grid' : 'grids'})`;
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
}

/**
 * Extracts at most 6 compact scalar stat keys for a non-Node EFT item.
 * Identical across live SPT_Data (`_props`) and v2 snapshots (`props`).
 */
export function buildItemHoverMeta(input: BuildItemHoverMetaInput): HoverMeta {
  const { id, props, parentById, propsById, nameById } = input;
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

  // Armor / Plate / Helmet / Carrier stats (runs alongside rig Capacity below)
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
    setCapped(meta, 'Armor', parts.join(' · '));
  } else {
    const plateSummary = resolvePlateSlotArmorSummary(props, propsById);
    if (plateSummary) {
      setCapped(meta, 'Armor', plateSummary);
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

  const gridCapacity = extractGridCapacity(props);
  if (gridCapacity) {
    setCapped(meta, 'Capacity', gridCapacity);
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
      let otherRewards = 0;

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
        } else if (
          rType === 'Item' ||
          rType === 'AssortmentUnlock' ||
          rType === 'ProductionScheme' ||
          rType === 'TraderUnlock' ||
          rType === 'Skill'
        ) {
          otherRewards++;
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
      if (otherRewards > 0) {
        rewParts.push(`${otherRewards} ${otherRewards === 1 ? 'reward' : 'rewards'}`);
      }
      if (rewParts.length > 0) {
        setCapped(meta, 'Rewards', rewParts.join(' · '));
      }
    }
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

  return meta;
}
