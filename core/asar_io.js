/**
 * Pure-JS ASAR reader / rewriter for claude-theme.
 *
 * Key feature: modify or add individual entries without touching the rest of the
 * data segment. New/changed contents are appended at the end of the archive and
 * only the header JSON is rewritten (offsets of untouched entries stay valid).
 */
const fs = require('./raw_fs');
const path = require('path');
const crypto = require('crypto');

const BLOCK_SIZE = 4194304;

function computeIntegrity(buf) {
  const blocks = [];
  for (let off = 0; off < buf.length; off += BLOCK_SIZE) {
    blocks.push(crypto.createHash('sha256').update(buf.subarray(off, Math.min(off + BLOCK_SIZE, buf.length))).digest('hex'));
  }
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  return { algorithm: 'SHA256', hash, blockSize: BLOCK_SIZE, blocks };
}

function readHeader(archivePath) {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 16) throw new Error('ASAR too small: ' + archivePath);
    const pre = Buffer.alloc(16);
    fs.readSync(fd, pre, 0, 16, 0);
    const sizePicklePayload = pre.readUInt32LE(0);
    const headerPickleSize = pre.readUInt32LE(4);
    const headerPayloadSize = pre.readUInt32LE(8);
    const jsonLen = pre.readUInt32LE(12);
    if (sizePicklePayload !== 4) throw new Error('Unexpected ASAR preamble: ' + archivePath);
    if (jsonLen > headerPayloadSize || 16 + jsonLen > stat.size) throw new Error('Invalid ASAR header length: ' + archivePath);
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    if (!header || !header.files) throw new Error('Invalid ASAR header JSON: ' + archivePath);
    return { header, headerPickleSize, headerPayloadSize, jsonLen, baseOffset: 8 + headerPickleSize, fileSize: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function readEntryBuffer(archivePath, entry, baseOffset) {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    if (entry.size > 0) fs.readSync(fd, buf, 0, entry.size, baseOffset + Number(entry.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function getEntry(header, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let cur = header;
  for (const p of parts) {
    if (!cur || !cur.files || !cur.files[p]) return null;
    cur = cur.files[p];
  }
  return cur;
}

function readFileFromAsar(archivePath, relPath) {
  const h = readHeader(archivePath);
  const e = getEntry(h.header, relPath);
  if (!e || e.files) return null;
  return readEntryBuffer(archivePath, e, h.baseOffset);
}

/**
 * Rewrite an ASAR header with a new files tree.
 * The data segment is copied verbatim from the source archive, then appended buffers follow.
 */
function writeAsar(inPath, outPath, newHeader, appended) {
  const src = readHeader(inPath);
  const jsonBytes = Buffer.from(JSON.stringify(newHeader), 'utf8');
  const pad = (4 - (jsonBytes.length % 4)) % 4;
  const payloadSize = 4 + jsonBytes.length + pad;
  const headerPickleSize = 4 + payloadSize;
  const pre = Buffer.alloc(16);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(headerPickleSize, 4);
  pre.writeUInt32LE(payloadSize, 8);
  pre.writeUInt32LE(jsonBytes.length, 12);

  const inFd = fs.openSync(inPath, 'r');
  const outFd = fs.openSync(outPath, 'w');
  try {
    fs.writeSync(outFd, pre, 0, 16);
    fs.writeSync(outFd, jsonBytes, 0, jsonBytes.length);
    if (pad) fs.writeSync(outFd, Buffer.alloc(pad), 0, pad);
    // copy data segment verbatim
    const dataLen = src.fileSize - src.baseOffset;
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    let copied = 0;
    while (copied < dataLen) {
      const n = fs.readSync(inFd, chunk, 0, Math.min(chunk.length, dataLen - copied), src.baseOffset + copied);
      if (n <= 0) break;
      fs.writeSync(outFd, chunk, 0, n);
      copied += n;
    }
    for (const buf of appended) fs.writeSync(outFd, buf, 0, buf.length);
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
}

/**
 * Apply a set of modifications to an ASAR archive and write the result to outPath.
 *
 * mods = {
 *   replace: { 'rel/path': Buffer|string },   // existing entries replaced
 *   add:     { 'rel/path': Buffer|string },   // new entries (parent dirs created)
 *   remove:  ['rel/path']                     // entries removed (optional)
 * }
 *
 * Returns { changed: [{path, size}], removed: [path] }
 */
function applyModifications(inPath, outPath, mods) {
  const src = readHeader(inPath);
  const header = JSON.parse(JSON.stringify(src.header));
  const appended = [];
  let appendOffset = src.fileSize - src.baseOffset;
  const changed = [];
  const removed = [];

  for (const rel of (mods.remove || [])) {
    const parts = rel.split('/').filter(Boolean);
    let cur = header;
    for (let i = 0; i < parts.length - 1; i++) cur = cur.files && cur.files[parts[i]];
    if (cur && cur.files && cur.files[parts[parts.length - 1]]) {
      delete cur.files[parts[parts.length - 1]];
      removed.push(rel);
    }
  }

  function putEntry(rel, content, mode) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const parts = rel.split('/').filter(Boolean);
    const name = parts.pop();
    let cur = header;
    for (const p of parts) {
      if (!cur.files) cur.files = {};
      if (!cur.files[p]) cur.files[p] = { files: {} };
      if (!cur.files[p].files) cur.files[p].files = {};
      cur = cur.files[p];
    }
    if (!cur.files) cur.files = {};
    const existing = cur.files[name];
    if (existing && existing.files) throw new Error('Cannot replace directory with file: ' + rel);
    if (existing && typeof existing.offset === 'string' && existing.size === buf.length) {
      // Skip rewriting entries whose bytes are already identical (keeps re-patching idempotent).
      try {
        const prev = readEntryBuffer(inPath, existing, src.baseOffset);
        if (prev.equals(buf)) return;
      } catch (_) {}
    }
    const offset = appendOffset;
    appendOffset += buf.length;
    appended.push(buf);
    cur.files[name] = {
      size: buf.length,
      offset: String(offset),
      integrity: computeIntegrity(buf)
    };
    changed.push({ path: rel, size: buf.length });
  }

  for (const [rel, content] of Object.entries(mods.replace || {})) putEntry(rel, content, 'replace');
  for (const [rel, content] of Object.entries(mods.add || {})) {
    const existing = getEntry(header, rel);
    if (existing && !existing.files) {
      // entry already exists (e.g. re-patch after language pack): replace it
      putEntry(rel, content, 'replace');
    } else {
      putEntry(rel, content, 'add');
    }
  }

  writeAsar(inPath, outPath, header, appended);
  return { changed, removed };
}

module.exports = {
  readHeader,
  readEntryBuffer,
  readFileFromAsar,
  getEntry,
  writeAsar,
  applyModifications,
  computeIntegrity
};
