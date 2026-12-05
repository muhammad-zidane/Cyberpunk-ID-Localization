import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertSchemaSupported,
  validateAgainstSchema,
} from '../scripts/lib/schema-validator.mjs';
import {
  captureContextBaseline,
  checkContextBaselineFreshness,
} from '../scripts/lib/context-baseline.mjs';
import {
  classifySceneVersionAndFamily,
  decodePlayerGenderMask,
  parseSceneResource,
  parseVoiceoverMapChunk,
  mergeVoiceoverMaps,
  parseVoiceoverLengthMap,
  mergeVoiceoverLengthMaps,
  parseCookedJournal,
} from '../scripts/lib/context-extractors.mjs';
import {
  resolveSceneCandidates,
  buildContextBundlesAndReports,
  compareContextReportsForReproducibility,
} from '../scripts/lib/context-resolver.mjs';
import {
  assertSafeContextCleanTarget,
  buildContextIndex,
} from '../scripts/build-context-index.mjs';
import { captureSourceBaseline } from '../scripts/hash-sources.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMAS_DIR = path.join(REPO_ROOT, 'schemas');

const tempDirs = [];
function makeTempDir(prefix = 'cp77-4a-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readSchema(name) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, name), 'utf8'));
}

const VALID_SHA = 'A'.repeat(64);

describe('1. Fail-Closed JSON Schema Draft 2020-12 Subset Validator', () => {
  it('supports all 5 Phase 4A schemas and validates positive/negative samples', () => {
    const schemaNames = [
      'context-bundle.schema.json',
      'glossary.schema.json',
      'tm-record.schema.json',
      'translation-patch.schema.json',
      'review-queue-item.schema.json',
    ];
    for (const name of schemaNames) {
      const schema = readSchema(name);
      assert.doesNotThrow(() => assertSchemaSupported(schema));
    }

    const glossarySchema = readSchema('glossary.schema.json');
    const validGlossary = {
      schemaVersion: '4a.1.0',
      glossaryVersion: '0.1.0',
      languagePair: 'en-us->id-id',
      stylePolicies: {
        uiRegister: 'formal_indonesian',
        dialogueRegister: 'adaptive_natural',
        creditsPolicy: {
          personNamesAndCrew: 'keep_english',
          rolesAndSectionTitles: 'translatable_if_player_facing',
        },
      },
      terms: [
        {
          termId: 'term_relic',
          domain: 'lore',
          source: 'Relic',
          target: 'Relic',
          policy: 'keep_english',
        },
      ],
      characterProfiles: [
        {
          actorId: 'victor',
          register: 'warm_casual',
          addressingStyleNotes: 'Uses aku/kamu or casual friendly tone with V.',
        },
      ],
    };
    assert.equal(validateAgainstSchema(glossarySchema, validGlossary).passed, true);
    assert.equal(
      validateAgainstSchema(glossarySchema, { ...validGlossary, languagePair: 'en->ja' }).passed,
      false
    );

    const tmSchema = readSchema('tm-record.schema.json');
    assert.equal(
      validateAgainstSchema(tmSchema, {
        schemaVersion: '4a.1.0',
        tmId: 'tm_1',
        entryKey: 'k1',
        exactSourceSha256: VALID_SHA,
        sourceText: 'Continue',
        targetText: 'Lanjutkan',
        category: 'ui_menu_settings',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'human_override',
        humanApproved: true,
        updatedAt: '2026-11-26T00:00:00.000Z',
      }).passed,
      true
    );

    const patchSchema = readSchema('translation-patch.schema.json');
    assert.equal(
      validateAgainstSchema(patchSchema, {
        schemaVersion: '4a.1.0',
        patchId: 'p1',
        archive: 'base',
        depotPath: 'base\\localization\\en-us\\onscreens\\onscreens.json',
        entryId: '100',
        field: 'femaleVariant',
        expectedOldSha256: VALID_SHA,
        newValue: 'Lanjutkan',
        status: 'human_approved',
        contextConfidence: 'secondary_key_only',
        updatedAt: '2026-11-26T00:00:00.000Z',
      }).passed,
      true
    );

    const reviewSchema = readSchema('review-queue-item.schema.json');
    assert.equal(
      validateAgainstSchema(reviewSchema, {
        schemaVersion: '4a.1.0',
        reviewId: 'r1',
        priority: 'P1_INSUFFICIENT_CONTEXT',
        reasonCode: 'MISSING_SCENE_AND_JOURNAL',
        entryKey: 'k1',
        contextBundleRef: 'bundles/base__unknown.jsonl#1',
        status: 'pending',
        createdAt: '2026-11-26T00:00:00.000Z',
      }).passed,
      true
    );
  });

  it('throws explicit error on unsupported keywords or non-local $ref instead of ignoring them', () => {
    assert.throws(
      () =>
        validateAgainstSchema(
          { type: 'object', dependentRequired: { a: ['b'] } },
          { a: 1 }
        ),
      /Unsupported JSON Schema keyword "dependentRequired"/
    );
    assert.throws(
      () =>
        validateAgainstSchema(
          { type: 'object', properties: { x: { type: 'string', format: 'email' } } },
          { x: 'a@b.com' }
        ),
      /Unsupported JSON Schema keyword "format"/
    );
    assert.throws(
      () =>
        validateAgainstSchema(
          { $ref: 'https://example.com/external.json' },
          {}
        ),
      /Unsupported or non-local \$ref/
    );
  });
});

