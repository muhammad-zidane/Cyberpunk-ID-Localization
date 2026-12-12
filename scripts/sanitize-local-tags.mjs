import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');

const DEFAULTS = {
  input: 'work/benchmark/local-hy-mt3-500/results.jsonl',
  outDir: 'work/benchmark/local-hy-mt3-500-sanitized',
};

const PLACEHOLDER_RX = /%[sd]|\{[^}]*\}/g;
const NEWLINE_RX = /\\n|\n/g;
const TRANSLATABLE_ATTRS = new Set(['t', 'b', 'a']);
const INVARIANT_ATTRS = new Set([
  'o', 'm', 'l', 'id', 'context', 'actionName', 'size', 'width', 'height',
]);
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'so',
  'you', 'your', 'yours', 'i', 'me', 'my', 'we', 'our', 'he', 'she', 'it',
  'they', 'them', 'their', 'this', 'that', 'these', 'those', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'from', 'by', 'as', 'not', 'no', 'do', 'does', 'did', 'have',
  'has', 'had', 'will', 'would', 'can', 'could', 'should', 'must',
]);

function printHelp() {
  console.log(`Perbaiki atribut/tag output lokal tanpa memanggil model.

Pemakaian:
  node scripts/sanitize-local-tags.mjs
  node scripts/sanitize-local-tags.mjs --input=<results.jsonl> --out-dir=<dir>

Hasil:
  <out-dir>/results.sanitized.jsonl
  <out-dir>/report.md

Data asli tidak diubah.`);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      printHelp();
      process.exit(0);
    }
    if (!raw.startsWith('--')) throw new Error(`Argumen tidak dikenal: ${raw}`);
    let key = raw.slice(2);
    let value = null;
    const eq = key.indexOf('=');
    if (eq !== -1) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else {
      value = argv[++i];
      if (value == null) throw new Error(`Opsi --${key} butuh nilai.`);
    }
    if (key === 'input') opts.input = value;
    else if (key === 'out-dir') opts.outDir = value;
    else throw new Error(`Opsi tidak dikenal: --${key}`);
  }
  return opts;
}

function readJsonl(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function balanceQuotes(tag) {
  if (!tag.includes('=')) return tag;
  const quoteCount = (tag.match(/(?<!\\)"/g) ?? []).length;
  if (quoteCount % 2 === 0) return tag;
  return tag.replace(/(\/?>)$/, '"$1');
}

function parseAttrs(tag) {
  const attrs = [];
  let index = tag.indexOf(' ');
  if (index === -1) return attrs;

  while (index < tag.length) {
    while (index < tag.length && /[\s/]/.test(tag[index])) index++;
    if (index >= tag.length || tag[index] === '>') break;

    const nameStart = index;
    while (index < tag.length && /[A-Za-z0-9_-]/.test(tag[index])) index++;
    const name = tag.slice(nameStart, index);

    while (index < tag.length && /\s/.test(tag[index])) index++;
    if (tag[index] !== '=') {
      index++;
      continue;
    }
    index++;
    while (index < tag.length && /\s/.test(tag[index])) index++;

    const quote = tag[index];
    if (quote !== '"' && quote !== "'") {
      index++;
      continue;
    }
    index++;
    const valueStart = index;
    while (index < tag.length) {
      if (tag[index] === '\\') {
        index += 2;
        continue;
      }
      if (tag[index] === quote) break;
      index++;
    }
    attrs.push({ name, value: tag.slice(valueStart, index) });
    index++;
  }
  return attrs;
}

function parseOutputValues(tag, names) {
  const values = new Map();
  const strict = new Map(parseAttrs(tag).map((attr) => [attr.name, attr.value]));
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    const next = names[index + 1];
    const boundary = next
      ? `(?=\\s+${escapeRegExp(next)}\\s*=)`
      : `(?=\\s*\\/?>\\s*$)`;
    const pattern = new RegExp(`\\b${escapeRegExp(name)}="([\\s\\S]*)"${boundary}`);
    const match = tag.match(pattern);
    const candidates = [strict.get(name), match?.[1]].filter((value) => value != null);
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.length - a.length);
      values.set(name, candidates[0]);
    }
  }
  return values;
}

