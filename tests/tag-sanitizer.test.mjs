import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  extractTags,
  invariantAttributes,
  looksLikeProperNoun,
  repairNestedQuotes,
  sanitizeTagStructure,
  tagSkeleton,
  validateOutput,
} from '../scripts/lib/tag-sanitizer.mjs';

describe('tag sanitizer: structure repair', () => {
  it('restores invariant attributes while keeping translated t', () => {
    const source = '<kiroshi l="jpn" o="この人よ" t="It is she." b="" a=""/>';
    const raw = '<kiroshi l="jpn" o="Orang ini loh" t="Dia itu." b="" a=""/>';
    const result = sanitizeTagStructure(source, raw);

    assert.equal(result.action, 'restored_tags');
    assert.equal(result.movedOToT, 0);
    assert.equal(result.unresolved, 0);
    assert.equal(
      result.output,
      '<kiroshi l="jpn" o="この人よ" t="Dia itu." b="" a=""/>'
    );
  });

  it('moves translated o to t when t is missing and restores source attributes', () => {
    const source = '<kiroshi l="jpn" o="いい加減、死ね！" t="Die already!" b="" a=""/>';
    const raw = '<kiroshi l="jpn" o="Sudahlah, mati saja!"/>';
    const result = sanitizeTagStructure(source, raw);

    assert.equal(result.action, 'restored_tags');
    assert.equal(result.movedOToT, 1);
    assert.equal(result.unresolved, 0);
    assert.equal(
      result.output,
      '<kiroshi l="jpn" o="いい加減、死ね！" t="Sudahlah, mati saja!" b="" a=""/>'
    );
  });

  it('leaves plain text without tags unchanged', () => {
    const result = sanitizeTagStructure('Hello', 'Halo');
    assert.deepEqual(result, {
      output: 'Halo',
      action: 'no_tags',
      unresolved: 0,
      movedOToT: 0,
      quoteRepairs: 0,
      equalsRepairs: 0,
    });
  });

  it('repairs an attribute missing the equals sign', () => {
    const source = '<kiroshi l="creo" o="Sa ki santi?" t="What is that stink?" b="" a=""/>';
    const raw = '<kiroshi l="creo" o="Sa ki santi?" t"Apa bau busuk itu?" b="" a=""/>';
    const result = sanitizeTagStructure(source, raw);

    assert.equal(result.equalsRepairs, 1);
    assert.equal(result.unresolved, 0);
    assert.equal(
      result.output,
      '<kiroshi l="creo" o="Sa ki santi?" t="Apa bau busuk itu?" b="" a=""/>'
    );
  });

  it('does not insert an equals sign inside an unescaped quoted value', () => {
    const source = '<mothertongue l="creo" m="ranyon" b="I know. I scanned him. Only a normal, filthy " a="."/>';
    const raw = '<mothertongue l="creo" m="ranyon" b="Aku tahu. Aku memindainya. Cuma " biasa, kotor " a="."/>';
    const result = sanitizeTagStructure(source, raw);

    assert.equal(result.equalsRepairs, 0);
    assert.ok(!result.output.includes('kotor ="'));
  });

  it('reports unchanged_tags when the model preserves the source tag', () => {
    const tag = '<kiroshi l="jpn" o="この人よ" t="Dia itu." b="" a=""/>';
    const result = sanitizeTagStructure(tag, tag);
    assert.equal(result.action, 'unchanged_tags');
    assert.equal(result.output, tag);
  });

  it('marks unresolved_tag_count without rewriting output', () => {
    const source = '<kiroshi t="Hello"/>';
    const raw = '<kiroshi t="Halo"/><kiroshi t="Dua"/>';
    const result = sanitizeTagStructure(source, raw);
    assert.equal(result.action, 'unresolved_tag_count');
    assert.equal(result.unresolved, 1);
    assert.equal(result.output, raw);
  });

  it('repairs nested quote artifacts', () => {
    const repaired = repairNestedQuotes('x\\"">y');
    assert.equal(repaired.count, 1);
    assert.equal(repaired.output, 'x\\">y');
  });
});

