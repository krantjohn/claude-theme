/**
 * Zero-dependency pure JavaScript ASAR archive extractor & packer.
 *
 * Implements Chromium Pickle header framing and Electron ASAR v2+ integrity
 * metadata (SHA-256 file + 4MB block hashes) using only Node.js built-ins
 * (`fs`, `path`, `crypto`). This eliminates runtime dependence on `npx`,
 * npm registry network access, or a standalone `node.exe` binary on PATH.
 */

const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Bypass Electron's virtual ASAR fs interception when running under Antigravity.exe (ELECTRON_RUN_AS_NODE=1)
let fs = nodeFs;
if (process.versions && process.versions.electron) {
  try {
    fs = require('original-fs');
  } catch (e) {}
}

const INTEGRITY_ALGORITHM = 'SHA256';
const INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB
const BUFFER_THRESHOLD = 4 * 1024 * 1024; // Stream files larger than 4 MiB

function alignTo4(n) {
  return (n + 3) & ~3;
}

/**
 * Normalize archive path separators to POSIX forward slashes without leading slash.
 * @param {string} p
 * @returns {string}
 */
function toPosixRel(p) {
  return p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/**
 * Ensure resolved target stays strictly within rootDir.
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {string}
 */
function ensureWithin(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    return resolvedTarget;
  }
  throw new Error(`Security error: path escapes archive root: ${targetPath}`);
}

/**
 * Compute ASAR SHA-256 integrity metadata for a Buffer.
 * @param {Buffer} buf
 * @returns {{algorithm: string, hash: string, blockSize: number, blocks: string[]}}
 */
function computeIntegrityFromBuffer(buf) {
  const hash = crypto.createHash(INTEGRITY_ALGORITHM).update(buf).digest('hex');
  const blocks = [];
  for (let offset = 0; offset < buf.length; offset += INTEGRITY_BLOCK_SIZE) {
    const end = Math.min(offset + INTEGRITY_BLOCK_SIZE, buf.length);
    blocks.push(
      crypto.createHash(INTEGRITY_ALGORITHM).update(buf.subarray(offset, end)).digest('hex')
    );
  }
  if (buf.length === 0) {
    blocks.push(crypto.createHash(INTEGRITY_ALGORITHM).update(buf).digest('hex'));
  }
  return {
    algorithm: INTEGRITY_ALGORITHM,
    hash,
    blockSize: INTEGRITY_BLOCK_SIZE,
    blocks,
  };
}

/**
 * Compute ASAR SHA-256 integrity metadata for a file on disk without buffering huge files.
 * @param {string} filePath
 * @param {number} size
 * @returns {{integrity: object, cachedBuffer: Buffer|null}}
 */