function findTagEnd(text, start) {
  let index = start + 1;
  let quote = null;
  while (index < text.length) {
    const char = text[index];
    if (quote) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index;
    }
    index++;
  }
  return -1;
}

function quoteAwareSpans(text) {
  const spans = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('<', index);
    if (start === -1) break;
    const end = findTagEnd(text, start);
    if (end === -1) break;
    spans.push({ start, end });
    index = end + 1;
  }
  return spans;
}

function tagSpans(text) {
  if (/<Rich\b/.test(text)) return quoteAwareSpans(text);
  const spans = [];
  const pattern = /<[^>]*>/g;
  let match;
  while ((match = pattern.exec(text))) {
    spans.push({ start: match.index, end: match.index + match[0].length - 1 });
  }
  return spans;
}

function extractTags(text) {
  return tagSpans(text).map((span) => text.slice(span.start, span.end + 1));
}

function mapTags(text, replacer) {
  const spans = tagSpans(text);
  let output = '';
  let last = 0;
  let tagIndex = 0;
  for (const span of spans) {
    output += text.slice(last, span.start);
    output += replacer(text.slice(span.start, span.end + 1), tagIndex++);
    last = span.end + 1;
  }
  return output + text.slice(last);
}

function stripTags(text) {
  return mapTags(text, () => ' ');
}

function tagName(tag) {
  const match = tag.match(/^<\s*\/?\s*([A-Za-z_][\w-]*)/);
  return match ? match[1] : null;
}

function isSelfClosing(tag) {
  return /\/>\s*$/.test(tag);
}

