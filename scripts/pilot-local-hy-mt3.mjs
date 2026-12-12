import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');

const DEFAULTS = {
  model: 'hf.co/tencent/Hy-MT3-7B-GGUF:Q4_K_M',
  baseUrl: 'http://127.0.0.1:11434',
  queue: 'work/translation/reviews/review-queue.jsonl',
  glossary: 'config/glossary/seed-glossary.json',
  outDir: 'work/benchmark/local-hy-mt3-pilot',
  size: 50,
  limit: null,
  temperature: 0,
  seed: 42,
  numCtx: 4096,
  numPredict: 384,
  reviewIds: [],
  force: false,
  dryRun: false,
  reportOnly: false,
  revalidate: false,
};

const PLACEHOLDER_RX = /%[sd]|\{[^}]*\}/g;
const TAG_RX = /<[^>]*>/g;
const NEWLINE_RX = /\\n|\n/g;
const STRUCT_RX = /%[sd]|\{[^}]*\}|<[^>]*>/;

function printHelp() {
  console.log(`Pilot lokal Hy-MT3 untuk string review queue.

Pemakaian:
  node scripts/pilot-local-hy-mt3.mjs
  node scripts/pilot-local-hy-mt3.mjs --limit=10
  node scripts/pilot-local-hy-mt3.mjs --size=500 --out-dir=work/benchmark/local-hy-mt3-500
  node scripts/pilot-local-hy-mt3.mjs --dry-run
  node scripts/pilot-local-hy-mt3.mjs --report-only
  node scripts/pilot-local-hy-mt3.mjs --revalidate
  node scripts/pilot-local-hy-mt3.mjs --force

Opsi:
  --model=<nama>        default ${DEFAULTS.model}
  --base-url=<url>      default ${DEFAULTS.baseUrl}
  --queue=<path>        default ${DEFAULTS.queue}
  --glossary=<path>     default ${DEFAULTS.glossary}
  --out-dir=<path>      default ${DEFAULTS.outDir}
  --size=<n>            jumlah sampel yang dipilih (default 50)
  --limit=<n>           batasi yang diproses pada run ini (default semua)
  --num-predict=<n>     batas token output per string (default ${DEFAULTS.numPredict})
  --review-id=<id>      proses hanya review ID tertentu (bisa dipisah koma)
  --temperature=<n>     default ${DEFAULTS.temperature}
  --seed=<n>            default ${DEFAULTS.seed}
  --force               abaikan hasil sebelumnya, mulai dari awal
  --dry-run             hanya tampilkan seleksi dan prompt, tanpa memanggil model
  --report-only         buat ulang report.md dari results.jsonl yang sudah ada
  --revalidate          hitung ulang validasi hasil lama tanpa memanggil model

Hasil ditulis ke <out-dir>/results.jsonl dan <out-dir>/report.md.
Skrip ini TIDAK mengubah review-queue.jsonl atau TM.`);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  const valueKeys = new Set(['model', 'base-url', 'queue', 'glossary', 'out-dir', 'size', 'limit', 'num-predict', 'review-id', 'temperature', 'seed']);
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
    } else if (valueKeys.has(key)) {
      value = argv[++i];
      if (value == null) throw new Error(`Opsi --${key} butuh nilai.`);
    } else if (!['force', 'dry-run', 'report-only', 'revalidate'].includes(key)) {
      throw new Error(`Opsi tidak dikenal: --${key}`);
    }

    if (key === 'model') opts.model = value;
    else if (key === 'base-url') opts.baseUrl = value.replace(/\/+$/, '');
    else if (key === 'queue') opts.queue = value;
    else if (key === 'glossary') opts.glossary = value;
    else if (key === 'out-dir') opts.outDir = value;
    else if (key === 'size') opts.size = Math.max(1, Number.parseInt(value, 10) || 1);
    else if (key === 'limit') opts.limit = Math.max(1, Number.parseInt(value, 10) || 1);
    else if (key === 'num-predict') opts.numPredict = Math.max(1, Number.parseInt(value, 10) || 1);
    else if (key === 'review-id') {
      opts.reviewIds.push(...String(value).split(',').map((id) => id.trim()).filter(Boolean));
    }
    else if (key === 'temperature') opts.temperature = Number(value);
    else if (key === 'seed') opts.seed = Number(value);
    else if (key === 'force') opts.force = true;
    else if (key === 'dry-run') opts.dryRun = true;
    else if (key === 'report-only') opts.reportOnly = true;
    else if (key === 'revalidate') opts.revalidate = true;
  }
  return opts;
}