describe('2. Context Baseline Fail-Closed & No Silent Overwrite', () => {
  it('refuses overwrite without explicit overwrite=true and distinguishes fresh/stale/missing/unverifiable', async () => {
    const root = makeTempDir();
    const gameRoot = path.join(root, 'game');
    const textArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
    const ctxArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
    fs.mkdirSync(path.dirname(textArch), { recursive: true });
    fs.writeFileSync(textArch, 'TEXT_V1', 'utf8');
    fs.writeFileSync(ctxArch, 'CTX_V1', 'utf8');

    const cfg = {
      gameRoot,
      sourceArchives: { base: textArch },
      modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
      workDirs: { reports: 'work/reports' },
    };
    const contextCfg = {
      contextArchives: { base_audio: ctxArch },
      workDirs: { contextBaselineReport: 'work/reports/context-source-hashes.json' },
    };

    await captureSourceBaseline(cfg, root);

    // Missing before capture
    const missing = await checkContextBaselineFreshness({ cfg, contextCfg, projectRoot: root });
    assert.equal(missing.passed, false);
    assert.equal(missing.status, 'missing');

    // Capture succeeds once
    await captureContextBaseline({ cfg, contextCfg, projectRoot: root, overwrite: false });

    // Second capture without overwrite fails
    await assert.rejects(
      () => captureContextBaseline({ cfg, contextCfg, projectRoot: root, overwrite: false }),
      /Refusing to overwrite without --overwrite/
    );

    // Fresh when unchanged
    const fresh = await checkContextBaselineFreshness({ cfg, contextCfg, projectRoot: root });
    assert.equal(fresh.passed, true);
    assert.equal(fresh.status, 'fresh');

    // Unverifiable when gameRoot missing
    const unv = await checkContextBaselineFreshness({
      cfg: { ...cfg, gameRoot: null },
      contextCfg,
      projectRoot: root,
    });
    assert.equal(unv.passed, false);
    assert.equal(unv.status, 'unverifiable');

    // Stale when context archive changes
    fs.writeFileSync(ctxArch, 'CTX_V2_MODIFIED', 'utf8');
    const stale = await checkContextBaselineFreshness({ cfg, contextCfg, projectRoot: root });
    assert.equal(stale.passed, false);
    assert.equal(stale.status, 'stale');
  });
});