function escapeAttr(value) {
  return String(value).replace(/\\"/g, '"').replace(/"/g, '\\"');
}

function rebuildTag(sourceTag, outputTag) {
  const sourceName = tagName(sourceTag);
  const outputName = tagName(outputTag);
  if (sourceName == null && outputName == null) {
    return { tag: outputTag, unresolved: false, unresolvedAttrs: [], movedOToT: false };
  }
  if (!sourceName || sourceName !== outputName) {
    return { tag: outputTag, unresolved: true, movedOToT: false };
  }

  const sourceAttrs = parseAttrs(sourceTag);
  if (sourceAttrs.length === 0) {
    return { tag: sourceTag, unresolved: false, unresolvedAttrs: [], movedOToT: false };
  }

  const outputAttrs = parseOutputValues(
    balanceQuotes(outputTag),
    sourceAttrs.map((attr) => attr.name)
  );
  const sourceMap = new Map(sourceAttrs.map((attr) => [attr.name, attr.value]));
  const unresolvedAttrs = [];
  let movedOToT = false;

  const parts = [];
  for (const attr of sourceAttrs) {
    let value = attr.value;
    if (TRANSLATABLE_ATTRS.has(attr.name)) {
      const outputValue = outputAttrs.get(attr.name);
      const sourceHasText = /[A-Za-z0-9]/.test(attr.value);
      const sourceIsShortPunctuation = attr.value.length <= 3 && !sourceHasText;

      if (attr.name === 'a' && sourceIsShortPunctuation) {
        value = attr.value;
      } else if (attr.name === 't') {
        const sourceT = sourceMap.get('t');
        const outputT = outputAttrs.get('t');
        const outputO = outputAttrs.get('o');
        const tUnchanged = outputT == null || outputT === sourceT || outputT.trim() === '';
        if (tUnchanged && outputO != null && outputO !== sourceMap.get('o')) {
          value = outputO;
          movedOToT = true;
        } else if (outputT != null && outputT.trim() !== '') {
          value = outputT.replace(/(?<!\\)"\s*$/, '');
        } else {
          unresolvedAttrs.push(attr.name);
        }
      } else if (outputValue != null && outputValue.trim() !== '') {
        value = outputValue.replace(/(?<!\\)"\s*$/, '');
      } else if (sourceHasText) {
        unresolvedAttrs.push(attr.name);
      }
    }
    parts.push(`${attr.name}="${escapeAttr(value)}"`);
  }

  const closing = isSelfClosing(sourceTag) ? '/>' : '>';
  return {
    tag: `<${sourceName} ${parts.join(' ')}${closing}`,
    unresolved: unresolvedAttrs.length > 0,
    unresolvedAttrs,
    movedOToT,
  };
}

function sanitizeTagStructure(sourceText, outputText) {
  const sourceTags = extractTags(sourceText);
  const outputTags = extractTags(outputText);
  if (sourceTags.length === 0) {
    return { output: outputText, action: 'no_tags', unresolved: 0, movedOToT: 0 };
  }
  if (sourceTags.length !== outputTags.length) {
    return { output: outputText, action: 'unresolved_tag_count', unresolved: 1, movedOToT: 0 };
  }

  let index = 0;
  let unresolved = 0;
  let movedOToT = 0;
  let changed = false;
  let output = mapTags(outputText, (outputTag) => {
    const sourceTag = sourceTags[index++];
    const rebuilt = rebuildTag(sourceTag, outputTag);
    if (rebuilt.unresolved) unresolved++;
    if (rebuilt.movedOToT) movedOToT++;
    if (rebuilt.tag !== outputTag) changed = true;
    return rebuilt.tag;
  });

  const quoteRepairs = (output.match(/\\"">/g) ?? []).length;
  if (quoteRepairs > 0) {
    output = output.replace(/\\"">/g, '\\">');
    changed = true;
  }

  return {
    output,
    action: unresolved > 0
      ? 'partial_unresolved'
      : quoteRepairs > 0
        ? 'repaired_nested_quotes'
        : changed
          ? 'restored_tags'
          : 'unchanged_tags',
    unresolved,
    movedOToT,
    quoteRepairs,
  };
}

function tagSkeleton(text) {
  return extractTags(text).map((tag) =>
    tag.replace(/=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g, '=""')
  );
}

function invariantAttributes(text) {
  const values = [];
  for (const tag of extractTags(text)) {
    for (const attr of parseAttrs(tag)) {
      if (TRANSLATABLE_ATTRS.has(attr.name)) continue;
      if (INVARIANT_ATTRS.has(attr.name) || !/\s/.test(attr.value) || /^[\d.+\-]+$/.test(attr.value)) {
        values.push(`${attr.name}=${attr.value}`);
      }
    }
  }
  return values;
}

function hasTranslatableText(text) {
  const outside = stripTags(text)
    .replace(/%[sd]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\\n/g, ' ');
  if (/[a-z]{2,}/.test(outside)) return true;

  for (const tag of extractTags(text)) {
    for (const attr of parseAttrs(tag)) {
      if (!TRANSLATABLE_ATTRS.has(attr.name)) continue;
      if (/\s/.test(attr.value) && /[a-z]{2,}/.test(attr.value)) return true;
    }
  }
  return false;
}

function looksLikeProperNoun(text) {
  if (text.length > 100) return false;
  if (/[.!?]\s*$/.test(text)) return false;
  const words = text.match(/[A-Za-z0-9][A-Za-z0-9'’_-]*/g) ?? [];
  if (words.length === 0 || words.length > 8) return false;
  return !words.some((word) => word.length > 1 && STOPWORDS.has(word.toLowerCase()));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTerm(text, term) {
  const value = String(term ?? '').trim();
  if (!value) return false;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(value)}(?:s|es)?(?![\\p{L}\\p{N}])`,
    'iu'
  );
  return pattern.test(text);
}

function validateOutput(item, output, terms) {
  const flags = [];
  const srcPlaceholders = item.sourceText.match(PLACEHOLDER_RX) ?? [];
  const outPlaceholders = output.match(PLACEHOLDER_RX) ?? [];
  const srcTagSkeleton = tagSkeleton(item.sourceText);
  const outTagSkeleton = tagSkeleton(output);
  const srcTagValues = invariantAttributes(item.sourceText);
  const outTagValues = invariantAttributes(output);
  const srcNewlines = (item.sourceText.match(NEWLINE_RX) ?? []).length;
  const outNewlines = (output.match(NEWLINE_RX) ?? []).length;

  const placeholdersOk = JSON.stringify(srcPlaceholders) === JSON.stringify(outPlaceholders);
  const tagsOk = JSON.stringify(srcTagSkeleton) === JSON.stringify(outTagSkeleton);
  const tagValuesOk = JSON.stringify(srcTagValues) === JSON.stringify(outTagValues);
  const newlinesOk = srcNewlines === outNewlines;

  if (!output.trim()) flags.push('empty');
  if (output.trim() === item.sourceText.trim() && hasTranslatableText(item.sourceText)) {
    if (looksLikeProperNoun(item.sourceText)) flags.push('verbatim_proper_noun');
    else flags.push('verbatim');
  }
  if (!placeholdersOk) flags.push('placeholder_changed');
  if (!tagsOk) flags.push('tag_structure_changed');
  if (!tagValuesOk) flags.push('tag_value_changed');
  if (!newlinesOk) flags.push('newline_mismatch');

  const lengthRatio = output.length / Math.max(1, item.sourceText.length);
  if (lengthRatio < 0.35 || lengthRatio > 3) flags.push('length_ratio');

  for (const term of terms) {
    const targetOk = containsTerm(output, term.target);
    const forbidden = (term.forbiddenTranslations ?? []).filter((value) => containsTerm(output, value));
    if (!targetOk) flags.push(`glossary_missing:${term.termId}`);
    if (forbidden.length > 0) flags.push(`glossary_forbidden:${term.termId}:${forbidden.join('|')}`);
  }

  const words = output.toLowerCase().match(/[a-z']+/g) ?? [];
  const englishStopwords = new Set([
    'the', 'and', 'you', 'to', 'of', 'is', 'are', 'with', 'this', 'that',
    'for', 'on', 'in', 'it', 'as', 'be', 'not', 'have', 'from', 'at', 'by', 'or',
  ]);
  const englishCount = words.filter((word) => englishStopwords.has(word)).length;
  const englishRatio = englishCount / Math.max(1, words.length);
  if (words.length >= 8 && englishRatio > 0.2) flags.push('possible_english');

  const hardFailure = flags.some((flag) =>
    flag === 'empty' ||
    flag === 'verbatim' ||
    flag === 'placeholder_changed' ||
    flag === 'tag_structure_changed' ||
    flag === 'tag_value_changed' ||
    flag.startsWith('glossary_forbidden')
  );
  const status = hardFailure ? 'fail' : flags.length > 0 ? 'review' : 'pass';

  return {
    status,
    flags,
    checks: {
      placeholders: placeholdersOk,
      tags: tagsOk,
      tagValues: tagValuesOk,
      newlines: newlinesOk,
      lengthRatio: Number(lengthRatio.toFixed(2)),
    },
  };
}

function statusLabel(status) {
  if (status === 'pass') return 'LOLOS';
  if (status === 'review') return 'PERLU DIBACA';
  if (status === 'fail') return 'GAGAL';
  return 'ERROR';
}

function markdownCell(value, max = 120) {
  const text = String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ↵ ');
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const inputPath = path.resolve(PROJECT_ROOT, opts.input);
  const outDir = path.resolve(PROJECT_ROOT, opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const rows = readJsonl(inputPath);
  const actionCounts = {};
  const sanitized = rows.map((row) => {
    const terms = (row.terms ?? []).map((term) => ({
      ...term,
      forbiddenTranslations: term.forbiddenTranslations ?? [],
    }));
    const result = sanitizeTagStructure(row.sourceText, row.modelOutput ?? '');
    actionCounts[result.action] = (actionCounts[result.action] ?? 0) + 1;
    const validation = validateOutput(row, result.output, terms);
    return {
      ...row,
      sanitizedOutput: result.output,
      sanitizer: {
        action: result.action,
        unresolved: result.unresolved,
        movedOToT: result.movedOToT,
        quoteRepairs: result.quoteRepairs ?? 0,
        changed: result.output !== (row.modelOutput ?? ''),
      },
      originalValidation: row.validation,
      validation,
    };
  });

  const resultsPath = path.join(outDir, 'results.sanitized.jsonl');
  fs.writeFileSync(resultsPath, sanitized.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');

  const before = { pass: 0, review: 0, fail: 0 };
  const after = { pass: 0, review: 0, fail: 0 };
  for (const row of sanitized) {
    const b = row.originalValidation?.status ?? 'fail';
    const a = row.validation.status;
    if (before[b] != null) before[b]++;
    if (after[a] != null) after[a]++;
  }

  const residual = sanitized.filter((row) => row.validation.status === 'fail');
  const review = sanitized.filter((row) => row.validation.status === 'review');
  const changedCount = sanitized.filter((row) => row.sanitizer.changed).length;
  const unresolvedCount = sanitized.filter((row) => row.sanitizer.unresolved > 0).length;
  const movedCount = sanitized.filter((row) => row.sanitizer.movedOToT > 0).length;

  const lines = [];
  lines.push('# Sanitasi tag output lokal Hy-MT3');
  lines.push('');
  lines.push(`Input: \`${opts.input}\``);
  lines.push(`Total record: **${sanitized.length}**`);
  lines.push('');
  lines.push('## Sebelum vs sesudah');
  lines.push('');
  lines.push('| Status | Sebelum | Sesudah |');
  lines.push('|---|---:|---:|');
  lines.push(`| LOLOS | ${before.pass} | ${after.pass} |`);
  lines.push(`| PERLU DIBACA | ${before.review} | ${after.review} |`);
  lines.push(`| GAGAL | ${before.fail} | ${after.fail} |`);
  lines.push('');
  lines.push('## Aksi sanitizer');
  lines.push('');
  lines.push(`- Output berubah: **${changedCount}**`);
  lines.push(`- Nilai atribut dipulihkan/diperbaiki: **${changedCount - unresolvedCount}**`);
  lines.push(`- Atribut "o" dipindah ke "t": **${movedCount}**`);
  lines.push(`- Masih unresolved: **${unresolvedCount}**`);
  lines.push('');
  lines.push('Rincian aksi:');
  lines.push('');
  for (const [action, count] of Object.entries(actionCounts).sort((a, b) => b[1] - a[1])) {
    lines.push(`- \`${action}\`: ${count}`);
  }
  lines.push('');
  lines.push(`## Sisa GAGAL (${residual.length})`);
  lines.push('');
  if (residual.length === 0) {
    lines.push('Tidak ada kegagalan struktur yang tersisa.');
  }
  residual.forEach((row, index) => {
    lines.push(`### ${index + 1}. ${row.reviewId} — ${(row.validation.flags ?? []).join(', ')}`);
    lines.push('');
    lines.push(`Kategori: \`${row.category}\` · field: \`${row.field}\``);
    lines.push('');
    lines.push('**Sumber:**');
    lines.push('```text');
    lines.push(row.sourceText);
    lines.push('```');
    lines.push('**Output asli model:**');
    lines.push('```text');
    lines.push(row.modelOutput || '(kosong)');
    lines.push('```');
    lines.push('**Output setelah sanitasi:**');
    lines.push('```text');
    lines.push(row.sanitizedOutput || '(kosong)');
    lines.push('```');
    lines.push('');
  });

  lines.push(`## Perlu dibaca (${review.length})`);
  lines.push('');
  if (review.length === 0) {
    lines.push('Tidak ada.');
  } else {
    lines.push('Kemungkinan proper noun/brand yang memang tidak diterjemahkan, atau peringatan ringan.');
    lines.push('');
    lines.push('| # | Review ID | Flag | Sumber |');
    lines.push('|---:|---|---|---|');
    review.forEach((row, index) => {
      lines.push(`| ${index + 1} | ${row.reviewId} | ${markdownCell((row.validation.flags ?? []).join(', '), 40)} | ${markdownCell(row.sourceText, 100)} |`);
    });
  }
  lines.push('');
  lines.push('## Catatan');
  lines.push('');
  lines.push('- Sanitizer hanya mengubah/merapikan struktur tag dan nilai atribut non-terjemahan. Teks terjemahan tidak diubah.');
  lines.push('- `o` yang dipindah ke `t` hanya dilakukan bila atribut `t` hilang dan `o` berubah; kasus ini ditandai `movedOToT`.');
  lines.push('- `verbatim_proper_noun` hanya peringatan, bukan kegagalan. Tetap perlu dilihat manusia.');
  lines.push('- Data asli tetap di file input; hasil sanitasi ada di `results.sanitized.jsonl`.');
  lines.push('');

  const reportPath = path.join(outDir, 'report.md');
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');

  console.log(JSON.stringify({
    total: sanitized.length,
    before,
    after,
    changedCount,
    unresolvedCount,
    movedCount,
    residualFailures: residual.length,
    review: review.length,
    actionCounts,
    reportPath,
    resultsPath,
  }, null, 2));
}

main();