function readJsonl(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function bucketOf(item) {
  if (STRUCT_RX.test(item.sourceText)) return 'structural';
  if ((item.glossaryHits ?? []).length > 0) return 'glossary';
  if (item.sourceText.length > 110) return 'long';
  return 'short';
}

function pickDiverse(items, target, usedIds, usedSources) {
  const groups = new Map();
  for (const item of items) {
    if (usedIds.has(item.reviewId)) continue;
    if (usedSources.has(item.sourceText.trim())) continue;
    const category = item.category || 'unknown';
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(item);
  }
  for (const arr of groups.values()) {
    arr.sort((a, b) => String(a.reviewId).localeCompare(String(b.reviewId)));
  }

  const categories = [...groups.keys()].sort();
  const picked = [];
  let round = 0;
  while (picked.length < target && categories.length > 0) {
    let progressed = false;
    for (const category of categories) {
      const arr = groups.get(category);
      if (round >= arr.length) continue;
      const item = arr[round];
      if (usedIds.has(item.reviewId)) continue;
      if (usedSources.has(item.sourceText.trim())) continue;
      picked.push(item);
      usedIds.add(item.reviewId);
      usedSources.add(item.sourceText.trim());
      progressed = true;
      if (picked.length >= target) break;
    }
    if (!progressed) break;
    round++;
  }
  return picked;
}

function selectionTargets(size, buckets) {
  if (size <= 50) return { structural: 18, glossary: 14, long: 10, short: 8 };
  const structural = Math.min(buckets.structural.length, Math.round(size * 0.6));
  const glossary = Math.min(buckets.glossary.length, Math.round(size * 0.1));
  const long = Math.min(buckets.long.length, Math.round(size * 0.05));
  const short = Math.max(0, size - structural - glossary - long);
  return { structural, glossary, long, short };
}

function selectSamples(queue, size = 50) {
  const unique = [];
  const seenSources = new Set();
  for (const item of queue) {
    if (!item.sourceText || typeof item.sourceText !== 'string') continue;
    const key = item.sourceText.trim();
    if (!key || seenSources.has(key)) continue;
    seenSources.add(key);
    unique.push(item);
  }

  const buckets = { structural: [], glossary: [], long: [], short: [] };
  for (const item of unique) buckets[bucketOf(item)].push(item);

  const targets = selectionTargets(size, buckets);
  const usedIds = new Set();
  const usedSources = new Set();
  const selected = [];

  for (const name of ['structural', 'glossary', 'long', 'short']) {
    const picked = pickDiverse(buckets[name], targets[name], usedIds, usedSources);
    for (const item of picked) {
      item.__pilotBucket = name;
      selected.push(item);
    }
  }

  if (selected.length < size) {
    const remaining = unique.filter((item) => !usedIds.has(item.reviewId));
    const picked = pickDiverse(remaining, size - selected.length, usedIds, usedSources);
    for (const item of picked) {
      item.__pilotBucket = 'filler';
      selected.push(item);
    }
  }

  return {
    selected: selected.slice(0, size),
    uniqueCount: unique.length,
    bucketCounts: {
      structural: buckets.structural.length,
      glossary: buckets.glossary.length,
      long: buckets.long.length,
      short: buckets.short.length,
    },
  };
}

function selectTargeted(queue, reviewIds) {
  const wanted = new Set(reviewIds);
  const seen = new Set();
  const selected = [];
  for (const item of queue) {
    if (!wanted.has(item.reviewId) || seen.has(item.reviewId)) continue;
    if (!item.sourceText || typeof item.sourceText !== 'string') continue;
    seen.add(item.reviewId);
    item.__pilotBucket = 'targeted';
    selected.push(item);
  }
  return {
    selected,
    uniqueCount: selected.length,
    bucketCounts: { targeted: selected.length },
    missing: reviewIds.filter((id) => !seen.has(id)),
  };
}

function loadGlossaryTerms(glossaryPath) {
  const doc = JSON.parse(fs.readFileSync(glossaryPath, 'utf8'));
  const termById = new Map();
  for (const term of doc.terms ?? []) {
    if ((term.status ?? 'approved') !== 'approved') continue;
    termById.set(term.termId, term);
  }
  return termById;
}

const CASE_SENSITIVE_TERM_IDS = new Set([
  'lore_night_city', 'lore_dogtown', 'lore_net', 'lore_ice', 'lore_arasaka',
  'lore_militech', 'lore_kang_tao', 'lore_netwatch', 'lore_trauma_team',
  'lore_maxtac', 'lore_ncpd', 'lore_blackwall', 'lore_afterlife',
  'lore_barghest', 'lore_fia', 'lore_nusa', 'ui_outfit',
]);

function sourceContainsTerm(text, term) {
  const value = String(term?.source ?? '').trim();
  if (!value) return false;
  const acronym = /^[A-Z0-9&.\- ]+$/.test(value);
  const caseSensitive = acronym
    || term.domain === 'character_name'
    || term.domain === 'credits'
    || String(term.termId).startsWith('lore_gang_')
    || CASE_SENSITIVE_TERM_IDS.has(term.termId);
  const flags = caseSensitive ? 'u' : 'iu';
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(value)}(?:s|es)?(?![\\p{L}\\p{N}])`,
    flags
  );
  return pattern.test(text);
}

function termsForSample(item, termById) {
  const byId = new Map();
  for (const termId of item.glossaryHits ?? []) {
    const term = termById.get(termId);
    if (term) byId.set(term.termId, term);
  }
  for (const term of termById.values()) {
    if (sourceContainsTerm(item.sourceText, term)) byId.set(term.termId, term);
  }
  return [...byId.values()]
    .filter((term) => sourceContainsTerm(item.sourceText, term))
    .sort((a, b) => String(b.source).length - String(a.source).length)
    .slice(0, 8);
}

function isUiCategory(item) {
  const category = String(item.category ?? '').toLowerCase();
  return /(^|_)(ui|media|onscreen|journal|shard|gameplay)/.test(category);
}

function styleFor(item) {
  return isUiCategory(item)
    ? 'concise, formal Indonesian user-interface or broadcast text'
    : "casual, natural Indonesian dialogue that fits Cyberpunk 2077's tone";
}

function buildPrompt(item, terms) {
  const lines = [];
  if (terms.length > 0) {
    lines.push('Reference the following translations:');
    for (const term of terms) {
      lines.push(`${term.source} translates to ${term.target}`);
      if ((term.forbiddenTranslations ?? []).length > 0) {
        lines.push(`Never translate ${term.source} as: ${term.forbiddenTranslations.join(', ')}`);
      }
    }
    lines.push('');
  }
  lines.push(`Translate the following text into Indonesian. The translation style must strictly conform to [${styleFor(item)}].`);
  if (/<[^>]*>/.test(item.sourceText)) {
    lines.push('In rich-text tags, translate ONLY the values of attributes "t", "b", and "a".');
    lines.push('Never change tag names or attribute names. Never change values of "o", "m", "l", "id", "context", "actionName", "size", "width", "height", or any numeric/identifier value.');
    lines.push('Attribute "m" is the original foreign-language phrase. Keep its value exactly as in the source, even if it looks translatable.');
    lines.push('Example: <kiroshi l="jpn" o="ええ。始めなさい" t="Yes. You may begin."/> becomes <kiroshi l="jpn" o="ええ。始めなさい" t="Ya. Kamu boleh mulai."/>.');
    lines.push('Example: <kiroshi l="mex" o="Salud, amiga." t="Cheers, friend."/> becomes <kiroshi l="mex" o="Salud, amiga." t="Bersulang, kawan."/>.');
    lines.push('Example: <mothertongue m="por favor" b="Er, Jackie, "/> becomes <mothertongue m="por favor" b="Eh, Jackie, "/>.');
    lines.push('Example: <mothertongue m="Sin problemas." a=" Meet you by the Delamain."/> becomes <mothertongue m="Sin problemas." a=" Ketemu di dekat Delamain."/>.');
  } else {
    lines.push('Do NOT translate HTML or rich-text tag names or attribute names.');
  }
  if (isUiCategory(item)) {
    lines.push('Use concise, standard Indonesian UI terminology. Keep feature names as specified by the glossary.');
  } else {
    lines.push('Translate meaning and tone, not words. Use natural Indonesian equivalents for idioms and slang; do not translate them literally.');
    lines.push('Example: "You\'re on thin ice" means "you are in danger", not "you are standing on thin ice".');
    lines.push('Example: "ticket someone for feeding candy to bison" means "give them a fine for it", not "give them a ticket to do it".');
    lines.push('Example: "a dagger in the back" means betrayal, not a literal knife.');
    lines.push('Example: "pulls strings" means "uses influence behind the scenes", not "bribes".');
  }
  lines.push('Preserve who does what: keep subjects, objects, and pronoun referents accurate. Do not change "her"/"him"/"them" into a reflexive or a different person.');
  lines.push('A glossary term that is also a common word (for example, "outfit") is kept only when it names the feature or brand; otherwise translate its meaning in context.');
  lines.push('Keep profanity, humor, and emotional intensity at the same level as the source; do not soften them.');
  lines.push('Keep character names, place names, and brand names unchanged unless the glossary says otherwise.');
  lines.push('Example: "So Mi" is a character name, not the words "so" + "mi"; keep it unchanged.');
  lines.push('Example: "So Mi told us she is dying" means the character So Mi is the subject; do not read "So" as the conjunction "jadi".');
  lines.push('Preserve all placeholders, variable names, markup tags, and escape sequences such as \\n exactly as they appear.');
  lines.push('Only output the translated result without any additional explanation:');
  lines.push('');
  lines.push(item.sourceText);
  return lines.join('\n');
}

function tagSkeleton(text) {
  return (text.match(TAG_RX) ?? []).map((tag) =>
    tag.replace(/=\s*("[^"]*"|'[^']*')/g, '=""')
  );
}

const TRANSLATABLE_ATTRS = new Set(['t', 'b', 'a']);
const INVARIANT_ATTRS = new Set([
  'o', 'm', 'l', 'id', 'context', 'actionName', 'size', 'width', 'height',
]);

function invariantAttributes(text) {
  const values = [];
  for (const tag of text.match(TAG_RX) ?? []) {
    for (const match of tag.matchAll(/([A-Za-z_][\w-]*)\s*=\s*"([^"]*)"/g)) {
      const name = match[1];
      const value = match[2];
      if (TRANSLATABLE_ATTRS.has(name)) continue;
      if (INVARIANT_ATTRS.has(name) || !/\s/.test(value) || /^[\d.+\-]+$/.test(value)) {
        values.push(`${name}=${value}`);
      }
    }
  }
  return values;
}

function hasTranslatableText(text) {
  const outside = text
    .replace(TAG_RX, ' ')
    .replace(/%[sd]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\\n/g, ' ');
  if (/[a-z]{2,}/.test(outside)) return true;
  return [...text.matchAll(/=\s*"([^"]*)"/g)]
    .map((match) => match[1])
    .some((value) => /\s/.test(value) && /[a-z]{2,}/.test(value));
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
  if (output.trim() === item.sourceText.trim() && hasTranslatableText(item.sourceText)) flags.push('verbatim');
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
      englishRatio: Number(englishRatio.toFixed(2)),
    },
  };
}

async function ollamaRequest(opts, prompt, timeoutMs = 300000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${opts.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: opts.model,
        prompt,
        stream: false,
        keep_alive: '5m',
        options: {
          temperature: opts.temperature,
          top_p: 0.6,
          top_k: 20,
          repeat_penalty: 1.05,
          num_ctx: opts.numCtx,
          num_predict: opts.numPredict,
          seed: opts.seed,
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Ollama HTTP ${response.status}: ${await response.text()}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function requestWithRetry(opts, prompt) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await ollamaRequest(opts, prompt);
    } catch (error) {
      lastError = error;
      if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw lastError;
}

async function ensureOllamaReady(opts) {
  let tags;
  try {
    const response = await fetch(`${opts.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    tags = await response.json();
  } catch (error) {
    throw new Error(
      `Tidak bisa menghubungi Ollama di ${opts.baseUrl}. Pastikan Ollama berjalan.\n${error.message}`
    );
  }
  const names = (tags.models ?? []).map((model) => model.name);
  if (!names.includes(opts.model) && !names.includes(`${opts.model}:latest`)) {
    throw new Error(
      `Model "${opts.model}" tidak ditemukan di Ollama.\n` +
      `Jalankan: ollama pull ${opts.model}\n` +
      `Model yang tersedia: ${names.join(', ') || '(kosong)'}`
    );
  }
}

