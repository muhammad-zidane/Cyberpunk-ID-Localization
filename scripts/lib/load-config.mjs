import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function resolveAgainstGameRoot(gameRoot, value) {
  if (!value) return value;
  if (path.isAbsolute(value)) return path.normalize(value);
  return path.resolve(gameRoot, value);
}

/**
 * Loads portable configuration from config/paths.json, optionally overlaid with
 * gitignored config/paths.local.json and CYBERPUNK_GAME_DIR env var.
 */
export function loadPathsConfig({ requireGameRoot = true, projectRoot = PROJECT_ROOT } = {}) {
  const basePath = path.join(projectRoot, 'config', 'paths.json');
  const localPath = path.join(projectRoot, 'config', 'paths.local.json');

  const baseCfg = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const localCfg = readJsonIfExists(localPath) ?? {};

  const envGameDir = process.env.CYBERPUNK_GAME_DIR?.trim() || null;
  const gameRoot = envGameDir || localCfg.gameRoot || baseCfg.gameRoot || null;

  if (requireGameRoot && !gameRoot) {
    throw new Error(
      'Game directory is not configured. Set the CYBERPUNK_GAME_DIR environment variable ' +
        'or copy config/paths.example.json to config/paths.local.json and set "gameRoot".'
    );
  }

  const mergedSourceArchives = {
    ...(baseCfg.sourceArchives ?? {}),
    ...(localCfg.sourceArchives ?? {}),
  };

  const resolvedSourceArchives = {};
  for (const [key, relOrAbs] of Object.entries(mergedSourceArchives)) {
    resolvedSourceArchives[key] = gameRoot
      ? resolveAgainstGameRoot(gameRoot, relOrAbs)
      : relOrAbs;
  }

  const rawModDir = localCfg.modDir ?? baseCfg.modDir;
  const resolvedModDir = gameRoot ? resolveAgainstGameRoot(gameRoot, rawModDir) : rawModDir;

  return {
    ...baseCfg,
    ...(localCfg.wolvenkitCli !== undefined ? { wolvenkitCli: localCfg.wolvenkitCli } : {}),
    ...(localCfg.pocChanges !== undefined ? { pocChanges: localCfg.pocChanges } : {}),
    ...(localCfg.distDir !== undefined ? { distDir: localCfg.distDir } : {}),
    ...(localCfg.pocArchiveName !== undefined ? { pocArchiveName: localCfg.pocArchiveName } : {}),
    gameRoot,
    sourceArchives: resolvedSourceArchives,
    modDir: resolvedModDir,
    workDirs: {
      ...(baseCfg.workDirs ?? {}),
      ...(localCfg.workDirs ?? {}),
    },
  };
}