describe('tag sanitizer: validation flags', () => {
  it('flags verbatim proper nouns as review, not failure', () => {
    const result = validateOutput({ sourceText: 'Yaw' }, 'Yaw', []);
    assert.equal(result.status, 'review');
    assert.ok(result.flags.includes('verbatim_proper_noun'));
  });

  it('fails when a placeholder is lost', () => {
    const result = validateOutput({ sourceText: 'Hello %s' }, 'Halo', []);
    assert.equal(result.status, 'fail');
    assert.ok(result.flags.includes('placeholder_changed'));
  });

  it('fails when tag structure is lost', () => {
    const result = validateOutput({ sourceText: '<kiroshi t="Hello"/>' }, 'Halo', []);
    assert.equal(result.status, 'fail');
    assert.ok(result.flags.includes('tag_structure_changed'));
  });

  it('flags newline mismatch as review', () => {
    const result = validateOutput(
      { sourceText: 'Line one\\n\\nLine two' },
      'Baris satu dan dua',
      []
    );
    assert.equal(result.status, 'review');
    assert.ok(result.flags.includes('newline_mismatch'));
  });

  it('flags unchanged translatable attributes as review', () => {
    const source = '<kiroshi l="eng" t="Hello" b="That was you... " a=""/>';
    const output = '<kiroshi l="eng" t="Halo" b="That was you... " a=""/>';
    const result = validateOutput({ sourceText: source }, output, []);

    assert.equal(result.status, 'review');
    assert.ok(result.flags.includes('attr_untranslated:b'));
  });

  it('does not flag a proper noun attribute', () => {
    const source = '<mothertongue l="fra" m="monsieur" b="We were discussing local politics. " a=" Kurt Hansen."/>';
    const output = '<mothertongue l="fra" m="monsieur" b="Kami lagi bahas politik lokal. " a=" Kurt Hansen."/>';
    const result = validateOutput({ sourceText: source }, output, []);

    assert.ok(!result.flags.some((flag) => flag.startsWith('attr_untranslated:')));
  });

  it('flags a missing glossary target', () => {
    const result = validateOutput(
      { sourceText: 'Net' },
      'Jaringan',
      [{ termId: 'lore_net', source: 'Net', target: 'Net', policy: 'keep_english' }]
    );
    assert.equal(result.status, 'review');
    assert.ok(result.flags.includes('glossary_missing:lore_net'));
  });

  it('fails when a forbidden glossary translation is used', () => {
    const result = validateOutput(
      { sourceText: 'Net' },
      'Jaringan',
      [{
        termId: 'lore_net',
        source: 'Net',
        target: 'Net',
        policy: 'keep_english',
        forbiddenTranslations: ['Jaringan'],
      }]
    );
    assert.equal(result.status, 'fail');
    assert.ok(result.flags.includes('glossary_forbidden:lore_net:Jaringan'));
  });
});

describe('tag sanitizer: parsing helpers', () => {
  it('extracts tags and normalizes attribute values for comparison', () => {
    const text = '<kiroshi l="jpn" o="この人よ" t="Dia itu." b="" a=""/>';
    assert.deepEqual(extractTags(text), [text]);
    assert.deepEqual(tagSkeleton(text), ['<kiroshi l="" o="" t="" b="" a=""/>']);
    assert.deepEqual(invariantAttributes(text), ['l=jpn', 'o=この人よ']);
  });

  it('recognizes short proper-noun-like strings and rejects sentences', () => {
    assert.equal(looksLikeProperNoun('Yaw'), true);
    assert.equal(looksLikeProperNoun('187lbs'), true);
    assert.equal(looksLikeProperNoun('This is a sentence.'), false);
  });
});