function revalidateResults(resultsPath) {
  const rows = readJsonl(resultsPath);
  const updated = rows.map((row) => {
    if (row.error || !row.modelOutput) return row;
    const terms = (row.terms ?? []).map((term) => ({
      ...term,
      forbiddenTranslations: term.forbiddenTranslations ?? [],
    }));
    return { ...row, validation: validateOutput(row, row.modelOutput, terms) };
  });
  fs.writeFileSync(resultsPath, updated.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  return updated.length;
}

function loadCompletedIds(resultsPath, opts) {
  if (!fs.existsSync(resultsPath)) return new Set();
  const completed = new Set();
  for (const row of readJsonl(resultsPath)) {
    if (row.error) continue;
    if (row.model === opts.model && row.temperature === opts.temperature && row.reviewId) {
      completed.add(row.reviewId);
    }
  }
  return completed;
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} detik`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes} menit ${rest} detik`;
}

function markdownCell(value, max = 100) {
  const text = String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ↵ ');
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function reportStatusLabel(status) {
  if (status === 'pass') return 'LOLOS';
  if (status === 'review') return 'PERLU DIBACA';
  if (status === 'fail') return 'GAGAL';
  return 'ERROR';
}

function generateReport(resultsPath, outDir) {
  if (!fs.existsSync(resultsPath)) {
    throw new Error(`results.jsonl tidak ditemukan di ${resultsPath}. Jalankan pilot dulu.`);
  }
  const results = readJsonl(resultsPath);
  const total = results.length;
  const pass = results.filter((row) => row.validation?.status === 'pass').length;
  const review = results.filter((row) => row.validation?.status === 'review').length;
  const fail = results.filter((row) => row.validation?.status === 'fail').length;
  const errors = results.filter((row) => row.error).length;

  const timings = results.filter((row) => row.timing?.evalCount > 0);
  const avgTokPerSec = timings.length
    ? timings.reduce((sum, row) => sum + row.timing.tokPerSec, 0) / timings.length
    : 0;
  const totalMs = results.reduce((sum, row) => sum + (row.timing?.wallMs ?? 0), 0);

  const byCategory = new Map();
  for (const row of results) {
    const category = row.category || 'unknown';
    if (!byCategory.has(category)) byCategory.set(category, { total: 0, pass: 0, review: 0, fail: 0, error: 0 });
    const bucket = byCategory.get(category);
    bucket.total++;
    const status = row.validation?.status ?? 'error';
    if (bucket[status] != null) bucket[status]++;
  }

  const flagCounts = new Map();
  for (const row of results) {
    for (const flag of row.validation?.flags ?? []) {
      const key = flag.split(':')[0];
      flagCounts.set(key, (flagCounts.get(key) ?? 0) + 1);
    }
  }

  const hardStructural = results.filter((row) =>
    (row.validation?.flags ?? []).some((flag) =>
      flag === 'placeholder_changed' || flag === 'tag_structure_changed' || flag === 'tag_value_changed'
    )
  ).length;
  const forbiddenHits = results.filter((row) =>
    (row.validation?.flags ?? []).some((flag) => flag.startsWith('glossary_forbidden'))
  ).length;
  const passRate = total > 0 ? pass / total : 0;
  const canScale = total >= 20 && errors === 0 && hardStructural === 0 && forbiddenHits === 0 && passRate >= 0.8;

  const lines = [];
  lines.push(`# Pilot lokal Hy-MT3 — ${results.length} string`);
  lines.push('');
  lines.push(`Dibuat: ${new Date().toISOString()}`);
  lines.push(`Model: \`${results[0]?.model ?? '(tidak ada hasil)'}\``);
  lines.push(`Pengaturan: temperature ${results[0]?.temperature ?? '-'} · seed ${results[0]?.seed ?? '-'} · num_ctx ${results[0]?.numCtx ?? '-'}`);
  lines.push('');
  lines.push('## Cara membaca laporan');
  lines.push('');
  lines.push('- **LOLOS** = semua cek otomatis lolos (placeholder, tag, glosarium, panjang).');
  lines.push('- **PERLU DIBACA** = ada peringatan; baca manual sebelum dipakai.');
  lines.push('- **GAGAL** = ada kerusakan struktur atau istilah terlarang; jangan dipakai.');
  lines.push('- Cek otomatis bukan penilaian kualitas manusia. Bagian **Perlu diperiksa** di bawah adalah yang paling penting.');
  lines.push('');
  lines.push('### Checklist manual (wajib)');
  lines.push('');
  lines.push('Baca minimal 10 sampel di `hasil-lengkap.md` dan cek:');
  lines.push('- Apakah makna kalimat sama dengan sumber?');
  lines.push('- Apakah idiom/slang tidak diterjemahkan harfiah?');
  lines.push('- Apakah istilah game konsisten (Net, Outfit, chrome, eddies, quickhack)?');
  lines.push('- Apakah nama orang/tempat tetap?');
  lines.push('- Apakah panjangnya wajar untuk UI/subtitle?');
  lines.push('');
  lines.push('## Ringkasan');
  lines.push('');
  lines.push(`- Total sampel: **${total}**`);
  lines.push(`- LOLOS: **${pass}** (${total ? Math.round((pass / total) * 100) : 0}%)`);
  lines.push(`- PERLU DIBACA: **${review}**`);
  lines.push(`- GAGAL: **${fail}**`);
  lines.push(`- Error request: **${errors}**`);
  lines.push(`- Rata-rata kecepatan: **${avgTokPerSec.toFixed(1)} tok/s**`);
  lines.push(`- Total waktu inferensi: **${formatDuration(totalMs)}**`);
  lines.push('');
  lines.push('### Kesimpulan otomatis (heuristik)');
  lines.push('');
  if (total < 20) {
    lines.push(`**Sampel masih terlalu sedikit (${total}).** Jalankan minimal 20 string sebelum menyimpulkan apa pun.`);
  } else if (canScale) {
    lines.push('**Lolos gerbang otomatis.** Tidak ada kegagalan struktur/glosarium, error request 0, dan tingkat LOLOS ≥ 80%. Ini BUKAN jaminan kualitas terjemahan — baca minimal 10 sampel di `hasil-lengkap.md` sebelum ke 500.');
  } else {
    const reasons = [];
    if (errors > 0) reasons.push(`${errors} error request`);
    if (hardStructural > 0) reasons.push(`${hardStructural} masalah struktur tag/placeholder`);
    if (forbiddenHits > 0) reasons.push(`${forbiddenHits} istilah terlarang muncul`);
    if (passRate < 0.8) reasons.push(`tingkat LOLOS ${Math.round(passRate * 100)}% < 80%`);
    lines.push(`**Jangan langsung ke batch besar.** Alasan: ${reasons.join('; ')}. Perbaiki prompt/validasi atau periksa manual dulu.`);
  }
  lines.push('');
  lines.push('## Rincian per kategori');
  lines.push('');
  lines.push('| Kategori | Sampel | LOLOS | PERLU DIBACA | GAGAL | ERROR |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const [category, counts] of [...byCategory.entries()].sort((a, b) => b[1].total - a[1].total)) {
    lines.push(`| ${category} | ${counts.total} | ${counts.pass} | ${counts.review} | ${counts.fail} | ${counts.error} |`);
  }
  lines.push('');
  lines.push('## Flag yang muncul');
  lines.push('');
  if (flagCounts.size === 0) {
    lines.push('Tidak ada flag.');
  } else {
    lines.push('| Flag | Jumlah |');
    lines.push('|---|---:|');
    for (const [flag, count] of [...flagCounts.entries()].sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${flag} | ${count} |`);
    }
  }
  lines.push('');

  const needsAttention = results.filter((row) => row.validation?.status !== 'pass');
  lines.push(`## Perlu diperiksa (${needsAttention.length})`);
  lines.push('');
  if (needsAttention.length === 0) {
    lines.push('Tidak ada kegagalan otomatis. Tetap baca `hasil-lengkap.md` untuk menilai makna, idiom, dan gaya.');
  }
  needsAttention.forEach((row, index) => {
    lines.push(`### ${index + 1}. ${row.reviewId} — ${reportStatusLabel(row.validation?.status)}`);
    lines.push('');
    lines.push(`Kategori: \`${row.category}\` · field: \`${row.field}\` · alasan antrean: \`${row.reasonCode}\``);
    lines.push('');
    lines.push('**Sumber (EN):**');
    lines.push('```text');
    lines.push(row.sourceText);
    lines.push('```');
    lines.push('**Output 7B:**');
    lines.push('```text');
    lines.push(row.modelOutput || '(kosong)');
    lines.push('```');
    lines.push('**Kandidat terjemahan saat ini:**');
    lines.push('```text');
    lines.push(row.currentTranslation || '(kosong)');
    lines.push('```');
    lines.push(`**Flag:** ${(row.validation?.flags ?? []).join(', ') || '-'}`);
    if (row.terms?.length) {
      lines.push(`**Glosarium yang dipakai:** ${row.terms.map((term) => `${term.source} → ${term.target}`).join('; ')}`);
    }
    lines.push('');
  });

  lines.push('## Semua sampel');
  lines.push('');
  lines.push('| # | Kategori | Status | Flag | tok/s | Output (ringkas) |');
  lines.push('|---:|---|---|---|---:|---|');
  results.forEach((row, index) => {
    lines.push(
      `| ${index + 1} | ${markdownCell(row.category, 24)} | ${reportStatusLabel(row.validation?.status)} | ` +
      `${markdownCell((row.validation?.flags ?? []).join(', ') || '-', 40)} | ` +
      `${row.timing?.tokPerSec ? row.timing.tokPerSec.toFixed(1) : '-'} | ` +
      `${markdownCell(row.error ? `ERROR: ${row.error}` : (row.modelOutput ?? ''), 70)} |`
    );
  });
  lines.push('');
  lines.push('## Catatan');
  lines.push('');
  lines.push('- Skrip ini hanya membaca review queue dan menulis ke folder pilot. Tidak ada review-queue.jsonl atau TM yang diubah.');
  lines.push('- Satu string per request, temperature 0, seed tetap, `num_ctx` 4096. Tujuannya mengurangi variasi, bukan menjamin hasil sempurna.');
  lines.push('- Pemeriksaan bahasa Inggris bersifat heuristik dan bisa salah; selalu baca bagian **Perlu diperiksa**.');
  lines.push('- Detail lengkap semua pasangan sumber/output ada di `hasil-lengkap.md`. Hasil mentah ada di `results.jsonl`.');
  lines.push('');

  const reportPath = path.join(outDir, 'report.md');
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');

  const fullLines = ['# Output lengkap pilot Hy-MT3', ''];
  fullLines.push(`Model: \`${results[0]?.model ?? '-'}\` · ${results.length} sampel`);
  fullLines.push('');
  results.forEach((row, index) => {
    fullLines.push(`## ${index + 1}. ${row.reviewId}`);
    fullLines.push('');
    fullLines.push(`Kategori: \`${row.category}\` · field: \`${row.field}\` · status: **${reportStatusLabel(row.validation?.status)}**`);
    fullLines.push('');
    fullLines.push('**Sumber (EN):**');
    fullLines.push('```text');
    fullLines.push(row.sourceText);
    fullLines.push('```');
    fullLines.push('**Output 7B:**');
    fullLines.push('```text');
    fullLines.push(row.error ? `ERROR: ${row.error}` : (row.modelOutput || '(kosong)'));
    fullLines.push('```');
    fullLines.push('**Kandidat terjemahan saat ini:**');
    fullLines.push('```text');
    fullLines.push(row.currentTranslation || '(kosong)');
    fullLines.push('```');
    if ((row.validation?.flags ?? []).length > 0) {
      fullLines.push(`**Flag:** ${row.validation.flags.join(', ')}`);
    }
    fullLines.push('');
  });
  const fullPath = path.join(outDir, 'hasil-lengkap.md');
  fs.writeFileSync(fullPath, fullLines.join('\n'), 'utf8');

  return { reportPath, fullPath, summary: { total, pass, review, fail, errors, avgTokPerSec, canScale } };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(PROJECT_ROOT, opts.outDir);
  const resultsPath = path.join(outDir, 'results.jsonl');
  fs.mkdirSync(outDir, { recursive: true });

  if (opts.revalidate) {
    const count = revalidateResults(resultsPath);
    const { reportPath, fullPath, summary } = generateReport(resultsPath, outDir);
    console.log(`Revalidasi selesai: ${count} baris.`);
    console.log(`Laporan dibuat: ${reportPath}`);
    console.log(`Detail lengkap: ${fullPath}`);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (opts.reportOnly) {
    const { reportPath, fullPath, summary } = generateReport(resultsPath, outDir);
    console.log(`Laporan dibuat: ${reportPath}`);
    console.log(`Detail lengkap: ${fullPath}`);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const queuePath = path.resolve(PROJECT_ROOT, opts.queue);
  const glossaryPath = path.resolve(PROJECT_ROOT, opts.glossary);
  const queue = readJsonl(queuePath);
  const targeted = opts.reviewIds.length > 0;
  const selection = targeted
    ? selectTargeted(queue, opts.reviewIds)
    : selectSamples(queue, opts.size);
  const { selected, uniqueCount, bucketCounts } = selection;
  if (targeted && selection.missing.length > 0) {
    throw new Error(`Review ID tidak ditemukan di queue: ${selection.missing.join(', ')}`);
  }
  const termById = loadGlossaryTerms(glossaryPath);

  console.log(`Review queue: ${queue.length} baris, ${uniqueCount} teks unik.`);
  console.log(`Seleksi: ${selected.length} string (${targeted ? 'targeted' : `target ${opts.size}`})`);
  console.log(`Bucket tersedia: ${JSON.stringify(bucketCounts)}`);

  const toProcess = selected.slice(0, opts.limit ?? selected.length);
  const samples = toProcess.map((item) => {
    const terms = termsForSample(item, termById);
    return {
      reviewId: item.reviewId,
      entryKey: item.entryKey,
      category: item.category,
      field: item.field,
      reasonCode: item.reasonCode,
      sourceText: item.sourceText,
      currentTranslation: item.candidateTranslation ?? '',
      pilotBucket: item.__pilotBucket,
      terms,
      prompt: buildPrompt(item, terms),
    };
  });

  writeJson(path.join(outDir, 'selection.json'), {
    generatedAt: new Date().toISOString(),
    uniqueCount,
    bucketCounts,
    size: targeted ? selected.length : opts.size,
    limit: opts.limit ?? selected.length,
    samples: samples.map((sample) => ({
      reviewId: sample.reviewId,
      category: sample.category,
      pilotBucket: sample.pilotBucket,
      sourceText: sample.sourceText,
      terms: sample.terms.map((term) => term.termId),
    })),
  });

  if (opts.dryRun) {
    console.log('\nDry run: tidak memanggil model.');
    for (const sample of samples.slice(0, 3)) {
      console.log(`\n--- ${sample.reviewId} (${sample.category}) ---`);
      console.log(sample.prompt);
    }
    return;
  }

  await ensureOllamaReady(opts);

  const completed = opts.force ? new Set() : loadCompletedIds(resultsPath, opts);
  if (opts.force) fs.writeFileSync(resultsPath, '', 'utf8');
  const pending = samples.filter((sample) => !completed.has(sample.reviewId));
  console.log(`Sudah selesai sebelumnya: ${samples.length - pending.length}. Akan diproses: ${pending.length}.`);

  let consecutiveErrors = 0;
  for (let index = 0; index < pending.length; index++) {
    const sample = pending[index];
    const label = `[${index + 1}/${pending.length}]`;
    process.stdout.write(`${label} ${sample.reviewId} (${sample.category}) ... `);

    const startedAt = Date.now();
    let record;
    try {
      const response = await requestWithRetry(opts, sample.prompt);
      const output = String(response.response ?? '').trim();
      const validation = validateOutput(sample, output, sample.terms);
      const evalCount = response.eval_count ?? 0;
      const evalDuration = response.eval_duration ?? 0;
      const tokPerSec = evalDuration > 0 ? evalCount / (evalDuration / 1e9) : 0;
      record = {
        reviewId: sample.reviewId,
        entryKey: sample.entryKey,
        category: sample.category,
        field: sample.field,
        reasonCode: sample.reasonCode,
        sourceText: sample.sourceText,
        currentTranslation: sample.currentTranslation,
        modelOutput: output,
        model: opts.model,
        temperature: opts.temperature,
        seed: opts.seed,
        numCtx: opts.numCtx,
        numPredict: opts.numPredict,
        terms: sample.terms.map((term) => ({
          termId: term.termId,
          source: term.source,
          target: term.target,
          policy: term.policy,
          forbiddenTranslations: term.forbiddenTranslations ?? [],
        })),
        validation,
        timing: {
          wallMs: Date.now() - startedAt,
          evalCount,
          promptEvalCount: response.prompt_eval_count ?? 0,
          tokPerSec: Number(tokPerSec.toFixed(2)),
          loadMs: Math.round((response.load_duration ?? 0) / 1e6),
          totalMs: Math.round((response.total_duration ?? 0) / 1e6),
        },
        prompt: sample.prompt,
      };
      consecutiveErrors = 0;
      console.log(
        `${reportStatusLabel(validation.status)} · ${tokPerSec.toFixed(1)} tok/s` +
        (validation.flags.length ? ` · ${validation.flags.join(',')}` : '')
      );
    } catch (error) {
      consecutiveErrors++;
      record = {
        reviewId: sample.reviewId,
        entryKey: sample.entryKey,
        category: sample.category,
        field: sample.field,
        reasonCode: sample.reasonCode,
        sourceText: sample.sourceText,
        currentTranslation: sample.currentTranslation,
        modelOutput: '',
        model: opts.model,
        temperature: opts.temperature,
        seed: opts.seed,
        numCtx: opts.numCtx,
        numPredict: opts.numPredict,
        terms: sample.terms.map((term) => ({ termId: term.termId, source: term.source, target: term.target })),
        validation: { status: 'error', flags: ['request_error'], checks: {} },
        timing: { wallMs: Date.now() - startedAt, evalCount: 0, tokPerSec: 0 },
        error: error.message,
        prompt: sample.prompt,
      };
      console.log(`ERROR · ${error.message}`);
    }

    fs.appendFileSync(resultsPath, JSON.stringify(record) + '\n', 'utf8');

    if (consecutiveErrors >= 5) {
      console.error('Berhenti: 5 error berturut-turut. Periksa Ollama lalu jalankan ulang (hasil sebelumnya otomatis dilanjutkan).');
      break;
    }
  }

  const { reportPath, fullPath, summary } = generateReport(resultsPath, outDir);
  console.log(`\nLaporan dibuat: ${reportPath}`);
  console.log(`Detail lengkap: ${fullPath}`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});