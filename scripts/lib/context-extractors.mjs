/**
 * Pure resource extractors for Milestone 4 Phase 4A:
 *   - Scene Resources (scnSceneResource)
 *   - Voiceover Maps (locVoiceoverMap)
 *   - Voiceover Length Maps (locVoiceoverLengthMap)
 *   - Cooked Journal (gameJournalResource)
 *
 * All functions are pure and deterministic; unverified heuristics are explicitly
 * marked inferred_unverified and never promoted to verified speaker identity.
 */

export function normalizeDepotPath(p) {
  return String(p ?? '').replace(/\//g, '\\').toLowerCase().trim();
}

/**
 * Normalizes a .scene depotPath strictly within verified scene version conventions:
 *   - canonical:       <parentDir>\<name>.scene          (no \versions\ segment)
 *   - versioned_patch: <parentDir>\versions\patch<M>[_<m>]\<name>.scene
 *   - versioned_gold:  <parentDir>\versions\gold\<name>.scene
 * Any other \versions\<unknown>\ path yields familyNormalized: false, sceneFamily: null
 * so it can never be grouped by loose name similarity.
 */
export function classifySceneVersionAndFamily(depotPath) {
  const norm = normalizeDepotPath(depotPath);
  if (!norm.endsWith('.scene')) {
    return {
      sceneFamily: null,
      familyNormalized: false,
      versionTier: 'versioned_unknown',
      versionRank: 0,
    };
  }

  if (!norm.includes('\\versions\\')) {
    return {
      sceneFamily: norm,
      familyNormalized: true,
      versionTier: 'canonical',
      versionRank: 3000000,
    };
  }

  const patchMatch = norm.match(/^(.+)\\versions\\patch(\d+)(?:_(\d+))?\\([^\\]+\.scene)$/);
  if (patchMatch) {
    const [, parentDir, majorStr, minorStr, fileName] = patchMatch;
    const major = Number.parseInt(majorStr, 10);
    const minor = minorStr ? Number.parseInt(minorStr, 10) : 0;
    return {
      sceneFamily: `${parentDir}\\${fileName}`,
      familyNormalized: true,
      versionTier: 'versioned_patch',
      versionRank: 2000000 + major * 1000 + minor,
    };
  }

  const goldMatch = norm.match(/^(.+)\\versions\\gold\\([^\\]+\.scene)$/);
  if (goldMatch) {
    const [, parentDir, fileName] = goldMatch;
    return {
      sceneFamily: `${parentDir}\\${fileName}`,
      familyNormalized: true,
      versionTier: 'versioned_gold',
      versionRank: 1000000,
    };
  }

  return {
    sceneFamily: null,
    familyNormalized: false,
    versionTier: 'versioned_unknown',
    versionRank: 0,
  };
}

/**
 * Empirically verified scnGenderMask.mask bit mapping (Cyberpunk 2077 v2.5):
 *   1 -> male_v   (observed in q203_02b_kerry.scene: maleVariant only)
 *   2 -> female_v (observed in q203_02c_judy.scene: femaleVariant only)
 *   3 -> both     (observed in q203_02d_panam.scene & shared lines)
 *   0 -> none
 */
export function decodePlayerGenderMask(rawMask) {
  if (rawMask === null || rawMask === undefined) {
    return { rawPlayerGenderMask: null, playerGenderTarget: 'unknown' };
  }
  const n = Number(rawMask);
  if (!Number.isInteger(n)) {
    return { rawPlayerGenderMask: null, playerGenderTarget: 'unknown' };
  }
  switch (n) {
    case 1:
      return { rawPlayerGenderMask: 1, playerGenderTarget: 'male_v' };
    case 2:
      return { rawPlayerGenderMask: 2, playerGenderTarget: 'female_v' };
    case 3:
      return { rawPlayerGenderMask: 3, playerGenderTarget: 'both' };
    case 0:
      return { rawPlayerGenderMask: 0, playerGenderTarget: 'none' };
    default:
      return { rawPlayerGenderMask: n, playerGenderTarget: 'unknown' };
  }
}

/**
 * Parses a serialized scnSceneResource JSON into deterministic per-locstringId records.
 */
export function parseSceneResource(doc, { archiveKey, depotPath }) {
  const rc = doc?.Data?.RootChunk;
  if (!rc || rc.$type !== 'scnSceneResource') {
    throw new Error(`Expected scnSceneResource in ${depotPath}, got "${rc?.$type ?? 'MISSING'}"`);
  }

  const normPath = normalizeDepotPath(depotPath);
  const versionInfo = classifySceneVersionAndFamily(normPath);

  const actorNameById = new Map();
  for (const a of rc.actors ?? []) {
    const id = a?.actorId?.id;
    if (Number.isInteger(id)) {
      actorNameById.set(id, typeof a.actorName === 'string' && a.actorName ? a.actorName : `actor_${id}`);
    }
  }
  const playerActorRawIds = [];
  const playerIdSet = new Set();
  for (const pa of rc.playerActors ?? []) {
    const id = pa?.actorId?.id;
    if (Number.isInteger(id)) {
      playerIdSet.add(id);
      playerActorRawIds.push(id);
      if (!actorNameById.has(id)) {
        actorNameById.set(id, typeof pa.actorName === 'string' && pa.actorName ? pa.actorName : 'player');
      }
    }
  }
  playerActorRawIds.sort((a, b) => a - b);

  const resolveActor = (actorIdObj) => {
    const rawId = actorIdObj?.id;
    if (!Number.isInteger(rawId)) {
      return { rawId: null, actorName: null, isPlayer: false };
    }
    return {
      rawId,
      actorName: actorNameById.get(rawId) ?? null,
      isPlayer: playerIdSet.has(rawId),
    };
  };

  // Map screenplayLineId.id -> voParams and section turn order from sceneGraph
  const voParamsByLineItemId = new Map();
  const sectionNeighborsByLineItemId = new Map();
  const choiceOptionItemIds = new Set();

  for (const nodeWrap of rc.sceneGraph?.Data?.graph ?? []) {
    const node = nodeWrap?.Data;
    if (!node) continue;
    if (node.$type === 'scnChoiceNode') {
      for (const opt of node.options ?? []) {
        const optId = opt?.screenplayOptionId?.id;
        if (Number.isInteger(optId)) choiceOptionItemIds.add(optId);
      }
      continue;
    }
    if (node.$type === 'scnSectionNode') {
      const orderedLineItemIds = [];
      for (const evWrap of node.events ?? []) {
        const ev = evWrap?.Data;
        if (!ev || ev.$type !== 'scnDialogLineEvent') continue;
        const lineItemId = ev.screenplayLineId?.id;
        if (!Number.isInteger(lineItemId)) continue;
        orderedLineItemIds.push(lineItemId);
        if (ev.voParams) {
          voParamsByLineItemId.set(lineItemId, {
            isHolocallSpeaker: ev.voParams.isHolocallSpeaker ?? null,
            voContext: ev.voParams.voContext ?? null,
            voExpression: ev.voParams.voExpression ?? null,
          });
        }
      }
      for (let i = 0; i < orderedLineItemIds.length; i++) {
        const itemId = orderedLineItemIds[i];
        if (!sectionNeighborsByLineItemId.has(itemId)) {
          sectionNeighborsByLineItemId.set(itemId, {
            prevItemIds: orderedLineItemIds.slice(Math.max(0, i - 2), i),
            nextItemIds: orderedLineItemIds.slice(i + 1, i + 3),
          });
        }
      }
    }
  }

  const locByItemId = new Map();
  for (const l of rc.screenplayStore?.lines ?? []) {
    const itemId = l?.itemId?.id;
    const ruid = l?.locstringId?.ruid;
    if (Number.isInteger(itemId) && ruid !== undefined && ruid !== null) {
      locByItemId.set(itemId, String(ruid));
    }
  }

  const records = [];

  for (const l of rc.screenplayStore?.lines ?? []) {
    const ruid = l?.locstringId?.ruid;
    if (ruid === undefined || ruid === null || String(ruid) === '0') continue;
    const locstringId = String(ruid);
    const itemId = l?.itemId?.id;
    const speaker = resolveActor(l.speaker);
    const addressee = resolveActor(l.addressee);
    const gender = decodePlayerGenderMask(l?.usage?.playerGenderMask?.mask);
    const neighbors = Number.isInteger(itemId) ? sectionNeighborsByLineItemId.get(itemId) : null;

    records.push({
      locstringId,
      archiveKey,
      scenePath: normPath,
      ...versionInfo,
      isChoiceOption: false,
      speakerRawId: speaker.rawId,
      speakerActorName: speaker.actorName,
      isPlayerSpeaker: speaker.isPlayer,
      addresseeRawId: addressee.rawId,
      addresseeActorName: addressee.actorName,
      isPlayerAddressee: addressee.isPlayer,
      playerActorRawIds,
      rawPlayerGenderMask: gender.rawPlayerGenderMask,
      playerGenderTarget: gender.playerGenderTarget,
      voParams: Number.isInteger(itemId) ? (voParamsByLineItemId.get(itemId) ?? null) : null,
      surroundingLocstringIds: {
        prev: (neighbors?.prevItemIds ?? []).map((id) => locByItemId.get(id)).filter(Boolean),
        next: (neighbors?.nextItemIds ?? []).map((id) => locByItemId.get(id)).filter(Boolean),
      },
    });
  }

  for (const o of rc.screenplayStore?.options ?? []) {
    const ruid = o?.locstringId?.ruid;
    if (ruid === undefined || ruid === null || String(ruid) === '0') continue;
    const locstringId = String(ruid);
    const itemId = o?.itemId?.id;
    const gender = decodePlayerGenderMask(o?.usage?.playerGenderMask?.mask);
    const primaryPlayerId = playerActorRawIds.length > 0 ? playerActorRawIds[0] : null;

    records.push({
      locstringId,
      archiveKey,
      scenePath: normPath,
      ...versionInfo,
      isChoiceOption: true,
      speakerRawId: primaryPlayerId,
      speakerActorName: primaryPlayerId !== null ? (actorNameById.get(primaryPlayerId) ?? 'player') : 'player',
      isPlayerSpeaker: true,
      addresseeRawId: null,
      addresseeActorName: null,
      isPlayerAddressee: false,
      playerActorRawIds,
      rawPlayerGenderMask: gender.rawPlayerGenderMask,
      playerGenderTarget: gender.playerGenderTarget,
      voParams: null,
      surroundingLocstringIds: { prev: [], next: [] },
      inChoiceNode: Number.isInteger(itemId) ? choiceOptionItemIds.has(itemId) : false,
    });
  }

  return records;
}

/**
 * Extracts unverified speaker hint from a .wem VO path.
 * Marked strictly inferred_unverified and never promoted to verified speaker.
 */
export function inferSpeakerHintFromWemPath(wemPath) {
  const base = String(wemPath ?? '').split(/[\\/]/).pop() ?? '';
  const m = base.match(/^([a-z0-9_]+?)_[fm]_[0-9a-f]+\.wem$/i);
  if (!m) return null;
  let stem = m[1];
  stem = stem.replace(/_(q\d+.*|sq\d+.*|mq\d+.*|sts_.*|ep1_.*)$/i, '');
  return stem || null;
}

export function parseVoiceoverMapChunk(doc, { archiveKey, depotPath, channel }) {
  const rootData = doc?.Data?.RootChunk?.root?.Data;
  if (!rootData || rootData.$type !== 'locVoiceoverMap') {
    throw new Error(`Expected locVoiceoverMap in ${depotPath}, got "${rootData?.$type ?? 'MISSING'}"`);
  }

  const entries = [];
  for (const e of rootData.entries ?? []) {
    const stringId = e?.stringId !== undefined && e?.stringId !== null ? String(e.stringId) : '';
    if (!stringId) continue;
    const femaleResPath = normalizeDepotPath(e?.femaleResPath?.DepotPath?.$value ?? '');
    const maleResPath = normalizeDepotPath(e?.maleResPath?.DepotPath?.$value ?? '');
    entries.push({
      stringId,
      archiveKey,
      channel,
      femaleResPath,
      maleResPath,
      hasGenderedVo: Boolean(femaleResPath && maleResPath && femaleResPath !== maleResPath),
    });
  }
  return entries;
}

/**
 * Aggregates voiceover map chunks without overwriting channels.
 * If hasGenderedVo disagrees across chunks, records explicit conflict and sets hasGenderedVo = null.
 */
export function mergeVoiceoverMaps(chunkEntries) {
  const byStringId = new Map();
  for (const rec of chunkEntries) {
    if (!byStringId.has(rec.stringId)) {
      byStringId.set(rec.stringId, []);
    }
    byStringId.get(rec.stringId).push(rec);
  }

  const merged = new Map();
  let multiChunkCount = 0;
  let genderedVoConflictCount = 0;

  for (const stringId of [...byStringId.keys()].sort()) {
    const list = byStringId.get(stringId).slice().sort(
      (a, b) =>
        a.archiveKey.localeCompare(b.archiveKey) ||
        a.channel.localeCompare(b.channel) ||
        a.femaleResPath.localeCompare(b.femaleResPath)
    );
    const channels = [...new Set(list.map((r) => r.channel))].sort();
    if (channels.length > 1 || list.length > 1) multiChunkCount++;

    const genderedValues = new Set(list.map((r) => r.hasGenderedVo));
    const genderedVoConflict = genderedValues.size > 1;
    if (genderedVoConflict) genderedVoConflictCount++;
    const hasGenderedVo = genderedVoConflict ? null : list[0].hasGenderedVo;

    const hints = [
      ...new Set(
        list
          .map((r) => inferSpeakerHintFromWemPath(r.femaleResPath || r.maleResPath))
          .filter(Boolean)
      ),
    ].sort();

    merged.set(stringId, {
      stringId,
      channels,
      hasGenderedVo,
      genderedVoConflict,
      inferredSpeakerHint:
        hints.length === 1
          ? {
              value: hints[0],
              status: 'inferred_unverified',
              source: 'wem_filename_pattern',
            }
          : null,
      chunkRecords: list.map((r) => ({
        archiveKey: r.archiveKey,
        channel: r.channel,
        femaleResPath: r.femaleResPath,
        maleResPath: r.maleResPath,
        hasGenderedVo: r.hasGenderedVo,
      })),
    });
  }

  return {
    byStringId: merged,
    stats: {
      uniqueStringIds: merged.size,
      multiChunkOverlapCount: multiChunkCount,
      genderedVoConflictCount,
    },
  };
}

export function parseVoiceoverLengthMap(doc, { archiveKey, depotPath }) {
  const rootData = doc?.Data?.RootChunk?.root?.Data;
  if (!rootData || rootData.$type !== 'locVoiceoverLengthMap') {
    throw new Error(
      `Expected locVoiceoverLengthMap in ${depotPath}, got "${rootData?.$type ?? 'MISSING'}"`
    );
  }
  const normPath = normalizeDepotPath(depotPath);
  const entries = [];
  for (const e of rootData.entries ?? []) {
    if (e?.$type !== 'locVoLengthEntry') {
      throw new Error(`Unexpected entry $type "${e?.$type}" in ${depotPath}`);
    }
    const stringId = e.stringId !== undefined && e.stringId !== null ? String(e.stringId) : '';
    if (!stringId) continue;
    entries.push({
      stringId,
      archiveKey,
      sourcePath: normPath,
      femaleLength: typeof e.femaleLength === 'number' ? e.femaleLength : null,
      maleLength: typeof e.maleLength === 'number' ? e.maleLength : null,
    });
  }
  return entries;
}

export function mergeVoiceoverLengthMaps(entries) {
  const byStringId = new Map();
  let conflictCount = 0;

  for (const e of entries) {
    const existing = byStringId.get(e.stringId);
    if (!existing) {
      byStringId.set(e.stringId, {
        stringId: e.stringId,
        femaleLength: e.femaleLength,
        maleLength: e.maleLength,
        sourcePath: e.sourcePath,
        lengthConflict: false,
      });
    } else if (
      existing.femaleLength !== e.femaleLength ||
      existing.maleLength !== e.maleLength
    ) {
      if (!existing.lengthConflict) conflictCount++;
      existing.lengthConflict = true;
      existing.femaleLength = null;
      existing.maleLength = null;
    }
  }

  return {
    byStringId,
    stats: {
      uniqueStringIds: byStringId.size,
      conflictCount,
    },
  };
}

/**
 * Extracts deterministic LocKey#<primaryKey> references from gameJournalResource.
 */
export function parseCookedJournal(doc, { archiveKey, depotPath }) {
  const rc = doc?.Data?.RootChunk;
  if (!rc || rc.$type !== 'gameJournalResource') {
    throw new Error(`Expected gameJournalResource in ${depotPath}, got "${rc?.$type ?? 'MISSING'}"`);
  }
  const normPath = normalizeDepotPath(depotPath);
  const byPrimaryKey = new Map();
  let totalReferences = 0;

  function addRef(pk, rec) {
    totalReferences++;
    if (!byPrimaryKey.has(pk)) byPrimaryKey.set(pk, []);
    byPrimaryKey.get(pk).push(rec);
  }

  function visit(node, category, entryType, entryId) {
    if (node === null || node === undefined) return;
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, category, entryType, entryId);
      return;
    }

    const nextType = typeof node.$type === 'string' && node.$type.startsWith('gameJournal') ? node.$type : entryType;
    const nextId = typeof node.id === 'string' && node.id ? node.id : entryId;
    const nextCat =
      node.$type === 'gameJournalPrimaryFolderEntry' && typeof node.id === 'string'
        ? node.id
        : category;

    for (const [key, val] of Object.entries(node)) {
      if (key === 'value' && typeof val === 'string') {
        const m = val.match(/^LocKey#(\d+)$/);
        if (m) {
          addRef(m[1], {
            archiveKey,
            journalPath: normPath,
            journalCategory: nextCat || 'unknown',
            entryType: nextType || 'unknown',
            entryId: nextId || '',
            fieldName: key,
          });
        }
      } else if (val && typeof val === 'object') {
        if (typeof val.value === 'string') {
          const m = val.value.match(/^LocKey#(\d+)$/);
          if (m) {
            addRef(m[1], {
              archiveKey,
              journalPath: normPath,
              journalCategory: nextCat || 'unknown',
              entryType: nextType || 'unknown',
              entryId: nextId || '',
              fieldName: key,
            });
            continue;
          }
        }
        visit(val, nextCat, nextType, nextId);
      }
    }
  }

  visit(rc.entry?.Data ?? rc, 'unknown', 'gameJournalResource', '');

  return {
    byPrimaryKey,
    totalReferences,
    uniquePrimaryKeys: byPrimaryKey.size,
  };
}
