import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sanitizeTagStructure, validateOutput } from './lib/tag-sanitizer.mjs';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');

const DEFAULTS = {
  input: 'work/benchmark/local-hy-mt3-500/results.jsonl',
  outDir: 'work/benchmark/local-hy-mt3-500-sanitized',
};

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
        equalsRepairs: result.equalsRepairs ?? 0,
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
  const equalsCount = sanitized.filter((row) => row.sanitizer.equalsRepairs > 0).length;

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
  lines.push(`- Atribut tanpa "=" diperbaiki: **${equalsCount}**`);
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
    equalsCount,
    residualFailures: residual.length,
    review: review.length,
    actionCounts,
    reportPath,
    resultsPath,
  }, null, 2));
}

main();