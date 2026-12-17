import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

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

function writeBufferAtomic(filePath, buffer) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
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

function parseCheckedLineBuffer(lineBuf) {
  let parsed = null;
  let valid = false;
  if (lineBuf.length > 0) {
    const text = lineBuf.toString('utf8');
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && typeof parsed.recordSha256 === 'string') {
          const expected = computeRecordSha256(parsed);
          valid = parsed.recordSha256.toUpperCase() === expected;
        }
      } catch {
        valid = false;
      }
    }
  }
  return { valid, parsed };
}

function sha256HexBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readFileRange(filePath, start, length) {
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    let got = 0;
    while (got < length) {
      const n = fs.readSync(fd, buf, got, length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    if (got !== length) throw new Error(`Short read at ${filePath}:${start}+${length}`);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function verifySidecarBoundary(filePath, offset, tailLen, tailSha256) {
  if (offset === 0) return true;
  if (!Number.isInteger(tailLen) || tailLen <= 0 || tailLen > offset) return false;
  if (typeof tailSha256 !== 'string') return false;
  try {
    const raw = readFileRange(filePath, offset - tailLen, tailLen);
    return sha256HexBuffer(raw) === tailSha256;
  } catch {
    return false;
  }
}

/**
 * Incrementally loads an append-only checked JSONL file using a compressed sidecar
 * cache that stores the derived state plus the byte offset / tail-line hash it
 * reflects. On startup only bytes appended since the last sidecar are read and
 * validated; a missing/mismatched sidecar falls back to a full fail-closed scan.
 */
export function loadIncrementalJsonl({
  filePath,
  sidecarPath = `${filePath}.cache.gz`,
  quarantineDir = null,
  initState = () => null,
  applyRecord = () => {},
  serializeState = (s) => s,
  deserializeState = (s) => s,
  validateRecord = null,
}) {
  const emptyResult = () => ({
    state: initState(),
    recoveredTornTrailingLine: false,
    quarantinePath: null,
    cacheUsed: false,
  });

  if (!fs.existsSync(filePath)) {
    try {
      if (fs.existsSync(sidecarPath)) fs.unlinkSync(sidecarPath);
    } catch {
      // best effort
    }
    return emptyResult();
  }

  const fileSize = fs.statSync(filePath).size;

  const processRange = (state, buf, baseFileOffset, startLineCount, fallbackTail) => {
    let pos = 0;
    let lineNo = startLineCount;
    let validRel = 0;
    let lastTail = fallbackTail?.raw ?? Buffer.alloc(0);
    let torn = false;
    let quarantinePath = null;

    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const hasNl = nl !== -1;
      const lineEnd = hasNl ? nl : buf.length;
      const lineBytesLen = (hasNl ? nl + 1 : buf.length) - pos;
      let contentEnd = lineEnd;
      if (contentEnd > pos && buf[contentEnd - 1] === 0x0d) contentEnd--;

      const lineBuf = buf.subarray(pos, contentEnd);
      const { valid, parsed } = parseCheckedLineBuffer(lineBuf);

      if (valid) {
        if (validateRecord) validateRecord(parsed);
        applyRecord(state, parsed, {
          offset: baseFileOffset + pos,
          length: lineBytesLen,
        });
        lineNo++;
        validRel = pos + lineBytesLen;
        lastTail = buf.subarray(pos, pos + lineBytesLen);
        pos += lineBytesLen;
        continue;
      }

      const isFinalLine = !hasNl || nl + 1 === buf.length;
      if (!isFinalLine) {
        throw new CorruptedJsonlMidFileError(
          `Corrupted JSONL record in middle of ${filePath} at line ${lineNo + 1} (fail-closed; manual recovery required).`,
          { filePath, lineNumber: lineNo + 1 }
        );
      }

      // Trailing final line is torn/corrupted -> quarantine & truncate to last valid line
      torn = true;
      const text = lineBuf.toString('utf8');
      if (quarantineDir) {
        fs.mkdirSync(quarantineDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        quarantinePath = path.join(quarantineDir, `${path.basename(filePath)}.torn.${stamp}.txt`);
        writeTextAtomic(quarantinePath, text + '\n');
      }
      const absValidEnd = baseFileOffset + validRel;
      try {
        fs.truncateSync(filePath, absValidEnd);
      } catch {
        // fall through; file remains with torn tail and will be re-handled next run
      }
      break;
    }

    return {
      validByteCount: validRel,
      lineCount: lineNo,
      tailRaw: lastTail,
      torn,
      quarantinePath,
      endedCleanly: !torn,
    };
  };

  const saveSidecar = (state, offset, lineCount, tailRaw) => {
    try {
      const payload = {
        v: 1,
        offset,
        lineCount,
        tailLen: tailRaw.length,
        tailSha256: tailRaw.length > 0 ? sha256HexBuffer(tailRaw) : null,
        state: serializeState(state),
      };
      writeBufferAtomic(sidecarPath, zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')));
    } catch {
      // best effort; next run falls back to full scan
    }
  };

  let sidecar = null;
  if (fs.existsSync(sidecarPath)) {
    try {
      const decoded = JSON.parse(zlib.gunzipSync(fs.readFileSync(sidecarPath)).toString('utf8'));
      if (
        decoded &&
        decoded.v === 1 &&
        Number.isInteger(decoded.offset) &&
        decoded.offset >= 0 &&
        decoded.offset <= fileSize &&
        Number.isInteger(decoded.lineCount) &&
        decoded.lineCount >= 0
      ) {
        sidecar = decoded;
      }
    } catch {
      sidecar = null;
    }
  }

  if (sidecar && verifySidecarBoundary(filePath, sidecar.offset, sidecar.tailLen, sidecar.tailSha256)) {
    const state = deserializeState(sidecar.state);
    const previousTail =
      sidecar.tailLen > 0
        ? {
            raw: readFileRange(filePath, sidecar.offset - sidecar.tailLen, sidecar.tailLen),
          }
        : null;
    let newOffset = sidecar.offset;
    let newLineCount = sidecar.lineCount;
    let lastTail = previousTail?.raw ?? Buffer.alloc(0);
    let torn = false;
    let quarantinePath = null;

    if (fileSize > sidecar.offset) {
      const tailBuf = readFileRange(filePath, sidecar.offset, fileSize - sidecar.offset);
      const res = processRange(state, tailBuf, sidecar.offset, sidecar.lineCount, previousTail);
      newOffset = sidecar.offset + res.validByteCount;
      newLineCount = res.lineCount;
      lastTail = res.tailRaw;
      torn = res.torn;
      quarantinePath = res.quarantinePath;
      saveSidecar(state, newOffset, newLineCount, lastTail);
    }

    return {
      state,
      recoveredTornTrailingLine: torn,
      quarantinePath,
      cacheUsed: true,
    };
  }

  // Full fail-closed scan
  const state = initState();
  const buf = fs.readFileSync(filePath);
  const res = processRange(state, buf, 0, 0, null);
  const newOffset = res.torn ? res.validByteCount : buf.length;
  saveSidecar(state, newOffset, res.lineCount, res.tailRaw);
  return {
    state,
    recoveredTornTrailingLine: res.torn,
    quarantinePath: res.quarantinePath,
    cacheUsed: false,
  };
}