describe('3. Scene Version Priority, Collision & Ambiguity Rules', () => {
  it('applies canonical > patch > gold ONLY within the same normalized scene family', () => {
    const cCanon = classifySceneVersionAndFamily('base\\quest\\q103\\scenes\\q103_03_rogue.scene');
    const cPatch13 = classifySceneVersionAndFamily('base\\quest\\q103\\scenes\\versions\\patch1_3\\q103_03_rogue.scene');
    const cPatch0 = classifySceneVersionAndFamily('base\\quest\\q103\\scenes\\versions\\patch0\\q103_03_rogue.scene');
    const cGold = classifySceneVersionAndFamily('base\\quest\\q103\\scenes\\versions\\gold\\q103_03_rogue.scene');
    const cUnknown = classifySceneVersionAndFamily('base\\quest\\q103\\scenes\\versions\\custom_wip\\q103_03_rogue.scene');

    assert.equal(cCanon.sceneFamily, cPatch13.sceneFamily);
    assert.equal(cPatch13.sceneFamily, cGold.sceneFamily);
    assert.ok(cCanon.versionRank > cPatch13.versionRank);
    assert.ok(cPatch13.versionRank > cPatch0.versionRank);
    assert.ok(cPatch0.versionRank > cGold.versionRank);
    assert.equal(cUnknown.familyNormalized, false);
    assert.equal(cUnknown.sceneFamily, null);

    const resSameFamily = resolveSceneCandidates([
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q103\\scenes\\versions\\gold\\q103_03_rogue.scene', ...cGold, speakerRawId: 0, speakerActorName: 'rogue', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q103\\scenes\\versions\\patch1_3\\q103_03_rogue.scene', ...cPatch13, speakerRawId: 0, speakerActorName: 'rogue', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q103\\scenes\\q103_03_rogue.scene', ...cCanon, speakerRawId: 0, speakerActorName: 'rogue', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
    ]);
    assert.equal(resSameFamily.resolutionStatus, 'resolved_version_priority');
    assert.equal(resSameFamily.winner.versionTier, 'canonical');
    assert.equal(resSameFamily.candidates.length, 3);

    // Unnormalized path forces ambiguous
    const resUnknown = resolveSceneCandidates([
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q103\\scenes\\versions\\custom_wip\\q103_03_rogue.scene', ...cUnknown, speakerRawId: 0, speakerActorName: 'rogue', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
    ]);
    assert.equal(resUnknown.resolutionStatus, 'ambiguous');
  });

  it('marks cross-scene semantic conflict as ambiguous and cross-scene agreement as resolved_shared_consistent', () => {
    const f1 = classifySceneVersionAndFamily('base\\quest\\q100\\a.scene');
    const f2 = classifySceneVersionAndFamily('base\\quest\\q200\\b.scene');

    const conflict = resolveSceneCandidates([
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q100\\a.scene', ...f1, speakerRawId: 0, speakerActorName: 'jackie', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q200\\b.scene', ...f2, speakerRawId: 0, speakerActorName: 'johnny', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
    ]);
    assert.equal(conflict.resolutionStatus, 'ambiguous');
    assert.equal(conflict.winner, null);
    assert.equal(conflict.conflicts.length, 1);

    const consistent = resolveSceneCandidates([
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q100\\a.scene', ...f1, speakerRawId: 0, speakerActorName: 'victor', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
      { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\q200\\b.scene', ...f2, speakerRawId: 0, speakerActorName: 'victor', isPlayerSpeaker: false, addresseeRawId: 1, addresseeActorName: 'player', isPlayerAddressee: true, rawPlayerGenderMask: 3, playerGenderTarget: 'both', isChoiceOption: false },
    ]);
    assert.equal(consistent.resolutionStatus, 'resolved_shared_consistent');
    assert.equal(consistent.multiSceneShared, true);
    assert.equal(consistent.winner.speakerActorName, 'victor');
  });
});

describe('4. Speaker, Gender Mask, Voiceover, Length Map, & Journal Extractors', () => {
  it('preserves raw actor IDs and empirically verified playerGenderMask mappings', () => {
    assert.deepEqual(decodePlayerGenderMask(1), { rawPlayerGenderMask: 1, playerGenderTarget: 'male_v' });
    assert.deepEqual(decodePlayerGenderMask(2), { rawPlayerGenderMask: 2, playerGenderTarget: 'female_v' });
    assert.deepEqual(decodePlayerGenderMask(3), { rawPlayerGenderMask: 3, playerGenderTarget: 'both' });
    assert.deepEqual(decodePlayerGenderMask(0), { rawPlayerGenderMask: 0, playerGenderTarget: 'none' });
    assert.deepEqual(decodePlayerGenderMask(99), { rawPlayerGenderMask: 99, playerGenderTarget: 'unknown' });

    const sceneDoc = {
      Data: {
        RootChunk: {
          $type: 'scnSceneResource',
          actors: [{ actorId: { id: 0 }, actorName: 'judy' }],
          playerActors: [{ actorId: { id: 4 } }],
          screenplayStore: {
            lines: [
              {
                itemId: { id: 1 },
                locstringId: { ruid: '1001' },
                speaker: { id: 0 },
                addressee: { id: 4 },
                usage: { playerGenderMask: { mask: 2 } },
              },
              {
                itemId: { id: 257 },
                locstringId: { ruid: '1002' },
                speaker: { id: 4 },
                addressee: { id: 0 },
                usage: { playerGenderMask: { mask: 1 } },
              },
            ],
            options: [
              {
                itemId: { id: 2 },
                locstringId: { ruid: '1003' },
                usage: { playerGenderMask: { mask: 3 } },
              },
            ],
          },
          sceneGraph: {
            Data: {
              graph: [
                {
                  Data: {
                    $type: 'scnSectionNode',
                    events: [
                      {
                        Data: {
                          $type: 'scnDialogLineEvent',
                          screenplayLineId: { id: 1 },
                          voParams: { isHolocallSpeaker: 1, voContext: 'Vo_Context_Quest', voExpression: 'Vo_Expression_Phone' },
                        },
                      },
                      {
                        Data: {
                          $type: 'scnDialogLineEvent',
                          screenplayLineId: { id: 257 },
                          voParams: { isHolocallSpeaker: 0, voContext: 'Vo_Context_Quest', voExpression: 'Vo_Expression_Spoken' },
                        },
                      },
                    ],
                  },
                },
                {
                  Data: {
                    $type: 'scnChoiceNode',
                    options: [{ screenplayOptionId: { id: 2 } }],
                  },
                },
              ],
            },
          },
        },
      },
    };

    const parsed = parseSceneResource(sceneDoc, {
      archiveKey: 'base_gamedata',
      depotPath: 'base\\quest\\q203\\scenes\\q203_02c_judy.scene',
    });
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].speakerRawId, 0);
    assert.equal(parsed[0].speakerActorName, 'judy');
    assert.equal(parsed[0].addresseeRawId, 4);
    assert.equal(parsed[0].isPlayerAddressee, true);
    assert.equal(parsed[0].rawPlayerGenderMask, 2);
    assert.equal(parsed[0].playerGenderTarget, 'female_v');
    assert.deepEqual(parsed[0].surroundingLocstringIds.next, ['1002']);
    assert.equal(parsed[0].voParams.isHolocallSpeaker, 1);

    assert.equal(parsed[1].isPlayerSpeaker, true);
    assert.equal(parsed[1].playerGenderTarget, 'male_v');
    assert.deepEqual(parsed[1].surroundingLocstringIds.prev, ['1001']);

    assert.equal(parsed[2].isChoiceOption, true);
    assert.equal(parsed[2].inChoiceNode, true);
  });

  it('aggregates voiceover channels without overwriting and flags hasGenderedVo conflicts', () => {
    const c1 = parseVoiceoverMapChunk(
      {
        Data: {
          RootChunk: {
            root: {
              Data: {
                $type: 'locVoiceoverMap',
                entries: [
                  {
                    stringId: '5001',
                    femaleResPath: { DepotPath: { $value: 'base\\vo\\v_q001_f_abc.wem' } },
                    maleResPath: { DepotPath: { $value: 'base\\vo\\v_q001_m_abc.wem' } },
                  },
                ],
              },
            },
          },
        },
      },
      { archiveKey: 'base_voice', depotPath: 'voiceovermap.json', channel: 'standard' }
    );
    const c2 = parseVoiceoverMapChunk(
      {
        Data: {
          RootChunk: {
            root: {
              Data: {
                $type: 'locVoiceoverMap',
                entries: [
                  {
                    stringId: '5001',
                    femaleResPath: { DepotPath: { $value: 'base\\vo_holocall\\v_q001_f_abc.wem' } },
                    maleResPath: { DepotPath: { $value: 'base\\vo_holocall\\v_q001_f_abc.wem' } },
                  },
                ],
              },
            },
          },
        },
      },
      { archiveKey: 'base_voice', depotPath: 'voiceovermap_holocall.json', channel: 'holocall' }
    );

    const merged = mergeVoiceoverMaps([...c1, ...c2]);
    const rec = merged.byStringId.get('5001');
    assert.deepEqual(rec.channels, ['holocall', 'standard']);
    assert.equal(rec.genderedVoConflict, true);
    assert.equal(rec.hasGenderedVo, null);
    assert.equal(rec.inferredSpeakerHint.status, 'inferred_unverified');
  });

  it('validates locVoiceoverLengthMap schema and distinguishes direct_verified_journal from direct_verified_scene', () => {
    const lenEntries = parseVoiceoverLengthMap(
      {
        Data: {
          RootChunk: {
            root: {
              Data: {
                $type: 'locVoiceoverLengthMap',
                entries: [
                  { $type: 'locVoLengthEntry', stringId: '1001', femaleLength: 2.5, maleLength: 2.7 },
                  { $type: 'locVoLengthEntry', stringId: '9999', femaleLength: -1, maleLength: 3.1 },
                ],
              },
            },
          },
        },
      },
      { archiveKey: 'base_voice', depotPath: 'base\\localization\\en-us\\stringidvariantlengthsreport.json' }
    );
    const mergedLen = mergeVoiceoverLengthMaps(lenEntries);
    assert.equal(mergedLen.byStringId.get('1001').femaleLength, 2.5);
    assert.equal(mergedLen.byStringId.get('9999').femaleLength, -1);

    assert.throws(
      () =>
        parseVoiceoverLengthMap(
          { Data: { RootChunk: { root: { Data: { $type: 'wrongType', entries: [] } } } } },
          { archiveKey: 'base_voice', depotPath: 'bad.json' }
        ),
      /Expected locVoiceoverLengthMap/
    );

    const journal = parseCookedJournal(
      {
        Data: {
          RootChunk: {
            $type: 'gameJournalResource',
            entry: {
              Data: {
                $type: 'gameJournalRootFolderEntry',
                entries: [
                  {
                    Data: {
                      $type: 'gameJournalPrimaryFolderEntry',
                      id: 'codex',
                      entries: [
                        {
                          Data: {
                            $type: 'gameJournalCodexEntry',
                            id: 'arasaka_entry',
                            title: { value: 'LocKey#777' },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      { archiveKey: 'base_gamedata', depotPath: 'base\\journal\\cooked_journal.journal' }
    );
    assert.equal(journal.byPrimaryKey.get('777')[0].journalCategory, 'codex');

    const bundleSchema = readSchema('context-bundle.schema.json');
    const res = buildContextBundlesAndReports({
      activeEntries: [
        { archive: 'base', depotPath: 'base\\onscreens.json', kind: 'onscreen', category: 'needs_review_unkeyed', entryIndex: 0, entryId: '777', secondaryKey: '' },
        { archive: 'base', depotPath: 'base\\sub.json', kind: 'subtitle', category: 'quest_main', entryIndex: 0, entryId: '9999', secondaryKey: null },
      ],
      sceneRecordsByLocId: new Map(),
      voiceoverByStringId: new Map(),
      lengthByStringId: mergedLen.byStringId,
      journalByPrimaryKey: journal.byPrimaryKey,
      sourceBaselineSha256: { textArchives: { base: VALID_SHA }, contextArchives: { base_audio: VALID_SHA } },
      contextBundleSchema: bundleSchema,
    });
    assert.equal(res.summary.schemaValidation.failedCount, 0);
    const jBundle = JSON.parse(res.shards.get('base__needs_review_unkeyed.jsonl')[0]);
    const sBundle = JSON.parse(res.shards.get('base__quest_main.jsonl')[0]);
    assert.equal(jBundle.contextConfidence, 'direct_verified_journal');
    assert.equal(jBundle.contextSourceKind, 'cooked_journal_resource');
    assert.equal(sBundle.contextConfidence, 'insufficient_context');
    assert.equal(sBundle.lengthContext.femaleLength, -1);
    assert.equal(res.summary.lengthAudit.femaleLengthStatsSec.min, 0);
  });
});

describe('5. Safe --force-clean Guard & Deterministic Reproducibility', () => {
  it('blocks unsafe --force-clean paths outside work/context subdirectories', () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, 'work', 'context', 'bundles'), { recursive: true });
    assert.throws(() => assertSafeContextCleanTarget(root, root), /protected directory/);
    assert.throws(() => assertSafeContextCleanTarget(path.join(root, 'work'), root), /protected directory/);
    assert.throws(() => assertSafeContextCleanTarget(path.join(root, 'work', 'context'), root), /protected directory/);
    assert.throws(() => assertSafeContextCleanTarget(path.join(root, 'work', 'inventory'), root), /out-of-scope/);
    assert.ok(assertSafeContextCleanTarget(path.join(root, 'work', 'context', 'bundles'), root).endsWith('bundles'));
  });

  it('produces identical sharded bundles, summary, and markdown across two runs excluding generatedAt', async () => {
    const root = makeTempDir();
    const gameRoot = path.join(root, 'game');
    const textArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
    const voArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_voice.archive');
    const audioArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
    const gamedataArch = path.join(gameRoot, 'archive', 'pc', 'content', 'basegame_4_gamedata.archive');

    for (const p of [textArch, voArch, audioArch, gamedataArch]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, path.basename(p), 'utf8');
    }
    fs.mkdirSync(path.join(root, 'config'), { recursive: true });
    fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'schemas', 'context-bundle.schema.json'),
      path.join(root, 'schemas', 'context-bundle.schema.json')
    );

    fs.writeFileSync(
      path.join(root, 'config', 'paths.json'),
      JSON.stringify({
        gameRoot,
        wolvenkitCli: 'mock-cli.mjs',
        sourceArchives: { base: textArch },
        modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
        workDirs: {
          reports: 'work/reports',
          inventoryJson: 'work/inventory/json',
          inventoryReports: 'work/reports/inventory',
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, 'config', 'context-sources.json'),
      JSON.stringify({
        contextArchives: {
          base_audio: audioArch,
          ep1_audio: audioArch,
          base_voice: voArch,
          ep1_voice: voArch,
          base_gamedata: gamedataArch,
          ep1_gamedata: gamedataArch,
        },
        workDirs: {
          contextRoot: 'work/context',
          contextTmpStage: 'work/context/_tmp_stage',
          contextIndexes: 'work/context/indexes',
          contextBundles: 'work/context/bundles',
          contextReports: 'work/reports/context',
          contextBaselineReport: 'work/reports/context-source-hashes.json',
        },
      }),
      'utf8'
    );

    const mockCli = `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'archive' && args[2] === '-l') {
  if (args[1].includes('gamedata')) console.log('base\\\\quest\\\\q001\\\\s1.scene');
  process.exit(0);
}
if (args[0] === 'unbundle') {
  const out = args[args.indexOf('-o') + 1];
  const arch = args[1];
  const regex = args[args.indexOf('-r') + 1];
  if (arch.includes('gamedata') && regex.includes('s1')) {
    const p = path.join(out, 'base', 'quest', 'q001', 's1.scene');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'SCENE', 'utf8');
  }
  process.exit(0);
}
if (args[0] === 'convert' && args[1] === 'serialize') {
  const dir = args[2];
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.scene')) {
        fs.writeFileSync(p + '.json', JSON.stringify({
          Data: { RootChunk: {
            $type: 'scnSceneResource',
            actors: [{ actorId: { id: 0 }, actorName: 'jackie' }],
            playerActors: [{ actorId: { id: 1 } }],
            screenplayStore: { lines: [{ itemId: { id: 1 }, locstringId: { ruid: '42' }, speaker: { id: 0 }, addressee: { id: 1 }, usage: { playerGenderMask: { mask: 3 } } }], options: [] },
            sceneGraph: { Data: { graph: [] } }
          }}
        }), 'utf8');
      }
    }
  }
  walk(dir);
  process.exit(0);
}
`;
    fs.writeFileSync(path.join(root, 'mock-cli.mjs'), mockCli, 'utf8');

    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'paths.json'), 'utf8'));
    const contextCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'context-sources.json'), 'utf8'));
    await captureSourceBaseline(cfg, root);
    await captureContextBaseline({ cfg, contextCfg, projectRoot: root });

    fs.mkdirSync(path.join(root, 'work', 'reports', 'inventory'), { recursive: true });
    fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'base', 'sub'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'work', 'reports', 'inventory-extraction.json'),
      JSON.stringify({
        status: 'completed',
        archives: { base: { pairedEntries: [{ archiveEntry: 'base\\sub\\a.json', jsonRelativePath: 'sub\\a.json.json' }] } },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, 'work', 'reports', 'inventory', 'file-inventory.json'),
      JSON.stringify({
        files: [{ archive: 'base', resolvedPath: 'base\\sub\\a.json', rootType: 'localizationPersistenceSubtitleEntries', category: 'quest_main', activeInRuntime: true, excludedFromActiveMetrics: false }],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, 'work', 'inventory', 'json', 'base', 'sub', 'a.json.json'),
      JSON.stringify({ Data: { RootChunk: { root: { Data: { entries: [{ stringId: '42', femaleVariant: 'Hey V.', maleVariant: '' }] } } } } }),
      'utf8'
    );

    const run1 = await buildContextIndex({ forceClean: true, projectRoot: root, minFreeDiskBytes: 0 });
    const snapReports = path.join(root, 'snapA_rep');
    const snapBundles = path.join(root, 'snapA_bun');
    fs.cpSync(run1.reportsDir, snapReports, { recursive: true });
    fs.cpSync(run1.bundlesDir, snapBundles, { recursive: true });

    await new Promise((r) => setTimeout(r, 15));
    const run2 = await buildContextIndex({ forceClean: true, projectRoot: root, minFreeDiskBytes: 0 });
    const cmp = compareContextReportsForReproducibility(snapReports, run2.reportsDir, snapBundles, run2.bundlesDir);
    assert.equal(cmp.passed, true, JSON.stringify(cmp.diffs));
  });
});