function computeFileIntegritySync(filePath, size) {
  if (size <= BUFFER_THRESHOLD) {
    const buf = fs.readFileSync(filePath);
    return { integrity: computeIntegrityFromBuffer(buf), cachedBuffer: buf };
  }

  const fileHash = crypto.createHash(INTEGRITY_ALGORITHM);
  const blocks = [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(INTEGRITY_BLOCK_SIZE);
    let offset = 0;
    while (offset < size) {
      const toRead = Math.min(INTEGRITY_BLOCK_SIZE, size - offset);
      const bytesRead = fs.readSync(fd, chunk, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = chunk.subarray(0, bytesRead);
      fileHash.update(slice);
      blocks.push(crypto.createHash(INTEGRITY_ALGORITHM).update(slice).digest('hex'));
      offset += bytesRead;
    }
    if (blocks.length === 0) {
      blocks.push(crypto.createHash(INTEGRITY_ALGORITHM).update(Buffer.alloc(0)).digest('hex'));
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    integrity: {
      algorithm: INTEGRITY_ALGORITHM,
      hash: fileHash.digest('hex'),
      blockSize: INTEGRITY_BLOCK_SIZE,
      blocks,
    },
    cachedBuffer: null,
  };
}

/**
 * Parse the ASAR Chromium Pickle header from an existing `.asar` file.
 * @param {string} archivePath
 * @returns {{header: object, headerSize: number, baseOffset: number, jsonLength: number}}
 */
function readAsarHeader(archivePath) {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 16) {
      throw new Error(`ASAR archive is too small (${stat.size} bytes): ${archivePath}`);
    }
    const preamble = Buffer.alloc(16);
    fs.readSync(fd, preamble, 0, 16, 0);

    const sizePicklePayload = preamble.readUInt32LE(0);
    const headerPickleTotalSize = preamble.readUInt32LE(4);
    const headerPicklePayloadSize = preamble.readUInt32LE(8);
    const jsonLength = preamble.readInt32LE(12);

    if (sizePicklePayload !== 4) {
      throw new Error(`Unexpected ASAR size pickle payload size: ${sizePicklePayload}`);
    }
    if (headerPickleTotalSize <= 0 || 8 + headerPickleTotalSize > stat.size) {
      throw new Error(
        `Invalid ASAR header size ${headerPickleTotalSize} for archive size ${stat.size}`
      );
    }
    if (jsonLength < 0 || jsonLength > headerPicklePayloadSize || 16 + jsonLength > stat.size) {
      throw new Error(`Invalid ASAR JSON length ${jsonLength}`);
    }

    const jsonBuf = Buffer.alloc(jsonLength);
    fs.readSync(fd, jsonBuf, 0, jsonLength, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    if (!header || typeof header !== 'object' || !header.files) {
      throw new Error('Invalid ASAR header: missing root "files" object');
    }

    return {
      header,
      headerSize: headerPickleTotalSize,
      baseOffset: 8 + headerPickleTotalSize,
      jsonLength,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolve a directory or file entry inside the header, following internal `link` entries if present.
 * @param {object} rootHeader
 * @param {string} relPath
 * @param {number} [depth]
 * @returns {object|null}
 */
function resolveHeaderEntry(rootHeader, relPath, depth = 0) {
  if (depth > 40) {
    throw new Error(`Circular ASAR link detected while resolving "${relPath}"`);
  }
  const clean = toPosixRel(relPath);
  if (!clean) return rootHeader;
  const parts = clean.split('/');
  let curr = rootHeader;
  for (let i = 0; i < parts.length; i++) {
    if (!curr || !curr.files) return null;
    const next = curr.files[parts[i]];
    if (!next) return null;
    if (next.link !== undefined && i < parts.length - 1) {
      const rest = parts.slice(i + 1).join('/');
      const linkedTarget = toPosixRel(next.link) + '/' + rest;
      return resolveHeaderEntry(rootHeader, linkedTarget, depth + 1);
    }
    curr = next;
  }
  if (curr && curr.link !== undefined) {
    return resolveHeaderEntry(rootHeader, curr.link, depth + 1);
  }
  return curr;
}

/**
 * Extract an entire ASAR archive (and companion `.asar.unpacked` folder if present) to `destDir`.
 * @param {string} archivePath
 * @param {string} destDir
 */
function extractAll(archivePath, destDir, options = {}) {
  const absArchive = path.resolve(archivePath);
  const absDest = path.resolve(destDir);
  const unpackedRoot = `${absArchive}.unpacked`;
  const unpackedFallback = options.unpackedDirFallback
    ? path.resolve(options.unpackedDirFallback)
    : null;
  const { header, baseOffset } = readAsarHeader(absArchive);

  fs.mkdirSync(absDest, { recursive: true });
  const fd = fs.openSync(absArchive, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const pendingLinks = [];

    function walk(node, relPosix) {
      const targetPath = relPosix
        ? ensureWithin(absDest, path.join(absDest, ...relPosix.split('/')))
        : absDest;

      if (node.files) {
        fs.mkdirSync(targetPath, { recursive: true });
        for (const name of Object.keys(node.files)) {
          walk(node.files[name], relPosix ? `${relPosix}/${name}` : name);
        }
        return;
      }

      if (node.link !== undefined) {
        pendingLinks.push({ relPosix, targetPath, link: toPosixRel(node.link) });
        return;
      }

      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const size = Number(node.size || 0);

      if (node.unpacked) {
        const unpackedSrcPrimary = path.join(unpackedRoot, ...relPosix.split('/'));
        const unpackedSrcFallback = unpackedFallback
          ? path.join(unpackedFallback, ...relPosix.split('/'))
          : null;
        if (fs.existsSync(unpackedSrcPrimary)) {
          fs.copyFileSync(unpackedSrcPrimary, targetPath);
        } else if (unpackedSrcFallback && fs.existsSync(unpackedSrcFallback)) {
          fs.copyFileSync(unpackedSrcFallback, targetPath);
        } else if (size === 0) {
          fs.writeFileSync(targetPath, Buffer.alloc(0));
        } else {
          throw new Error(`Missing unpacked ASAR entry: ${unpackedSrcPrimary}`);
        }
      } else if (size === 0) {
        fs.writeFileSync(targetPath, Buffer.alloc(0));
      } else {
        const offset = baseOffset + Number(node.offset);
        if (!Number.isSafeInteger(offset) || offset < baseOffset || offset + size > stat.size) {
          throw new Error(
            `ASAR entry "${relPosix}" out of bounds (offset=${offset}, size=${size}, archiveSize=${stat.size})`
          );
        }
        if (size <= BUFFER_THRESHOLD) {
          const buf = Buffer.allocUnsafe(size);
          let totalRead = 0;
          while (totalRead < size) {
            const n = fs.readSync(fd, buf, totalRead, size - totalRead, offset + totalRead);
            if (n <= 0) break;
            totalRead += n;
          }
          fs.writeFileSync(targetPath, buf.subarray(0, totalRead));
        } else {
          const outFd = fs.openSync(targetPath, 'w');
          try {
            const chunk = Buffer.allocUnsafe(BUFFER_THRESHOLD);
            let remaining = size;
            let curOffset = offset;
            while (remaining > 0) {
              const toRead = Math.min(BUFFER_THRESHOLD, remaining);
              const n = fs.readSync(fd, chunk, 0, toRead, curOffset);
              if (n <= 0) break;
              fs.writeSync(outFd, chunk, 0, n);
              curOffset += n;
              remaining -= n;
            }
          } finally {
            fs.closeSync(outFd);
          }
        }
      }

      if (node.executable && process.platform !== 'win32') {
        try {
          fs.chmodSync(targetPath, 0o755);
        } catch (e) {}
      }
    }

    walk(header, '');

    // Materialize any ASAR link entries safely by copying the resolved target entry
    for (const item of pendingLinks) {
      const targetEntry = resolveHeaderEntry(header, item.link);
      if (!targetEntry) continue;
      fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
      if (targetEntry.files) {
        const linkedSrcDir = ensureWithin(absDest, path.join(absDest, ...toPosixRel(item.link).split('/')));
        if (fs.existsSync(linkedSrcDir)) {
          fs.cpSync(linkedSrcDir, item.targetPath, { recursive: true });
        }
      } else {
        const linkedSrcFile = ensureWithin(absDest, path.join(absDest, ...toPosixRel(item.link).split('/')));
        if (fs.existsSync(linkedSrcFile)) {
          fs.copyFileSync(linkedSrcFile, item.targetPath);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Convert an unpack-dir pattern (prefix string or simple glob) to a matcher function.
 * Mirrors `@electron/asar --unpack-dir "node_modules/chrome-devtools-mcp"` semantics.
 * @param {string|string[]} unpackDirOpt
 * @returns {(relPosix: string, isDir: boolean) => boolean}
 */
function buildUnpackMatcher(unpackDirOpt) {
  if (!unpackDirOpt) return () => false;
  const rawList = Array.isArray(unpackDirOpt) ? unpackDirOpt : [unpackDirOpt];
  const patterns = rawList.map((p) => toPosixRel(String(p))).filter(Boolean);
  if (patterns.length === 0) return () => false;

  const regexes = patterns.map((pat) => {
    const escaped = pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::DOUBLE_STAR::/g, '.*');
    return new RegExp(`^${escaped}(?:/.*)?$`);
  });

  return (relPosix) => {
    if (!relPosix) return false;
    for (let i = 0; i < patterns.length; i++) {
      const pat = patterns[i];
      if (relPosix === pat || relPosix.startsWith(pat + '/')) return true;
      if (regexes[i].test(relPosix)) return true;
    }
    return false;
  };
}

/**
 * Pack a directory tree into an Electron-compatible `.asar` archive (and `.asar.unpacked` if needed).
 *
 * @param {string} srcDir Source root directory
 * @param {string} destPath Target `.asar` path
 * @param {object} [options]
 * @param {string|string[]} [options.unpackDir] Relative directory prefix(es) or patterns to unpack
 * @param {boolean} [options.dot=true] Include dotfiles/dotdirs (default true, matches Electron)
 */
function createPackage(srcDir, destPath, options = {}) {
  const absSrc = path.resolve(srcDir);
  const absDest = path.resolve(destPath);
  const includeDot = options.dot !== undefined ? Boolean(options.dot) : true;
  const shouldUnpackPath = buildUnpackMatcher(options.unpackDir);

  const rootHeader = { files: Object.create(null) };
  const packedWriteQueue = []; // { absPath, size, cachedBuffer }
  const unpackedCopyQueue = []; // { absPath, relParts, mode }
  const contentOffsets = new Map(); // sha256 -> offsetString
  let currentOffset = 0n;

  function scanDir(currentAbsDir, parentNode, relPosixDir, parentUnpacked) {
    const entries = fs.readdirSync(currentAbsDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of entries) {
      if (!includeDot && dirent.name.startsWith('.')) continue;

      const absEntry = path.join(currentAbsDir, dirent.name);
      const relPosix = relPosixDir ? `${relPosixDir}/${dirent.name}` : dirent.name;
      let stat;
      try {
        stat = fs.lstatSync(absEntry);
      } catch (e) {
        continue;
      }

      // Resolve symlinks carefully within src root, or materialize target
      let effectiveStat = stat;
      if (stat.isSymbolicLink()) {
        try {
          const targetReal = fs.realpathSync(absEntry);
          const relTarget = toPosixRel(path.relative(fs.realpathSync(absSrc), targetReal));
          if (!relTarget.startsWith('..') && !path.isAbsolute(relTarget)) {
            const linkNode = { link: path.relative(absSrc, targetReal) };
            if (parentUnpacked || shouldUnpackPath(relPosix, false)) {
              linkNode.unpacked = true;
            }
            parentNode.files[dirent.name] = linkNode;
            continue;
          }
          effectiveStat = fs.statSync(absEntry);
        } catch (e) {
          continue;
        }
      }

      if (effectiveStat.isDirectory()) {
        const dirUnpacked = parentUnpacked || shouldUnpackPath(relPosix, true);
        const dirNode = dirUnpacked
          ? { unpacked: true, files: Object.create(null) }
          : { files: Object.create(null) };
        parentNode.files[dirent.name] = dirNode;
        scanDir(absEntry, dirNode, relPosix, dirUnpacked);
        continue;
      }

      if (!effectiveStat.isFile()) continue;

      const size = effectiveStat.size;
      const isUnpacked = parentUnpacked || shouldUnpackPath(relPosix, false);
      const executable = process.platform !== 'win32' && (effectiveStat.mode & 0o100) !== 0;

      if (isUnpacked) {
        const { integrity } = computeFileIntegritySync(absEntry, size);
        const fileNode = { size, unpacked: true };
        if (executable) fileNode.executable = true;
        fileNode.integrity = integrity;
        parentNode.files[dirent.name] = fileNode;
        unpackedCopyQueue.push({
          absPath: absEntry,
          relParts: relPosix.split('/'),
          mode: effectiveStat.mode,
        });
        continue;
      }

      const { integrity, cachedBuffer } = computeFileIntegritySync(absEntry, size);
      const sharedOffset = contentOffsets.get(integrity.hash);
      const fileNode = {
        size,
        offset: sharedOffset !== undefined ? sharedOffset : currentOffset.toString(),
      };
      if (executable) fileNode.executable = true;
      fileNode.integrity = integrity;
      parentNode.files[dirent.name] = fileNode;

      if (sharedOffset === undefined) {
        contentOffsets.set(integrity.hash, fileNode.offset);
        currentOffset += BigInt(size);
        if (size > 0) {
          packedWriteQueue.push({
            absPath: absEntry,
            size,
            cachedBuffer,
          });
        }
      }
    }
  }

  scanDir(absSrc, rootHeader, '', false);

  // Build Chromium Pickle header buffer
  const jsonBuf = Buffer.from(JSON.stringify(rootHeader), 'utf8');
  const jsonAlignedLen = alignTo4(jsonBuf.length);
  const headerPayloadSize = 4 + jsonAlignedLen;
  const headerBuf = Buffer.alloc(4 + headerPayloadSize);
  headerBuf.writeUInt32LE(headerPayloadSize, 0);
  headerBuf.writeInt32LE(jsonBuf.length, 4);
  jsonBuf.copy(headerBuf, 8);

  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);

  fs.mkdirSync(path.dirname(absDest), { recursive: true });
  const tmpDest = `${absDest}.tmp.${process.pid}`;
  const fd = fs.openSync(tmpDest, 'w');
  try {
    fs.writeSync(fd, sizeBuf, 0, sizeBuf.length);
    fs.writeSync(fd, headerBuf, 0, headerBuf.length);

    for (const item of packedWriteQueue) {
      if (item.cachedBuffer) {
        let written = 0;
        while (written < item.cachedBuffer.length) {
          written += fs.writeSync(
            fd,
            item.cachedBuffer,
            written,
            item.cachedBuffer.length - written
          );
        }
        item.cachedBuffer = null; // allow GC immediately
      } else {
        const srcFd = fs.openSync(item.absPath, 'r');
        try {
          const chunk = Buffer.allocUnsafe(BUFFER_THRESHOLD);
          let remaining = item.size;
          let srcOffset = 0;
          while (remaining > 0) {
            const toRead = Math.min(BUFFER_THRESHOLD, remaining);
            const n = fs.readSync(srcFd, chunk, 0, toRead, srcOffset);
            if (n <= 0) break;
            let written = 0;
            while (written < n) {
              written += fs.writeSync(fd, chunk, written, n - written);
            }
            srcOffset += n;
            remaining -= n;
          }
        } finally {
          fs.closeSync(srcFd);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  // Replace destination atomically when possible
  try {
    if (fs.existsSync(absDest)) fs.unlinkSync(absDest);
  } catch (e) {}
  fs.renameSync(tmpDest, absDest);

  // Materialize `.unpacked` directory if any unpacked files exist
  const destUnpackedDir = `${absDest}.unpacked`;
  if (unpackedCopyQueue.length > 0) {
    try {
      if (fs.existsSync(destUnpackedDir)) {
        fs.rmSync(destUnpackedDir, { recursive: true, force: true });
      }
    } catch (e) {}
    fs.mkdirSync(destUnpackedDir, { recursive: true });
    for (const item of unpackedCopyQueue) {
      const target = path.join(destUnpackedDir, ...item.relParts);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(item.absPath, target);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(target, item.mode);
        } catch (e) {}
      }
    }
  }
}

module.exports = {
  readAsarHeader,
  extractAll,
  createPackage,
  computeIntegrityFromBuffer,
  physicalFs: fs,
};
