import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class CorruptedJsonlMidFileError extends Error {
  constructor(message, { filePath, lineNumber }) {
    super(message);
    this.name = 'CorruptedJsonlMidFileError';
    this.filePath = filePath;
    this.lineNumber = lineNumber;
  }
}

export class ActiveRunLockError extends Error {
  constructor(message, { lockPath, existingLock }) {
    super(message);
    this.name = 'ActiveRunLockError';
    this.lockPath = lockPath;
    this.existingLock = existingLock;
  }
}

export function canonicalNormalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalNormalize);
  const sorted = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) {
      sorted[k] = canonicalNormalize(value[k]);
    }
  }
  return sorted;
}

export function canonicalStringify(value) {
  return JSON.stringify(canonicalNormalize(value));
}

export function sha256Upper(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').toUpperCase();
}

export function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function writeJsonAtomic(filePath, data) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

export function computeRecordSha256(record) {
  const clone = { ...record };
  delete clone.recordSha256;
  return sha256Upper(canonicalStringify(clone));
}

export function appendJsonlChecked(filePath, record) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const clone = { ...record };
  delete clone.recordSha256;
  const recordSha256 = sha256Upper(canonicalStringify(clone));
  const full = { ...clone, recordSha256 };
  fs.appendFileSync(filePath, JSON.stringify(full) + '\n', 'utf8');
  return full;
}

/**
 * Recovers an append-only JSONL file safely:
 *   - Corruption on ANY non-final line -> FAIL-CLOSED (throws CorruptedJsonlMidFileError).
 *   - Partial/torn trailing final line -> quarantines torn tail and atomically truncates to last valid line.
 */
export function recoverJsonlLog(filePath, { quarantineDir = null } = {}) {
  if (!fs.existsSync(filePath)) {
    return { records: [], recoveredTornTrailingLine: false, quarantinePath: null };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.length) {
    return { records: [], recoveredTornTrailingLine: false, quarantinePath: null };
  }

  const endsWithNewline = raw.endsWith('\n');
  const rawLines = raw.split(/\r?\n/);
  if (endsWithNewline && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const records = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const isLast = i === rawLines.length - 1;
    let parsed = null;
    let valid = false;

    if (line.trim().length > 0) {
      try {
        parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && typeof parsed.recordSha256 === 'string') {
          const expected = computeRecordSha256(parsed);
          valid = parsed.recordSha256.toUpperCase() === expected;
        }
      } catch {
        valid = false;
      }
    }

    if (valid) {
      records.push(parsed);
      continue;
    }

    if (!isLast) {
      throw new CorruptedJsonlMidFileError(
        `Corrupted JSONL record in middle of ${filePath} at line ${i + 1} (fail-closed; manual recovery required).`,
        { filePath, lineNumber: i + 1 }
      );
    }

    // Trailing final line is torn/corrupted -> quarantine & atomically truncate to valid lines
    let quarantinePath = null;
    if (quarantineDir) {
      fs.mkdirSync(quarantineDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      quarantinePath = path.join(quarantineDir, `${path.basename(filePath)}.torn.${stamp}.txt`);
      writeTextAtomic(quarantinePath, line + '\n');
    }
    const cleanContent = records.length ? records.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
    writeTextAtomic(filePath, cleanContent);
    return { records, recoveredTornTrailingLine: true, quarantinePath };
  }

  return { records, recoveredTornTrailingLine: false, quarantinePath: null };
}

function isPidDeadLocal(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

/**
 * Acquires a Windows-safe atomic run lock.
 * Only auto-reclaims if hostname matches AND process.kill(pid, 0) confirms ESRCH (dead PID).
 */
export function acquireRunLock(lockPath, { runId, command = 'translate', pid = process.pid } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = {
    pid,
    hostname: os.hostname(),
    startedAt: new Date().toISOString(),
    lastHeartbeatAt: new Date().toISOString(),
    runId,
    command,
  };

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
    return { acquired: true, reclaimedStaleLock: false, previousLock: null, lock: payload };
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    throw new ActiveRunLockError(
      `Lock file exists at ${lockPath} and could not be parsed; refusing automatic unlock.`,
      { lockPath, existingLock: null }
    );
  }

  if (existing?.hostname !== os.hostname()) {
    throw new ActiveRunLockError(
      `Lock at ${lockPath} is held by another host (${existing?.hostname}); refusing automatic unlock.`,
      { lockPath, existingLock: existing }
    );
  }

  if (!isPidDeadLocal(existing?.pid)) {
    throw new ActiveRunLockError(
      `Lock at ${lockPath} is held by active PID ${existing?.pid} (runId=${existing?.runId}).`,
      { lockPath, existingLock: existing }
    );
  }

  // Confirmed dead local PID (ESRCH) -> reclaim safely
  fs.unlinkSync(lockPath);
  tryCreate();
  return { acquired: true, reclaimedStaleLock: true, previousLock: existing, lock: payload };
}

export function releaseRunLock(lockPath, runId) {
  if (!fs.existsSync(lockPath)) return false;
  try {
    const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (existing?.runId === runId) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function appendAuditEvent(auditPath, event) {
  return appendJsonlChecked(auditPath, {
    schemaVersion: '4b.1.0',
    recordType: 'audit_event',
    timestamp: new Date().toISOString(),
    ...event,
  });
}
