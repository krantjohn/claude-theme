/**
 * Wallpaper Engine Workshop Native D3D11 Dynamic Scene Transcoder & PKG/TEX Extractor.
 *
 * Capabilities:
 *  1. Native Dynamic Scene Video Transcoding (`pkg-d3d11-video`):
 *     Uses installed `wallpaper64.exe` / `wallpaper32.exe` in an invisible offscreen/cloaked D3D11 window
 *     (`-silent -nowallpapers` + `-playInWindow`) captured via `PrintWindow(PW_RENDERFULLCONTENT)` and encoded
 *     via Windows Media Foundation hardware H.264 (`IMFSinkWriter`) with cyclic-shift seamless cross-fade looping!
 *     Delivers 100% authentic skeletal animations, HLSL shaders, particles, and lighting as a 0% CPU `<video>` MP4.
 *  2. Zero-Dependency PKG / TEX / Subfolder Fallback:
 *     Extracts embedded 2K/4K/8K PNG, JPEG, GIF, WEBP, and 4K 60fps MP4 streams directly from `scene.pkg`,
 *     decodes LZ4 + DXT1/3/5 & RGBA8888 textures, composites 2D `scene.json` layers asynchronously, and
 *     scans nested subfolders of Web / L2D items.
 *  3. Non-Blocking Async Execution & Latest-Wins Preview Cancellation:
 *     Never blocks Node's event loop during preview or extraction, eliminating Studio UI lag.
 */

const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const { physicalFs: fs } = require('./asar_utils');

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.ogv', '.mov', '.m4v']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

const SKIP_DIR_NAMES = new Set(['shaders', 'effects', 'particles', 'node_modules', '.git', 'presets']);
const NON_DIFFUSE_NAME_RE = /(?:^|[\\/._-])(preview|thumb|thumbnail|icon|favicon|normal|nrm|depth|roughness|metallic|specular|ao|mask|noise|lut|flowmap|ripple|waterripple|caustic|perlin|voronoi|gradient|grad|dustmote|sparkle)(?:[._-]|$)/i;

const _planByCachePath = new Map();
const _inFlightExtractions = new Map();
let _activePreviewRecorderChild = null;
let _activePreviewKey = '';

function getAntigravityConfigDir() {
  return process.env.CLAUDE_THEME_HOME || path.join(os.homedir(), '.claude-theme');
}

function getWeCacheDir() {
  return path.join(getAntigravityConfigDir(), 'we_cache');
}

function getManifestPath() {
  return path.join(getWeCacheDir(), 'manifest.json');
}

function normalizeCacheKey(p) {
  if (!p) return '';
  return path.resolve(p).toLowerCase();
}

function loadManifest() {
  const mp = getManifestPath();
  try {
    if (fs.existsSync(mp)) {
      return JSON.parse(fs.readFileSync(mp, 'utf8')) || {};
    }
  } catch (_) {}
  return {};
}

function saveManifestEntries(entriesObj) {
  try {
    const dir = getWeCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const current = loadManifest();
    const merged = { ...current, ...entriesObj };
    const keys = Object.keys(merged);
    if (keys.length > 600) {
      for (const k of keys.slice(0, keys.length - 500)) {
        delete merged[k];
      }
    }
    const tmp = getManifestPath() + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(merged), 'utf8');
    try {
      fs.renameSync(tmp, getManifestPath());
    } catch (_) {
      fs.copyFileSync(tmp, getManifestPath());
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  } catch (_) {}
}

function pruneWeCache(maxMediaFiles = 45) {
  try {
    const dir = getWeCacheDir();
    if (!fs.existsSync(dir)) return;
    // Purge legacy v1 flickery d3d11 cache files and stale temp stage dirs
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && /^we_[a-zA-Z0-9_-]+_d3d11_\d+(?:_poster)?\.[a-z0-9]+$/i.test(entry.name)) {
        try { fs.unlinkSync(path.join(dir, entry.name)); } catch (_) {}
      }
    }
    const files = fs.readdirSync(dir)
      .filter(f => /^we_/i.test(f) && !f.endsWith('.exe') && !f.includes('.tmp.'))
      .map(f => {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs || 0 };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    if (files.length > maxMediaFiles) {
      for (const item of files.slice(maxMediaFiles)) {
        try { fs.unlinkSync(item.full); } catch (_) {}
      }
    }
  } catch (_) {}
}

function findCscExe() {
  if (process.platform !== 'win32') return null;
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

/**
 * Discovers installed `wallpaper64.exe` or `wallpaper32.exe` from Steam libraries.
 * Set `WALLPAPER_ENGINE_EXE=none` to explicitly disable D3D11 dynamic capture (e.g., in static PKG unit tests).
 */
function findWallpaperEngineExe(steamLibraries = [], workshopDirs = []) {
  if (process.platform !== 'win32') return null;
  const envExe = process.env.WALLPAPER_ENGINE_EXE;
  if (envExe) {
    if (envExe.toLowerCase() === 'none' || envExe === '0') return null;
    if (fs.existsSync(envExe)) return envExe;
  }
  // If WALLPAPER_ENGINE_DIR is overridden to a synthetic test folder without a neighboring wallpaper_engine install,
  // only use a real wallpaper64.exe if explicitly nearby or when scanning real Steam Workshop libraries.
  if (process.env.WALLPAPER_ENGINE_DIR && !steamLibraries.some(lib =>
    path.resolve(process.env.WALLPAPER_ENGINE_DIR).toLowerCase().startsWith(path.resolve(lib).toLowerCase())
  )) {
    const localCandidate64 = path.resolve(process.env.WALLPAPER_ENGINE_DIR, '..', '..', '..', 'common', 'wallpaper_engine', 'wallpaper64.exe');
    if (fs.existsSync(localCandidate64)) return localCandidate64;
    return null;
  }

  const candidateDirs = new Set();
  for (const lib of steamLibraries) {
    if (lib) candidateDirs.add(path.join(lib, 'steamapps', 'common', 'wallpaper_engine'));
  }
  for (const ws of workshopDirs) {
    if (ws) candidateDirs.add(path.resolve(ws, '..', '..', '..', 'common', 'wallpaper_engine'));
  }
  for (const drive of ['C', 'D', 'E', 'F', 'G']) {
    candidateDirs.add(`${drive}:\\Program Files (x86)\\Steam\\steamapps\\common\\wallpaper_engine`);
    candidateDirs.add(`${drive}:\\SteamLibrary\\steamapps\\common\\wallpaper_engine`);
    candidateDirs.add(`${drive}:\\Steam\\steamapps\\common\\wallpaper_engine`);
  }

  for (const dir of candidateDirs) {
    const p64 = path.join(dir, 'wallpaper64.exe');
    if (fs.existsSync(p64)) return p64;
    const p32 = path.join(dir, 'wallpaper32.exe');
    if (fs.existsSync(p32)) return p32;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Fast MP4 FastStart Relocator (Moves `moov` before `mdat` for 0ms HTTP Range play)
// ---------------------------------------------------------------------------

function ensureMp4FaststartFile(filePath) {
  let fd = null;
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (stat.size < 64) return false;
    fd = fs.openSync(filePath, 'r');
    const atoms = [];
    let offset = 0;
    const hdr = Buffer.alloc(16);
    while (offset < stat.size) {
      const r = fs.readSync(fd, hdr, 0, 8, offset);
      if (r < 8) break;
      let sz = hdr.readUInt32BE(0);
      const type = hdr.toString('latin1', 4, 8);
      if (sz === 1) {
        fs.readSync(fd, hdr, 8, 8, offset + 8);
        sz = Number(hdr.readBigUInt64BE(8));
      } else if (sz === 0) {
        sz = stat.size - offset;
      }
      if (sz <= 0) break;
      atoms.push({ type, offset, size: sz });
      offset += sz;
    }
    const moov = atoms.find(a => a.type === 'moov');
    const mdat = atoms.find(a => a.type === 'mdat');
    if (!moov || !mdat || moov.offset < mdat.offset) {
      fs.closeSync(fd);
      fd = null;
      return false;
    }

    const moovBuf = Buffer.alloc(moov.size);
    fs.readSync(fd, moovBuf, 0, moov.size, moov.offset);

    // Patch stco / co64 chunk offsets inside moov by +moov.size
    const delta = moov.size;
    function patchMoovBox(buf, start, end) {
      let pos = start;
      while (pos + 8 <= end) {
        let boxSize = buf.readUInt32BE(pos);
        const boxType = buf.toString('latin1', pos + 4, pos + 8);
        let headerLen = 8;
        if (boxSize === 1 && pos + 16 <= end) {
          boxSize = Number(buf.readBigUInt64BE(pos + 8));
          headerLen = 16;
        } else if (boxSize === 0) {
          boxSize = end - pos;
        }
        if (boxSize < headerLen || pos + boxSize > end) break;

        if (boxType === 'moov' || boxType === 'trak' || boxType === 'mdia' || boxType === 'minf' || boxType === 'stbl') {
          patchMoovBox(buf, pos + headerLen, pos + boxSize);
        } else if (boxType === 'stco' && pos + 16 <= pos + boxSize) {
          const count = buf.readUInt32BE(pos + 12);
          for (let i = 0; i < count; i++) {
            const entOff = pos + 16 + i * 4;
            if (entOff + 4 <= pos + boxSize) {
              buf.writeUInt32BE((buf.readUInt32BE(entOff) + delta) >>> 0, entOff);
            }
          }
        } else if (boxType === 'co64' && pos + 16 <= pos + boxSize) {
          const count = buf.readUInt32BE(pos + 12);
          for (let i = 0; i < count; i++) {
            const entOff = pos + 16 + i * 8;
            if (entOff + 8 <= pos + boxSize) {
              buf.writeBigUInt64BE(buf.readBigUInt64BE(entOff) + BigInt(delta), entOff);
            }
          }
        }
        pos += boxSize;
      }
    }
    patchMoovBox(moovBuf, 0, moovBuf.length);

    const tmpOut = filePath + '.faststart.' + process.pid;
    const outFd = fs.openSync(tmpOut, 'w');
    try {
      const ftyp = atoms.find(a => a.type === 'ftyp');
      let writePos = 0;
      const copyChunk = (srcOff, len) => {
        const chunk = Buffer.alloc(Math.min(len, 1024 * 1024));
        let rem = len;
        let cur = srcOff;
        while (rem > 0) {
          const toRead = Math.min(rem, chunk.length);
          const got = fs.readSync(fd, chunk, 0, toRead, cur);
          if (got <= 0) break;
          fs.writeSync(outFd, chunk, 0, got, writePos);
          cur += got;
          writePos += got;
          rem -= got;
        }
      };
      if (ftyp) copyChunk(ftyp.offset, ftyp.size);
      fs.writeSync(outFd, moovBuf, 0, moovBuf.length, writePos);
      writePos += moovBuf.length;
      for (const a of atoms) {
        if (a === ftyp || a === moov) continue;
        copyChunk(a.offset, a.size);
      }
    } finally {
      fs.closeSync(outFd);
    }
    fs.closeSync(fd);
    fd = null;
    try {
      fs.renameSync(tmpOut, filePath);
    } catch (_) {
      fs.copyFileSync(tmpOut, filePath);
      try { fs.unlinkSync(tmpOut); } catch (_) {}
    }
    return true;
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Native Wallpaper Engine D3D11 Offscreen Seamless-Loop H.264 Recorder
// ---------------------------------------------------------------------------

const D3D11_RECORDER_CS_SOURCE = String.raw`
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

class WeD3D11Recorder {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);

    const int GWL_STYLE = -16;
    const int GWL_EXSTYLE = -20;
    const int WS_CAPTION = 0x00C00000;
    const int WS_THICKFRAME = 0x00040000;
    const int WS_BORDER = 0x00800000;
    const int WS_DLGFRAME = 0x00400000;
    const uint WS_POPUP = 0x80000000;
    const int WS_EX_LAYERED = 0x00080000;
    const int WS_EX_TRANSPARENT = 0x00000020;
    const int WS_EX_TOOLWINDOW = 0x00000080;
    const int WS_EX_NOACTIVATE = 0x08000000;
    const uint LWA_ALPHA = 0x2;
    const uint SWP_NOACTIVATE = 0x0010;
    const uint SWP_FRAMECHANGED = 0x0020;
    const uint PW_CLIENTONLY = 0x1;
    const uint PW_RENDERFULLCONTENT = 0x2;
    const uint WM_CLOSE = 0x0010;

    const int MF_VERSION = 0x00020070;
    static readonly Guid MF_MT_MAJOR_TYPE = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f");
    static readonly Guid MF_MT_SUBTYPE = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
    static readonly Guid MF_MT_AVG_BITRATE = new Guid("20332624-fb0d-4d9e-bd0d-cbf6786c102e");
    static readonly Guid MF_MT_INTERLACE_MODE = new Guid("e2724bb8-e676-4806-b4b2-a8d6efb44ccd");
    static readonly Guid MF_MT_FRAME_SIZE = new Guid("1652c33d-d6b2-4012-b834-72030849a37d");
    static readonly Guid MF_MT_FRAME_RATE = new Guid("c459a2e8-3d2c-4e44-b132-fee5156c7bb0");
    static readonly Guid MF_MT_PIXEL_ASPECT_RATIO = new Guid("c6376a1e-8d0a-4027-be45-6d9a0ad39bb6");
    static readonly Guid MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS = new Guid("a634a91c-822b-41b9-a494-4de4643612b0");

    static readonly Guid MFMediaType_Video = new Guid("73646976-0000-0010-8000-00AA00389B71");
    static readonly Guid MFVideoFormat_H264 = new Guid("34363248-0000-0010-8000-00AA00389B71");
    static readonly Guid MFVideoFormat_RGB32 = new Guid("00000016-0000-0010-8000-00AA00389B71");

    [DllImport("mfplat.dll", ExactSpelling = true)] static extern int MFStartup(int version, int dwFlags);
    [DllImport("mfplat.dll", ExactSpelling = true)] static extern int MFShutdown();
    [DllImport("mfplat.dll", ExactSpelling = true)] static extern int MFCreateMediaType(out IMFMediaType ppMFType);
    [DllImport("mfplat.dll", ExactSpelling = true)] static extern int MFCreateMemoryBuffer(int cbMaxLength, out IMFMediaBuffer ppBuffer);
    [DllImport("mfplat.dll", ExactSpelling = true)] static extern int MFCreateSample(out IMFSample ppIMFSample);
    [DllImport("mfplat.dll", ExactSpelling = true)] static extern int MFCreateAttributes(out IMFAttributes ppMFAttributes, uint cInitialSize);
    [DllImport("mfreadwrite.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern int MFCreateSinkWriterFromURL(string pwszOutputURL, IntPtr pByteStream, IMFAttributes pAttributes, out IMFSinkWriter ppSinkWriter);

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("2cd2d921-c447-44a7-a13c-4adabfc247e3")]
    interface IMFAttributes {
        int GetItem([In] ref Guid guidKey, IntPtr pValue);
        int GetItemType([In] ref Guid guidKey, out int pType);
        int CompareItem([In] ref Guid guidKey, IntPtr Value, out bool pbResult);
        int Compare(IMFAttributes pTheirs, int MatchType, out bool pbResult);
        int GetUINT32([In] ref Guid guidKey, out uint punValue);
        int GetUINT64([In] ref Guid guidKey, out ulong punValue);
        int GetDouble([In] ref Guid guidKey, out double pfValue);
        int GetGUID([In] ref Guid guidKey, out Guid pguidValue);
        int GetStringLength([In] ref Guid guidKey, out uint pcchLength);
        int GetString([In] ref Guid guidKey, [Out, MarshalAs(UnmanagedType.LPWStr)] out string pwszValue, uint cchBufSize, IntPtr pcchLength);
        int GetAllocatedString([In] ref Guid guidKey, [MarshalAs(UnmanagedType.LPWStr)] out string ppwszValue, out uint pcchLength);
        int GetBlobSize([In] ref Guid guidKey, out uint pcbBlobSize);
        int GetBlob([In] ref Guid guidKey, [Out, MarshalAs(UnmanagedType.LPArray)] byte[] pBuf, uint cbBufSize, IntPtr pcbBlobSize);
        int GetAllocatedBlob([In] ref Guid guidKey, out IntPtr ppBuf, out uint pcbSize);
        int GetUnknown([In] ref Guid guidKey, [In] ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
        int SetItem([In] ref Guid guidKey, IntPtr Value);
        int DeleteItem([In] ref Guid guidKey);
        int DeleteAllItems();
        int SetUINT32([In] ref Guid guidKey, uint unValue);
        int SetUINT64([In] ref Guid guidKey, ulong unValue);
        int SetDouble([In] ref Guid guidKey, double fValue);
        int SetGUID([In] ref Guid guidKey, [In] ref Guid guidValue);
        int SetString([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.LPWStr)] string wszValue);
        int SetBlob([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] byte[] pBuf, uint cbBufSize);
        int SetUnknown([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.IUnknown)] object pUnknown);
        int LockStore();
        int UnlockStore();
        int GetCount(out uint pcItems);
        int GetItemByIndex(uint unIndex, out Guid pguidKey, IntPtr pValue);
        int CopyAllItems(IMFAttributes pDest);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555")]
    interface IMFMediaType {
        int GetItem([In] ref Guid guidKey, IntPtr pValue);
        int GetItemType([In] ref Guid guidKey, out int pType);
        int CompareItem([In] ref Guid guidKey, IntPtr Value, out bool pbResult);
        int Compare(IMFAttributes pTheirs, int MatchType, out bool pbResult);
        int GetUINT32([In] ref Guid guidKey, out uint punValue);
        int GetUINT64([In] ref Guid guidKey, out ulong punValue);
        int GetDouble([In] ref Guid guidKey, out double pfValue);
        int GetGUID([In] ref Guid guidKey, out Guid pguidValue);
        int GetStringLength([In] ref Guid guidKey, out uint pcchLength);
        int GetString([In] ref Guid guidKey, [Out, MarshalAs(UnmanagedType.LPWStr)] out string pwszValue, uint cchBufSize, IntPtr pcchLength);
        int GetAllocatedString([In] ref Guid guidKey, [MarshalAs(UnmanagedType.LPWStr)] out string ppwszValue, out uint pcchLength);
        int GetBlobSize([In] ref Guid guidKey, out uint pcbBlobSize);
        int GetBlob([In] ref Guid guidKey, [Out, MarshalAs(UnmanagedType.LPArray)] byte[] pBuf, uint cbBufSize, IntPtr pcbBlobSize);
        int GetAllocatedBlob([In] ref Guid guidKey, out IntPtr ppBuf, out uint pcbSize);
        int GetUnknown([In] ref Guid guidKey, [In] ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
        int SetItem([In] ref Guid guidKey, IntPtr Value);
        int DeleteItem([In] ref Guid guidKey);
        int DeleteAllItems();
        int SetUINT32([In] ref Guid guidKey, uint unValue);
        int SetUINT64([In] ref Guid guidKey, ulong unValue);
        int SetDouble([In] ref Guid guidKey, double fValue);
        int SetGUID([In] ref Guid guidKey, [In] ref Guid guidValue);
        int SetString([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.LPWStr)] string wszValue);
        int SetBlob([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] byte[] pBuf, uint cbBufSize);
        int SetUnknown([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.IUnknown)] object pUnknown);
        int LockStore();
        int UnlockStore();
        int GetCount(out uint pcItems);
        int GetItemByIndex(uint unIndex, out Guid pguidKey, IntPtr pValue);
        int CopyAllItems(IMFAttributes pDest);
        int GetMajorType(out Guid pguidMajorType);
        int IsCompressedFormat(out bool pfCompressed);
        int IsEqual(IMFMediaType pIMediaType, out uint pdwFlags);
        int GetRepresentation(Guid guidRepresentation, out IntPtr ppvRepresentation);
        int FreeRepresentation(Guid guidRepresentation, IntPtr pvRepresentation);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("045FA593-8799-42b8-BC8D-8968C6453507")]
    interface IMFMediaBuffer {
        int Lock(out IntPtr ppbBuffer, out int pcbMaxLength, out int pcbCurrentLength);
        int Unlock();
        int GetCurrentLength(out int pcbCurrentLength);
        int SetCurrentLength(int cbCurrentLength);
        int GetMaxLength(out int pcbMaxLength);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("c40a00f2-b93a-4d80-ae8c-5a1c634f58e4")]
    interface IMFSample {
        int GetItem([In] ref Guid guidKey, IntPtr pValue);
        int GetItemType([In] ref Guid guidKey, out int pType);
        int CompareItem([In] ref Guid guidKey, IntPtr Value, out bool pbResult);
        int Compare(IMFAttributes pTheirs, int MatchType, out bool pbResult);
        int GetUINT32([In] ref Guid guidKey, out uint punValue);
        int GetUINT64([In] ref Guid guidKey, out ulong punValue);
        int GetDouble([In] ref Guid guidKey, out double pfValue);
        int GetGUID([In] ref Guid guidKey, out Guid pguidValue);
        int GetStringLength([In] ref Guid guidKey, out uint pcchLength);
        int GetString([In] ref Guid guidKey, [Out, MarshalAs(UnmanagedType.LPWStr)] out string pwszValue, uint cchBufSize, IntPtr pcchLength);
        int GetAllocatedString([In] ref Guid guidKey, [MarshalAs(UnmanagedType.LPWStr)] out string ppwszValue, out uint pcchLength);
        int GetBlobSize([In] ref Guid guidKey, out uint pcbBlobSize);
        int GetBlob([In] ref Guid guidKey, [Out, MarshalAs(UnmanagedType.LPArray)] byte[] pBuf, uint cbBufSize, IntPtr pcbBlobSize);
        int GetAllocatedBlob([In] ref Guid guidKey, out IntPtr ppBuf, out uint pcbSize);
        int GetUnknown([In] ref Guid guidKey, [In] ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
        int SetItem([In] ref Guid guidKey, IntPtr Value);
        int DeleteItem([In] ref Guid guidKey);
        int DeleteAllItems();
        int SetUINT32([In] ref Guid guidKey, uint unValue);
        int SetUINT64([In] ref Guid guidKey, ulong unValue);
        int SetDouble([In] ref Guid guidKey, double fValue);
        int SetGUID([In] ref Guid guidKey, [In] ref Guid guidValue);
        int SetString([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.LPWStr)] string wszValue);
        int SetBlob([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] byte[] pBuf, uint cbBufSize);
        int SetUnknown([In] ref Guid guidKey, [In, MarshalAs(UnmanagedType.IUnknown)] object pUnknown);
        int LockStore();
        int UnlockStore();
        int GetCount(out uint pcItems);
        int GetItemByIndex(uint unIndex, out Guid pguidKey, IntPtr pValue);
        int CopyAllItems(IMFAttributes pDest);
        int GetSampleFlags(out uint pdwSampleFlags);
        int SetSampleFlags(uint dwSampleFlags);
        int GetSampleTime(out long phnsSampleTime);
        int SetSampleTime(long hnsSampleTime);
        int GetSampleDuration(out long phnsSampleDuration);
        int SetSampleDuration(long hnsSampleDuration);
        int GetBufferCount(out uint pdwBufferCount);
        int GetBufferByIndex(uint dwIndex, out IMFMediaBuffer ppBuffer);
        int ConvertToContiguousBuffer(out IMFMediaBuffer ppBuffer);
        int AddBuffer(IMFMediaBuffer pBuffer);
        int RemoveBufferByIndex(uint dwIndex);
        int RemoveAllBuffers();
        int GetTotalLength(out uint pcbTotalLength);
        int CopyToBuffer(IMFMediaBuffer pBuffer);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("3137f1cd-fe5e-4805-a5d8-fb477448cb3d")]
    interface IMFSinkWriter {
        int AddStream(IMFMediaType pTargetMediaType, out uint pdwStreamIndex);
        int SetInputMediaType(uint dwStreamIndex, IMFMediaType pInputMediaType, IMFAttributes pEncodingParameters);
        int BeginWriting();
        int WriteSample(uint dwStreamIndex, IMFSample pSample);
        int SendStreamTick(uint dwStreamIndex, long llTimestamp);
        int PlaceMarker(uint dwStreamIndex, IntPtr pvContext);
        int NotifyEndOfSegment(uint dwStreamIndex);
        int Flush(uint dwStreamIndex);
        int Finalize_();
        int GetServiceForStream(uint dwStreamIndex, [In] ref Guid guidService, [In] ref Guid riid, out IntPtr ppvObject);
        int GetStatistics(uint dwStreamIndex, IntPtr pStats);
    }

    static ulong Pack2UInt32(uint hi, uint lo) { return ((ulong)hi << 32) | lo; }

    static bool CaptureBottomUpRgb32(IntPtr hwnd, Bitmap bmp, byte[] dstBottomUp, int width, int height) {
        bool ok;
        using (Graphics g = Graphics.FromImage(bmp)) {
            IntPtr hdc = g.GetHdc();
            ok = PrintWindow(hwnd, hdc, PW_CLIENTONLY | PW_RENDERFULLCONTENT);
            g.ReleaseHdc(hdc);
        }
        BitmapData bd = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try {
            int rowBytes = width * 4;
            for (int y = 0; y < height; y++) {
                IntPtr srcRow = IntPtr.Add(bd.Scan0, (height - 1 - y) * bd.Stride);
                Marshal.Copy(srcRow, dstBottomUp, y * rowBytes, rowBytes);
            }
        } finally {
            bmp.UnlockBits(bd);
        }
        return ok;
    }

    const int TILES_X = 8;
    const int TILES_Y = 6;
    const int SIG_LEN = TILES_X * TILES_Y * 3; // 144 floats across 48 screen tiles

    static void ComputeTileSignature(byte[] buf, int width, int height, float[] sig, out double spatialStd, out double meanLuma) {
        int tileW = width / TILES_X;
        int tileH = height / TILES_Y;
        double lumaSum = 0;
        double lumaSqSum = 0;
        int tileCount = TILES_X * TILES_Y;

        for (int ty = 0; ty < TILES_Y; ty++) {
            int yStart = ty * tileH + 8;
            int yEnd = (ty + 1) * tileH - 8;
            for (int tx = 0; tx < TILES_X; tx++) {
                int xStart = tx * tileW + 8;
                int xEnd = (tx + 1) * tileW - 8;
                long sumB = 0, sumG = 0, sumR = 0;
                int cnt = 0;
                for (int y = yStart; y < yEnd; y += 14) {
                    int rowOff = y * width * 4;
                    for (int x = xStart; x < xEnd; x += 14) {
                        int p = rowOff + x * 4;
                        sumB += buf[p];
                        sumG += buf[p + 1];
                        sumR += buf[p + 2];
                        cnt++;
                    }
                }
                int idx = (ty * TILES_X + tx) * 3;
                float b = cnt > 0 ? (float)sumB / cnt : 0f;
                float g = cnt > 0 ? (float)sumG / cnt : 0f;
                float r = cnt > 0 ? (float)sumR / cnt : 0f;
                sig[idx] = b;
                sig[idx + 1] = g;
                sig[idx + 2] = r;
                double luma = (r + g + b) / 3.0;
                lumaSum += luma;
                lumaSqSum += luma * luma;
            }
        }
        meanLuma = lumaSum / tileCount;
        double variance = Math.Max(0.0, (lumaSqSum / tileCount) - (meanLuma * meanLuma));
        spatialStd = Math.Sqrt(variance);
    }

    static void CompareSignatures(float[] a, float[] b, out double meanDiff, out double maxTileDiff) {
        double total = 0;
        double maxTile = 0;
        int tiles = TILES_X * TILES_Y;
        for (int i = 0; i < tiles; i++) {
            int idx = i * 3;
            double td = (Math.Abs(a[idx] - b[idx]) + Math.Abs(a[idx + 1] - b[idx + 1]) + Math.Abs(a[idx + 2] - b[idx + 2])) / 3.0;
            total += td;
            if (td > maxTile) maxTile = td;
        }
        meanDiff = total / tiles;
        maxTileDiff = maxTile;
    }

    static bool IsVSpike(float[] prev, float[] curr, float[] next) {
        double abMean, abMax, bcMean, bcMax, acMean, acMax;
        CompareSignatures(prev, curr, out abMean, out abMax);
        CompareSignatures(curr, next, out bcMean, out bcMax);
        CompareSignatures(prev, next, out acMean, out acMax);
        if (abMean > 2.0 * acMean + 1.5 && bcMean > 2.0 * acMean + 1.5) return true;

        int tiles = TILES_X * TILES_Y;
        for (int i = 0; i < tiles; i++) {
            int idx = i * 3;
            double dab = (Math.Abs(prev[idx] - curr[idx]) + Math.Abs(prev[idx + 1] - curr[idx + 1]) + Math.Abs(prev[idx + 2] - curr[idx + 2])) / 3.0;
            double dbc = (Math.Abs(curr[idx] - next[idx]) + Math.Abs(curr[idx + 1] - next[idx + 1]) + Math.Abs(curr[idx + 2] - next[idx + 2])) / 3.0;
            double dac = (Math.Abs(prev[idx] - next[idx]) + Math.Abs(prev[idx + 1] - next[idx + 1]) + Math.Abs(prev[idx + 2] - next[idx + 2])) / 3.0;
            if (dab > 2.2 * dac + 6.0 && dbc > 2.2 * dac + 6.0) return true;
        }
        return false;
    }

    static void SaveBottomUpRgb32AsJpeg(byte[] bottomUp, int width, int height, string path, long quality) {
        using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format32bppRgb)) {
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
            try {
                int rowBytes = width * 4;
                for (int y = 0; y < height; y++) {
                    IntPtr dstRow = IntPtr.Add(bd.Scan0, (height - 1 - y) * bd.Stride);
                    Marshal.Copy(bottomUp, y * rowBytes, dstRow, rowBytes);
                }
            } finally {
                bmp.UnlockBits(bd);
            }
            ImageCodecInfo jpgEncoder = null;
            foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders()) {
                if (codec.FormatID == ImageFormat.Jpeg.Guid) { jpgEncoder = codec; break; }
            }
            if (jpgEncoder == null) { bmp.Save(path, ImageFormat.Jpeg); return; }
            using (EncoderParameters ep = new EncoderParameters(1)) {
                ep.Param[0] = new EncoderParameter(Encoder.Quality, quality);
                bmp.Save(path, jpgEncoder, ep);
            }
        }
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length < 3) return 10;
        SetProcessDPIAware();
        string weExe = args[0];
        string projectJson = args[1];
        string outMp4 = args[2];
        string outPoster = args.Length >= 4 ? args[3] : "";

        int width = 1920, height = 1080, fps = 30;
        int outFrames = 135;   // 4.5s seamless loop
        int crossFrames = 21;  // 0.7s cyclic cross-fade seam
        int totalCapture = outFrames + crossFrames;
        long frameDuration = 10000000L / fps;

        string winTitle = "AG_WE_D3D11_" + Process.GetCurrentProcess().Id;
        string weDir = Path.GetDirectoryName(weExe);

        bool alreadyRunning = Process.GetProcessesByName("wallpaper64").Length > 0 || Process.GetProcessesByName("wallpaper32").Length > 0;
        if (!alreadyRunning) {
            Process.Start(new ProcessStartInfo {
                FileName = weExe,
                Arguments = "-silent -nowallpapers",
                UseShellExecute = false,
                WorkingDirectory = weDir
            });
            Thread.Sleep(1100);
        }

        IntPtr hwnd = IntPtr.Zero;
        int mfStarted = MFStartup(MF_VERSION, 0);
        try {
            Process cmdProc = Process.Start(new ProcessStartInfo {
                FileName = weExe,
                Arguments = "-control openWallpaper -file \"" + projectJson + "\" -playInWindow \"" + winTitle + "\" -width " + width + " -height " + height + " -x 0 -y 0 -borderless",
                UseShellExecute = false,
                WorkingDirectory = weDir
            });
            if (cmdProc != null) cmdProc.WaitForExit(4000);

            for (int i = 0; i < 140; i++) {
                hwnd = FindWindow(null, winTitle);
                if (hwnd != IntPtr.Zero) {
                    int ex = GetWindowLong(hwnd, GWL_EXSTYLE);
                    SetWindowLong(hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
                    SetLayeredWindowAttributes(hwnd, 0, 1, LWA_ALPHA);

                    int st = GetWindowLong(hwnd, GWL_STYLE);
                    st &= ~(WS_CAPTION | WS_THICKFRAME | WS_BORDER | WS_DLGFRAME);
                    st |= unchecked((int)WS_POPUP);
                    SetWindowLong(hwnd, GWL_STYLE, st);
                    SetWindowPos(hwnd, new IntPtr(1), 0, 0, width, height, SWP_NOACTIVATE | SWP_FRAMECHANGED);
                    break;
                }
                Thread.Sleep(25);
            }

            if (hwnd == IntPtr.Zero) return 11;

            int cbBuffer = width * height * 4;
            byte[] curBuf = new byte[cbBuffer];
            byte[] retryBuf = new byte[cbBuffer];
            byte[] lastCleanBuf = new byte[cbBuffer];
            float[] curSig = new float[SIG_LEN];
            float[] retrySig = new float[SIG_LEN];
            float[] prevRetrySig = new float[SIG_LEN];
            float[] lastCleanSig = new float[SIG_LEN];

            using (Bitmap capBmp = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
                // Warmup until two consecutive samples confirm a complete post-Present scene buffer
                Thread.Sleep(700);
                bool baselineReady = false;
                float[] warmSigA = new float[SIG_LEN];
                float[] warmSigB = new float[SIG_LEN];
                for (int wTry = 0; wTry < 30; wTry++) {
                    double stdA, lumaA, stdB, lumaB;
                    CaptureBottomUpRgb32(hwnd, capBmp, lastCleanBuf, width, height);
                    ComputeTileSignature(lastCleanBuf, width, height, warmSigA, out stdA, out lumaA);
                    Thread.Sleep(6);
                    CaptureBottomUpRgb32(hwnd, capBmp, curBuf, width, height);
                    ComputeTileSignature(curBuf, width, height, warmSigB, out stdB, out lumaB);
                    double mDiff, tDiff;
                    CompareSignatures(warmSigA, warmSigB, out mDiff, out tDiff);
                    if (lumaB > 5.0 && stdB > 4.0 && mDiff < 3.0 && tDiff < 9.5) {
                        Buffer.BlockCopy(curBuf, 0, lastCleanBuf, 0, cbBuffer);
                        Array.Copy(warmSigB, lastCleanSig, SIG_LEN);
                        baselineReady = true;
                        break;
                    }
                    Thread.Sleep(80);
                }
                if (!baselineReady) {
                    double std0, luma0;
                    CaptureBottomUpRgb32(hwnd, capBmp, lastCleanBuf, width, height);
                    ComputeTileSignature(lastCleanBuf, width, height, lastCleanSig, out std0, out luma0);
                }

                IMFAttributes attrs;
                MFCreateAttributes(out attrs, 1);
                Guid hwKey = MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS;
                attrs.SetUINT32(ref hwKey, 1);

                IMFSinkWriter writer;
                int hr = MFCreateSinkWriterFromURL(outMp4, IntPtr.Zero, attrs, out writer);
                if (hr < 0) return 12;

                IMFMediaType outType;
                MFCreateMediaType(out outType);
                Guid major = MFMediaType_Video, subH264 = MFVideoFormat_H264, subRgb32 = MFVideoFormat_RGB32;
                Guid kMajor = MF_MT_MAJOR_TYPE, kSub = MF_MT_SUBTYPE, kBitrate = MF_MT_AVG_BITRATE, kInter = MF_MT_INTERLACE_MODE, kSize = MF_MT_FRAME_SIZE, kRate = MF_MT_FRAME_RATE, kPar = MF_MT_PIXEL_ASPECT_RATIO;
                outType.SetGUID(ref kMajor, ref major);
                outType.SetGUID(ref kSub, ref subH264);
                outType.SetUINT32(ref kBitrate, 12000000);
                outType.SetUINT32(ref kInter, 2);
                outType.SetUINT64(ref kSize, Pack2UInt32((uint)width, (uint)height));
                outType.SetUINT64(ref kRate, Pack2UInt32((uint)fps, 1));
                outType.SetUINT64(ref kPar, Pack2UInt32(1, 1));

                uint streamIdx;
                hr = writer.AddStream(outType, out streamIdx);
                if (hr < 0) return 13;

                IMFMediaType inType;
                MFCreateMediaType(out inType);
                inType.SetGUID(ref kMajor, ref major);
                inType.SetGUID(ref kSub, ref subRgb32);
                inType.SetUINT32(ref kInter, 2);
                inType.SetUINT64(ref kSize, Pack2UInt32((uint)width, (uint)height));
                inType.SetUINT64(ref kRate, Pack2UInt32((uint)fps, 1));
                inType.SetUINT64(ref kPar, Pack2UInt32(1, 1));

                hr = writer.SetInputMediaType(streamIdx, inType, null);
                if (hr < 0) return 14;
                hr = writer.BeginWriting();
                if (hr < 0) return 15;

                double emaMeanDiff = 1.4;
                double emaMaxTileDiff = 5.0;
                int heldCount = 0;

                byte[][] headFrames = new byte[crossFrames][];
                byte[] slotPrev = null, slotCurr = null;
                float[] sigPrev = null, sigCurr = null;
                int writeErrHr = 0;

                Stopwatch sw = Stopwatch.StartNew();
                double frameIntervalMs = 1000.0 / fps;
                long outIdx = 0;
                bool posterSaved = false;

                Action<int, byte[]> emitCleanedFrame = (frameIndex, buf) => {
                    if (writeErrHr < 0) return;
                    if (frameIndex < crossFrames) {
                        headFrames[frameIndex] = new byte[cbBuffer];
                        Buffer.BlockCopy(buf, 0, headFrames[frameIndex], 0, cbBuffer);
                    } else {
                        if (!posterSaved && !string.IsNullOrEmpty(outPoster)) {
                            posterSaved = true;
                            try { SaveBottomUpRgb32AsJpeg(buf, width, height, outPoster, 92L); } catch {}
                        }
                        if (frameIndex >= outFrames) {
                            int k = frameIndex - outFrames;
                            byte[] head = headFrames[k];
                            if (head != null) {
                                int wHead = ((k + 1) * 256) / (crossFrames + 1);
                                int wTail = 256 - wHead;
                                for (int p = 0; p < cbBuffer; p += 4) {
                                    buf[p] = (byte)((buf[p] * wTail + head[p] * wHead) >> 8);
                                    buf[p + 1] = (byte)((buf[p + 1] * wTail + head[p + 1] * wHead) >> 8);
                                    buf[p + 2] = (byte)((buf[p + 2] * wTail + head[p + 2] * wHead) >> 8);
                                }
                                headFrames[k] = null;
                            }
                        }

                        IMFMediaBuffer mediaBuf;
                        MFCreateMemoryBuffer(cbBuffer, out mediaBuf);
                        IntPtr ptr; int maxL, curL;
                        mediaBuf.Lock(out ptr, out maxL, out curL);
                        Marshal.Copy(buf, 0, ptr, cbBuffer);
                        mediaBuf.Unlock();
                        mediaBuf.SetCurrentLength(cbBuffer);

                        IMFSample sample;
                        MFCreateSample(out sample);
                        sample.AddBuffer(mediaBuf);
                        sample.SetSampleTime(outIdx * frameDuration);
                        sample.SetSampleDuration(frameDuration);
                        outIdx++;

                        int whr = writer.WriteSample(streamIdx, sample);
                        Marshal.ReleaseComObject(sample);
                        Marshal.ReleaseComObject(mediaBuf);
                        if (whr < 0) writeErrHr = whr;
                    }
                };

                for (int t = 0; t < totalCapture; t++) {
                    if (!IsWindow(hwnd)) break;
                    double targetMs = t * frameIntervalMs;
                    double nowMs = sw.Elapsed.TotalMilliseconds;
                    if (targetMs > nowMs + 1.5) {
                        Thread.Sleep((int)(targetMs - nowMs));
                    }

                    double stdCur, lumaCur, mDiff, tDiff;
                    CaptureBottomUpRgb32(hwnd, capBmp, curBuf, width, height);
                    ComputeTileSignature(curBuf, width, height, curSig, out stdCur, out lumaCur);
                    CompareSignatures(curSig, lastCleanSig, out mDiff, out tDiff);

                    double scaleFactor = 1.0 + heldCount * 0.9;
                    double meanThresh = Math.Max(4.5, emaMeanDiff * 2.8) * scaleFactor;
                    double tileThresh = Math.Max(15.0, emaMaxTileDiff * 2.8) * scaleFactor;
                    bool suspect = (stdCur < 3.8) || (mDiff > meanThresh) || (tDiff > tileThresh);

                    if (suspect) {
                        bool recovered = false;
                        for (int r = 0; r < 5; r++) {
                            Thread.Sleep(4);
                            double stdR, lumaR, mR, tR;
                            CaptureBottomUpRgb32(hwnd, capBmp, retryBuf, width, height);
                            ComputeTileSignature(retryBuf, width, height, retrySig, out stdR, out lumaR);
                            if (stdR < 3.8) continue;
                            CompareSignatures(retrySig, lastCleanSig, out mR, out tR);
                            if (mR <= meanThresh && tR <= tileThresh) {
                                Buffer.BlockCopy(retryBuf, 0, curBuf, 0, cbBuffer);
                                Array.Copy(retrySig, curSig, SIG_LEN);
                                mDiff = mR; tDiff = tR;
                                recovered = true;
                                break;
                            }
                        }
                        // Only accept a genuine large scene lighting transition if it persists stably across >=4 consecutive frame ticks (~130ms)
                        if (!recovered && heldCount >= 4 && stdCur >= 4.0) {
                            Thread.Sleep(16);
                            double stdCheck, lumaCheck, rrMean, rrTile;
                            CaptureBottomUpRgb32(hwnd, capBmp, retryBuf, width, height);
                            ComputeTileSignature(retryBuf, width, height, retrySig, out stdCheck, out lumaCheck);
                            CompareSignatures(curSig, retrySig, out rrMean, out rrTile);
                            if (stdCheck >= 4.0 && rrMean < 3.5 && rrTile < 12.0) {
                                Buffer.BlockCopy(retryBuf, 0, curBuf, 0, cbBuffer);
                                Array.Copy(retrySig, curSig, SIG_LEN);
                                recovered = true;
                            }
                        }
                        if (!recovered) {
                            Buffer.BlockCopy(lastCleanBuf, 0, curBuf, 0, cbBuffer);
                            Array.Copy(lastCleanSig, curSig, SIG_LEN);
                            heldCount++;
                            mDiff = 0; tDiff = 0;
                        } else {
                            heldCount = 0;
                        }
                    } else {
                        heldCount = 0;
                    }

                    if (heldCount == 0) {
                        Buffer.BlockCopy(curBuf, 0, lastCleanBuf, 0, cbBuffer);
                        Array.Copy(curSig, lastCleanSig, SIG_LEN);
                        if (mDiff > 0.01 && mDiff < 14.0) {
                            emaMeanDiff = emaMeanDiff * 0.85 + mDiff * 0.15;
                            emaMaxTileDiff = emaMaxTileDiff * 0.85 + tDiff * 0.15;
                        }
                    }

                    byte[] nextBuf = new byte[cbBuffer];
                    Buffer.BlockCopy(curBuf, 0, nextBuf, 0, cbBuffer);
                    float[] nextSig = new float[SIG_LEN];
                    Array.Copy(curSig, nextSig, SIG_LEN);

                    if (slotPrev == null) {
                        slotPrev = nextBuf; sigPrev = nextSig;
                        emitCleanedFrame(0, slotPrev);
                    } else if (slotCurr == null) {
                        slotCurr = nextBuf; sigCurr = nextSig;
                    } else {
                        if (IsVSpike(sigPrev, sigCurr, nextSig)) {
                            for (int p = 0; p < cbBuffer; p += 4) {
                                slotCurr[p] = (byte)((slotPrev[p] + nextBuf[p]) >> 1);
                                slotCurr[p + 1] = (byte)((slotPrev[p + 1] + nextBuf[p + 1]) >> 1);
                                slotCurr[p + 2] = (byte)((slotPrev[p + 2] + nextBuf[p + 2]) >> 1);
                            }
                            Array.Copy(nextSig, sigCurr, SIG_LEN);
                        }
                        emitCleanedFrame(t - 1, slotCurr);
                        slotPrev = slotCurr; sigPrev = sigCurr;
                        slotCurr = nextBuf; sigCurr = nextSig;
                    }
                    if (writeErrHr < 0) return 16;
                }

                if (slotCurr != null) {
                    emitCleanedFrame(totalCapture - 1, slotCurr);
                    if (writeErrHr < 0) return 16;
                }

                writer.Finalize_();
                Marshal.ReleaseComObject(writer);
            }
            return 0;
        } finally {
            if (hwnd != IntPtr.Zero && IsWindow(hwnd)) {
                PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                Thread.Sleep(120);
            }
            if (!alreadyRunning) {
                foreach (var p in Process.GetProcessesByName("wallpaper64")) { try { p.Kill(); p.WaitForExit(1500); } catch {} }
                foreach (var p in Process.GetProcessesByName("wallpaper32")) { try { p.Kill(); p.WaitForExit(1500); } catch {} }
            }
            if (mfStarted >= 0) MFShutdown();
        }
    }
}
`;

function ensureD3D11RecorderExe() {
  const csc = findCscExe();
  if (!csc) return null;
  const cacheDir = getWeCacheDir();
  fs.mkdirSync(cacheDir, { recursive: true });
  const hash = crypto.createHash('sha1').update(D3D11_RECORDER_CS_SOURCE).digest('hex').slice(0, 10);
  const exePath = path.join(cacheDir, `we_d3d11_recorder_${hash}.exe`);
  if (fs.existsSync(exePath)) return exePath;

  const csPath = path.join(cacheDir, `we_d3d11_recorder_${hash}_${process.pid}.cs`);
  const tmpExe = path.join(cacheDir, `we_d3d11_recorder_${hash}_${process.pid}.exe`);
  try {
    fs.writeFileSync(csPath, D3D11_RECORDER_CS_SOURCE, 'utf8');
    execFileSync(csc, ['/nologo', '/optimize+', '/target:exe', '/r:System.Drawing.dll', `/out:${tmpExe}`, csPath], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 20000
    });
    if (fs.existsSync(tmpExe)) {
      try {
        fs.renameSync(tmpExe, exePath);
      } catch (_) {
        if (!fs.existsSync(exePath)) fs.copyFileSync(tmpExe, exePath);
        try { fs.unlinkSync(tmpExe); } catch (_) {}
      }
      return exePath;
    }
  } catch (_) {
  } finally {
    try { if (fs.existsSync(csPath)) fs.unlinkSync(csPath); } catch (_) {}
  }
  return null;
}

const INTERACTIVE_EFFECT_RE = /cursorripple|follow_cursor|cursor_follow|mouse_follow|mouseripple|depthparallax/i;
const CURSOR_PARTICLE_NAME_RE = /mouse\s*trail|on\s*cursor|跟随鼠标|鼠标拖尾/i;
const CURSOR_SCRIPT_RE = /cursorClick|cursorDown|cursorUp|cursorMove|cursorEnter|cursorLeave|cursorWorldPosition|cursorScreenPosition/i;
const INTERACTIVE_PROP_RE = /parallax|镜头视差|鼠标影响|mouse\s*impact|音频响应|audio\s*response/i;

function sanitizeSceneJsonForAmbientVideo(sceneObj, readEntryText) {
  if (!sceneObj || typeof sceneObj !== 'object') return sceneObj;
  if (sceneObj.general && typeof sceneObj.general === 'object') {
    sceneObj.general.cameraparallax = false;
    sceneObj.general.cameraparallaxamount = 0;
    sceneObj.general.cameraparallaxmouseinfluence = 0;
  }
  const orthoW = (sceneObj.general && sceneObj.general.orthogonalprojection && sceneObj.general.orthogonalprojection.width) || 1920;
  const orthoH = (sceneObj.general && sceneObj.general.orthogonalprojection && sceneObj.general.orthogonalprojection.height) || 1080;

  for (const obj of (sceneObj.objects || [])) {
    if (!obj || typeof obj !== 'object') continue;
    if (obj.parallaxDepth !== undefined) {
      obj.parallaxDepth = '0.00000 0.00000';
    }
    if (obj.sound) {
      obj.volume = 0;
      obj.startsilent = true;
    }
    if (Array.isArray(obj.effects)) {
      for (const ef of obj.effects) {
        if (ef && INTERACTIVE_EFFECT_RE.test(ef.file || '')) {
          ef.visible = false;
        }
      }
    }
    if (obj.particle) {
      let isPointerLocked = CURSOR_PARTICLE_NAME_RE.test(`${obj.name || ''} ${obj.particle}`);
      if (!isPointerLocked && typeof readEntryText === 'function') {
        try {
          const pTxt = readEntryText(obj.particle);
          if (pTxt) {
            const pJson = JSON.parse(pTxt);
            if (Array.isArray(pJson.controlpoint) && pJson.controlpoint.some(cp => ((cp.flags | 0) & 1) !== 0)) {
              isPointerLocked = true;
            }
          }
        } catch (_) {}
      }
      if (isPointerLocked) {
        obj.visible = false;
      }
    }

    const sanitizeScripts = (node) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.script === 'string' && CURSOR_SCRIPT_RE.test(node.script)) {
        if (!/\bfunction\s+update\s*\(/.test(node.script)) {
          delete node.script;
          delete node.scriptproperties;
        } else {
          node.script = node.script
            .replace(/input\.cursorWorldPosition/g, `({ x: ${orthoW / 2}, y: ${orthoH / 2}, z: 0 })`)
            .replace(/input\.cursorScreenPosition/g, '({ x: 0.5, y: 0.5 })')
            .replace(/input\.cursorLeftDown/g, 'false');
        }
      }
      for (const k of Object.keys(node)) {
        if (typeof node[k] === 'object') sanitizeScripts(node[k]);
      }
    };
    sanitizeScripts(obj);
  }
  return sceneObj;
}

function buildSanitizedScenePkg(srcPkgPath, dstPkgPath, declaredSceneFile = 'scene.json') {
  const buf = fs.readFileSync(srcPkgPath);
  let off = 0;
  const mLen = buf.readUInt32LE(off); off += 4;
  if (mLen <= 0 || mLen > 32) {
    fs.copyFileSync(srcPkgPath, dstPkgPath);
    return false;
  }
  const magicBuf = buf.subarray(off, off + mLen); off += mLen;
  if (!magicBuf.toString('ascii').startsWith('PKGV')) {
    fs.copyFileSync(srcPkgPath, dstPkgPath);
    return false;
  }
  const count = buf.readUInt32LE(off); off += 4;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const nLen = buf.readUInt32LE(off); off += 4;
    const name = buf.toString('utf8', off, off + nLen); off += nLen;
    const eOff = buf.readUInt32LE(off); off += 4;
    const eSz = buf.readUInt32LE(off); off += 4;
    entries.push({ name, eOff, eSz });
  }
  const base = off;
  const readEntryText = (n) => {
    const e = entries.find(x => x.name.toLowerCase() === String(n || '').toLowerCase());
    return e ? buf.toString('utf8', base + e.eOff, base + e.eOff + e.eSz) : null;
  };

  const targetName = String(declaredSceneFile || 'scene.json').toLowerCase();
  const scEnt = entries.find(x => x.name.toLowerCase() === targetName) || entries.find(x => x.name.toLowerCase() === 'scene.json');
  if (!scEnt) {
    fs.copyFileSync(srcPkgPath, dstPkgPath);
    return false;
  }

  let sc;
  try {
    sc = JSON.parse(buf.toString('utf8', base + scEnt.eOff, base + scEnt.eOff + scEnt.eSz));
  } catch (_) {
    fs.copyFileSync(srcPkgPath, dstPkgPath);
    return false;
  }

  sanitizeSceneJsonForAmbientVideo(sc, readEntryText);
  const newSceneBuf = Buffer.from(JSON.stringify(sc), 'utf8');

  const headerChunks = [];
  const hHead = Buffer.alloc(4 + magicBuf.length + 4);
  hHead.writeUInt32LE(magicBuf.length, 0);
  magicBuf.copy(hHead, 4);
  hHead.writeUInt32LE(entries.length, 4 + magicBuf.length);
  headerChunks.push(hHead);

  let curDataOff = 0;
  const payloads = [];
  for (const e of entries) {
    const dataSlice = (e === scEnt) ? newSceneBuf : buf.subarray(base + e.eOff, base + e.eOff + e.eSz);
    const nBuf = Buffer.from(e.name, 'utf8');
    const rec = Buffer.alloc(4 + nBuf.length + 8);
    rec.writeUInt32LE(nBuf.length, 0);
    nBuf.copy(rec, 4);
    rec.writeUInt32LE(curDataOff, 4 + nBuf.length);
    rec.writeUInt32LE(dataSlice.length, 8 + nBuf.length);
    headerChunks.push(rec);
    payloads.push(dataSlice);
    curDataOff += dataSlice.length;
  }

  const outFd = fs.openSync(dstPkgPath, 'w');
  try {
    fs.writeSync(outFd, Buffer.concat(headerChunks));
    for (const p of payloads) {
      fs.writeSync(outFd, p);
    }
  } finally {
    fs.closeSync(outFd);
  }
  return true;
}

function stageSanitizedSceneProject(itemFolder, stageDir) {
  fs.mkdirSync(stageDir, { recursive: true });
  const origPjPath = path.join(itemFolder, 'project.json');
  const pj = JSON.parse(fs.readFileSync(origPjPath, 'utf8'));
  const declaredFile = pj.file || 'scene.json';

  for (const ent of fs.readdirSync(itemFolder, { withFileTypes: true })) {
    const low = ent.name.toLowerCase();
    if (low === 'project.json') continue;
    const src = path.join(itemFolder, ent.name);
    const dst = path.join(stageDir, ent.name);
    if (ent.isDirectory()) {
      try {
        fs.symlinkSync(src, dst, 'junction');
      } catch (_) {
        fs.cpSync(src, dst, { recursive: true });
      }
    } else if (ent.isFile()) {
      if (low.endsWith('.pkg')) {
        buildSanitizedScenePkg(src, dst, declaredFile);
      } else if (low === declaredFile.toLowerCase() && low.endsWith('.json')) {
        try {
          const sc = JSON.parse(fs.readFileSync(src, 'utf8'));
          sanitizeSceneJsonForAmbientVideo(sc, (rel) => {
            const p = path.join(itemFolder, rel);
            return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
          });
          fs.writeFileSync(dst, JSON.stringify(sc), 'utf8');
        } catch (_) {
          fs.copyFileSync(src, dst);
        }
      } else {
        try { fs.linkSync(src, dst); } catch (_) { fs.copyFileSync(src, dst); }
      }
    }
  }

  if (pj.general && typeof pj.general === 'object') {
    pj.general.supportsaudioprocessing = false;
    if (pj.general.properties && typeof pj.general.properties === 'object') {
      for (const [k, prop] of Object.entries(pj.general.properties)) {
        if (prop && typeof prop === 'object' && INTERACTIVE_PROP_RE.test(`${k} ${prop.text || ''}`)) {
          if (prop.type === 'bool') {
            prop.value = false;
          } else if (
            prop.type === 'slider' &&
            (prop.min === undefined || Number(prop.min) <= 0) &&
            (prop.max === undefined || Number(prop.max) >= 0)
          ) {
            prop.value = 0;
          }
        }
      }
    }
  }

  const stagedPjPath = path.join(stageDir, 'project.json');
  fs.writeFileSync(stagedPjPath, JSON.stringify(pj), 'utf8');
  return stagedPjPath;
}

function removeStageDirSafe(stageDir) {
  if (!stageDir) return;
  try {
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    }
  } catch (_) {}
}

function recordSceneViaWallpaperEngineAsync(plan, targetMp4Path, options = {}) {
  const isPreview = options.mode === 'preview';
  const recorderExe = ensureD3D11RecorderExe();
  if (!recorderExe || !plan.weExe || !fs.existsSync(plan.weExe)) {
    return Promise.reject(new Error('Wallpaper Engine 原生渲染器不可用'));
  }
  const origProjectJson = path.join(plan.itemFolder, 'project.json');
  if (!fs.existsSync(origProjectJson)) {
    return Promise.reject(new Error('未找到场景壁纸 project.json'));
  }

  const dir = path.dirname(targetMp4Path);
  fs.mkdirSync(dir, { recursive: true });
  const tmpMp4 = `${targetMp4Path}.tmp.${process.pid}.${Date.now()}.mp4`;
  const posterPath = targetMp4Path.replace(/\.mp4$/i, '_poster.jpg');
  const normKey = normalizeCacheKey(targetMp4Path);

  let stageDir = null;
  let recordProjectJson = origProjectJson;
  try {
    stageDir = path.join(dir, `.stage_${plan.itemId || 'scene'}_${process.pid}_${Date.now()}`);
    recordProjectJson = stageSanitizedSceneProject(plan.itemFolder, stageDir);
  } catch (_) {
    removeStageDirSafe(stageDir);
    stageDir = null;
    recordProjectJson = origProjectJson;
  }

  // Latest-wins preview cancellation: supersede stale preview recording immediately
  if (isPreview && _activePreviewRecorderChild && _activePreviewKey && _activePreviewKey !== normKey) {
    try {
      _activePreviewRecorderChild.kill();
    } catch (_) {}
    _activePreviewRecorderChild = null;
    _activePreviewKey = '';
  }

  return new Promise((resolve, reject) => {
    const child = spawn(recorderExe, [plan.weExe, recordProjectJson, tmpMp4, posterPath], {
      windowsHide: true,
      stdio: 'ignore'
    });

    if (isPreview) {
      _activePreviewRecorderChild = child;
      _activePreviewKey = normKey;
    }

    const timeoutTimer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
    }, 35000);

    child.on('error', (err) => {
      clearTimeout(timeoutTimer);
      if (_activePreviewRecorderChild === child) {
        _activePreviewRecorderChild = null;
        _activePreviewKey = '';
      }
      removeStageDirSafe(stageDir);
      try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch (_) {}
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timeoutTimer);
      if (_activePreviewRecorderChild === child) {
        _activePreviewRecorderChild = null;
        _activePreviewKey = '';
      }
      removeStageDirSafe(stageDir);
      if (code === 0 && fs.existsSync(tmpMp4) && fs.statSync(tmpMp4).size > 8192) {
        ensureMp4FaststartFile(tmpMp4);
        try {
          fs.renameSync(tmpMp4, targetMp4Path);
        } catch (_) {
          fs.copyFileSync(tmpMp4, targetMp4Path);
          try { fs.unlinkSync(tmpMp4); } catch (_) {}
        }
        pruneWeCache(45);
        resolve(targetMp4Path);
      } else {
        try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch (_) {}
        reject(new Error(`动态场景转录未完成 (code=${code})`));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Fast Image Header Dimension Reader (PNG / JPEG / GIF / WEBP / BMP)
// ---------------------------------------------------------------------------

function readImageDimensionsFromBuffer(buf) {
  if (!buf || buf.length < 16) return null;

  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
    }
    return null;
  }

  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), format: 'gif' };
  }

  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    return {
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
      format: 'bmp'
    };
  }

  if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
        format: 'webp'
      };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return { width, height, format: 'webp' };
    }
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return { width, height, format: 'webp' };
    }
  }

  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off++;
        continue;
      }
      while (off < buf.length && buf[off] === 0xff) off++;
      if (off >= buf.length) break;
      const marker = buf[off++];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (off + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(off);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && off + 7 <= buf.length) {
        const height = buf.readUInt16BE(off + 3);
        const width = buf.readUInt16BE(off + 5);
        return { width, height, format: 'jpg' };
      }
      off += segLen;
    }
  }

  return null;
}

function readImageDimensionsFromFile(filePath) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 16) return null;
    const readLen = Math.min(st.size, 65536);
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, readLen, 0);
    return readImageDimensionsFromBuffer(buf);
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

// ---------------------------------------------------------------------------
// 4. PKGV Archive & TEXV0005 Parser + Pure-JS LZ4 / S3TC / RGBA Decoders
// ---------------------------------------------------------------------------

function readCString(buf, off, maxLen = 64) {
  let end = off;
  const limit = Math.min(buf.length, off + maxLen);
  while (end < limit && buf[end] !== 0) end++;
  return { str: buf.toString('utf8', off, end), next: end + 1 };
}

function readPkgIndex(pkgPath) {
  const st = fs.statSync(pkgPath);
  const fd = fs.openSync(pkgPath, 'r');
  try {
    let bufSize = Math.min(st.size, 262144);
    let hBuf = Buffer.alloc(bufSize);
    fs.readSync(fd, hBuf, 0, bufSize, 0);

    let off = 0;
    const mLen = hBuf.readUInt32LE(off);
    off += 4;
    if (mLen > 32 || off + mLen + 4 > hBuf.length) {
      throw new Error('Invalid PKGV header');
    }
    const magic = hBuf.toString('utf8', off, off + mLen);
    if (!magic.startsWith('PKGV')) {
      throw new Error('Unsupported PKG magic: ' + magic);
    }
    off += mLen;
    const count = hBuf.readUInt32LE(off);
    off += 4;
    if (count > 50000) throw new Error('Unreasonable PKG entry count: ' + count);

    const entries = [];
    const byName = new Map();
    for (let i = 0; i < count; i++) {
      if (off + 520 > hBuf.length && hBuf.length < st.size) {
        bufSize = Math.min(st.size, hBuf.length * 4);
        hBuf = Buffer.alloc(bufSize);
        fs.readSync(fd, hBuf, 0, bufSize, 0);
      }
      const nLen = hBuf.readUInt32LE(off);
      off += 4;
      const name = hBuf.toString('utf8', off, off + nLen).replace(/\\/g, '/');
      off += nLen;
      const eOff = hBuf.readUInt32LE(off);
      const eSize = hBuf.readUInt32LE(off + 4);
      off += 8;
      const entry = { name, eOff, eSize };
      entries.push(entry);
      byName.set(name.toLowerCase(), entry);
    }
    return { magic, dataStart: off, entries, byName, pkgSize: st.size, pkgMtimeMs: st.mtimeMs || 0 };
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

function readPkgEntryBuffer(fd, pkgIndex, entry, maxBytes = null) {
  const len = maxBytes ? Math.min(entry.eSize, maxBytes) : entry.eSize;
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, pkgIndex.dataStart + entry.eOff);
  return buf;
}

function parseTexHeader(buf) {
  if (!buf || buf.length < 64) return null;
  let off = 0;
  const v1 = readCString(buf, off, 16);
  if (!v1.str.startsWith('TEXV')) return null;
  off = v1.next;
  const v2 = readCString(buf, off, 16);
  if (!v2.str.startsWith('TEXI')) return null;
  off = v2.next;

  const format = buf.readInt32LE(off); off += 4;
  const flags = buf.readInt32LE(off); off += 4;
  const texW = buf.readInt32LE(off); off += 4;
  const texH = buf.readInt32LE(off); off += 4;
  const imgW = buf.readInt32LE(off); off += 4;
  const imgH = buf.readInt32LE(off); off += 4;
  off += 4;

  const texb = readCString(buf, off, 16);
  if (!texb.str.startsWith('TEXB')) return null;
  off = texb.next;

  const imgCount = buf.readInt32LE(off); off += 4;
  let fif = -1;
  let isVideoMp4 = 0;
  if (texb.str === 'TEXB0003') {
    fif = buf.readInt32LE(off); off += 4;
  } else if (texb.str === 'TEXB0004') {
    fif = buf.readInt32LE(off); off += 4;
    isVideoMp4 = buf.readInt32LE(off); off += 4;
  }

  const mipCount = buf.readInt32LE(off); off += 4;
  if (mipCount < 1) return null;
  const mipW = buf.readInt32LE(off); off += 4;
  const mipH = buf.readInt32LE(off); off += 4;

  let lz4 = 0;
  let decompSize = 0;
  if (texb.str !== 'TEXB0001') {
    lz4 = buf.readInt32LE(off); off += 4;
    decompSize = buf.readInt32LE(off); off += 4;
  }
  const byteCount = buf.readInt32LE(off); off += 4;
  const sig = buf.slice(off, Math.min(buf.length, off + 16));

  let payloadKind = 'raw';
  if (sig.length >= 8) {
    if (sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47) payloadKind = 'png';
    else if (sig[0] === 0xff && sig[1] === 0xd8 && sig[2] === 0xff) payloadKind = 'jpg';
    else if (sig.slice(4, 8).toString('ascii') === 'ftyp' || isVideoMp4 === 1 || fif === 35) payloadKind = 'mp4';
    else if (sig.slice(0, 4).toString('ascii') === 'GIF8') payloadKind = 'gif';
    else if (sig.slice(0, 4).toString('ascii') === 'RIFF' && sig.length >= 12 && sig.slice(8, 12).toString('ascii') === 'WEBP') payloadKind = 'webp';
  }

  return {
    texv: v1.str,
    texb: texb.str,
    format,
    flags,
    texW,
    texH,
    imgW: imgW > 0 ? imgW : texW,
    imgH: imgH > 0 ? imgH : texH,
    imgCount,
    fif,
    isVideoMp4,
    mipCount,
    mipW: mipW > 0 ? mipW : texW,
    mipH: mipH > 0 ? mipH : texH,
    lz4,
    decompSize,
    byteCount,
    dataOff: off,
    payloadKind
  };
}

function lz4DecompressBlock(src, decompSize) {
  const dst = Buffer.alloc(decompSize);
  let s = 0;
  let d = 0;
  while (s < src.length && d < decompSize) {
    const token = src[s++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b;
      do {
        b = src[s++];
        litLen += b;
      } while (b === 255 && s < src.length);
    }
    if (litLen > 0) {
      const copyLen = Math.min(litLen, src.length - s, decompSize - d);
      src.copy(dst, d, s, s + copyLen);
      s += litLen;
      d += copyLen;
    }
    if (s >= src.length || d >= decompSize) break;

    const offset = src[s] | (src[s + 1] << 8);
    s += 2;
    if (offset <= 0 || offset > d) {
      throw new Error(`Corrupt LZ4 block offset ${offset} at pos ${d}`);
    }
    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b;
      do {
        b = src[s++];
        matchLen += b;
      } while (b === 255 && s < src.length);
    }
    let mPos = d - offset;
    const mEnd = Math.min(d + matchLen, decompSize);
    while (d < mEnd) {
      dst[d++] = dst[mPos++];
    }
  }
  return dst;
}

function unpack565(c) {
  const r5 = (c >>> 11) & 31;
  const g6 = (c >>> 5) & 63;
  const b5 = c & 31;
  return [
    (r5 << 3) | (r5 >>> 2),
    (g6 << 2) | (g6 >>> 4),
    (b5 << 3) | (b5 >>> 2)
  ];
}

function decodeDxtColorBlock(src, off, isDxt1, colorsOut) {
  const c0 = src.readUInt16LE(off);
  const c1 = src.readUInt16LE(off + 2);
  const [r0, g0, b0] = unpack565(c0);
  const [r1, g1, b1] = unpack565(c1);

  colorsOut[0] = r0; colorsOut[1] = g0; colorsOut[2] = b0; colorsOut[3] = 255;
  colorsOut[4] = r1; colorsOut[5] = g1; colorsOut[6] = b1; colorsOut[7] = 255;

  if (!isDxt1 || c0 > c1) {
    colorsOut[8] = ((2 * r0 + r1 + 1) / 3) | 0;
    colorsOut[9] = ((2 * g0 + g1 + 1) / 3) | 0;
    colorsOut[10] = ((2 * b0 + b1 + 1) / 3) | 0;
    colorsOut[11] = 255;

    colorsOut[12] = ((r0 + 2 * r1 + 1) / 3) | 0;
    colorsOut[13] = ((g0 + 2 * g1 + 1) / 3) | 0;
    colorsOut[14] = ((b0 + 2 * b1 + 1) / 3) | 0;
    colorsOut[15] = 255;
  } else {
    colorsOut[8] = ((r0 + r1) >> 1);
    colorsOut[9] = ((g0 + g1) >> 1);
    colorsOut[10] = ((b0 + b1) >> 1);
    colorsOut[11] = 255;

    colorsOut[12] = 0;
    colorsOut[13] = 0;
    colorsOut[14] = 0;
    colorsOut[15] = 0;
  }
  return src.readUInt32LE(off + 4);
}

function decodeTexRawToRgba(header, rawPayload) {
  const mipW = header.mipW;
  const mipH = header.mipH;
  const outW = Math.min(header.imgW || mipW, mipW);
  const outH = Math.min(header.imgH || mipH, mipH);

  const data = header.lz4 === 1
    ? lz4DecompressBlock(rawPayload, header.decompSize)
    : rawPayload;

  const out = Buffer.alloc(outW * outH * 4);
  const fmt = header.format;

  if (fmt === 0) {
    for (let y = 0; y < outH; y++) {
      const srcRow = y * mipW * 4;
      const dstRow = y * outW * 4;
      data.copy(out, dstRow, srcRow, srcRow + outW * 4);
    }
    return { width: outW, height: outH, rgba: out };
  }

  if (fmt === 8) {
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const s = (y * mipW + x) * 2;
        const d = (y * outW + x) * 4;
        const v = data[s];
        const a = data[s + 1];
        out[d] = v; out[d + 1] = v; out[d + 2] = v; out[d + 3] = a;
      }
    }
    return { width: outW, height: outH, rgba: out };
  }

  if (fmt === 9) {
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const v = data[y * mipW + x];
        const d = (y * outW + x) * 4;
        out[d] = v; out[d + 1] = v; out[d + 2] = v; out[d + 3] = 255;
      }
    }
    return { width: outW, height: outH, rgba: out };
  }

  if (fmt === 4 || fmt === 6 || fmt === 7) {
    const blocksX = Math.ceil(mipW / 4);
    const blocksY = Math.ceil(mipH / 4);
    const blockBytes = fmt === 7 ? 8 : 16;
    const colors = new Uint8Array(16);
    const alphas = new Uint8Array(16);
    const alphaLut = new Uint8Array(8);

    for (let by = 0; by < blocksY; by++) {
      const pyBase = by * 4;
      if (pyBase >= outH) break;
      for (let bx = 0; bx < blocksX; bx++) {
        const pxBase = bx * 4;
        const bOff = (by * blocksX + bx) * blockBytes;
        if (pxBase >= outW || bOff + blockBytes > data.length) continue;

        let colorOff = bOff;
        if (fmt === 4) {
          const a0 = data[bOff];
          const a1 = data[bOff + 1];
          alphaLut[0] = a0;
          alphaLut[1] = a1;
          if (a0 > a1) {
            alphaLut[2] = ((6 * a0 + 1 * a1 + 3) / 7) | 0;
            alphaLut[3] = ((5 * a0 + 2 * a1 + 3) / 7) | 0;
            alphaLut[4] = ((4 * a0 + 3 * a1 + 3) / 7) | 0;
            alphaLut[5] = ((3 * a0 + 4 * a1 + 3) / 7) | 0;
            alphaLut[6] = ((2 * a0 + 5 * a1 + 3) / 7) | 0;
            alphaLut[7] = ((1 * a0 + 6 * a1 + 3) / 7) | 0;
          } else {
            alphaLut[2] = ((4 * a0 + 1 * a1 + 2) / 5) | 0;
            alphaLut[3] = ((3 * a0 + 2 * a1 + 2) / 5) | 0;
            alphaLut[4] = ((2 * a0 + 3 * a1 + 2) / 5) | 0;
            alphaLut[5] = ((1 * a0 + 4 * a1 + 2) / 5) | 0;
            alphaLut[6] = 0;
            alphaLut[7] = 255;
          }
          const bits0 = data[bOff + 2] | (data[bOff + 3] << 8) | (data[bOff + 4] << 16);
          const bits1 = data[bOff + 5] | (data[bOff + 6] << 8) | (data[bOff + 7] << 16);
          for (let i = 0; i < 8; i++) {
            alphas[i] = alphaLut[(bits0 >>> (i * 3)) & 7];
            alphas[i + 8] = alphaLut[(bits1 >>> (i * 3)) & 7];
          }
          colorOff = bOff + 8;
        } else if (fmt === 6) {
          for (let i = 0; i < 8; i++) {
            const byte = data[bOff + i];
            const lo = byte & 0x0f;
            const hi = byte >>> 4;
            alphas[i * 2] = (lo << 4) | lo;
            alphas[i * 2 + 1] = (hi << 4) | hi;
          }
          colorOff = bOff + 8;
        }

        const indices = decodeDxtColorBlock(data, colorOff, fmt === 7, colors);
        for (let py = 0; py < 4; py++) {
          const y = pyBase + py;
          if (y >= outH) break;
          for (let px = 0; px < 4; px++) {
            const x = pxBase + px;
            if (x >= outW) break;
            const pIdx = py * 4 + px;
            const cIdx = ((indices >>> (pIdx * 2)) & 3) * 4;
            const dst = (y * outW + x) * 4;
            out[dst] = colors[cIdx];
            out[dst + 1] = colors[cIdx + 1];
            out[dst + 2] = colors[cIdx + 2];
            out[dst + 3] = fmt === 7 ? colors[cIdx + 3] : alphas[pIdx];
          }
        }
      }
    }
    return { width: outW, height: outH, rgba: out };
  }

  throw new Error(`Unsupported Wallpaper Engine TEX format=${fmt}`);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcIn = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcIn), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const dstOff = y * stride;
    raw[dstOff] = 0;
    rgba.copy(raw, dstOff + 1, y * rowBytes, (y + 1) * rowBytes);
  }
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

function decodePngToRgba(buf) {
  if (!buf || buf.length < 33 || buf.slice(0, 4).toString('hex') !== '89504e47') {
    return null;
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];

  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = Math.min(buf.length, dataStart + len);
    const data = buf.slice(dataStart, dataEnd);
    off += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (bitDepth !== 8 || !width || !height) return null;

  const channelsMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsMap[colorType];
  if (!bpp) return null;

  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * bpp;
  const stride = rowBytes + 1;
  const rgba = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(rowBytes);
  const curRow = Buffer.alloc(rowBytes);

  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * stride];
    const srcOff = y * stride + 1;
    for (let i = 0; i < rowBytes; i++) {
      const xByte = inflated[srcOff + i];
      const left = i >= bpp ? curRow[i - bpp] : 0;
      const up = prevRow[i];
      const upLeft = i >= bpp ? prevRow[i - bpp] : 0;
      let val = xByte;
      if (filter === 1) val = (xByte + left) & 0xff;
      else if (filter === 2) val = (xByte + up) & 0xff;
      else if (filter === 3) val = (xByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (xByte + paeth(left, up, upLeft)) & 0xff;
      curRow[i] = val;
    }
    curRow.copy(prevRow);

    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      if (colorType === 6) {
        const s = x * 4;
        rgba[dst] = curRow[s];
        rgba[dst + 1] = curRow[s + 1];
        rgba[dst + 2] = curRow[s + 2];
        rgba[dst + 3] = curRow[s + 3];
      } else if (colorType === 2) {
        const s = x * 3;
        rgba[dst] = curRow[s];
        rgba[dst + 1] = curRow[s + 1];
        rgba[dst + 2] = curRow[s + 2];
        rgba[dst + 3] = 255;
      } else if (colorType === 4) {
        const s = x * 2;
        rgba[dst] = curRow[s];
        rgba[dst + 1] = curRow[s];
        rgba[dst + 2] = curRow[s];
        rgba[dst + 3] = curRow[s + 1];
      } else if (colorType === 0) {
        const v = curRow[x];
        rgba[dst] = v; rgba[dst + 1] = v; rgba[dst + 2] = v; rgba[dst + 3] = 255;
      } else if (colorType === 3 && palette) {
        const idx = curRow[x];
        const pOff = idx * 3;
        rgba[dst] = palette[pOff] || 0;
        rgba[dst + 1] = palette[pOff + 1] || 0;
        rgba[dst + 2] = palette[pOff + 2] || 0;
        rgba[dst + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// 5. Fallback 2D Multi-Layer Scene Compositor (Async GDI+ & Pure-JS)
// ---------------------------------------------------------------------------

function parseMdlAttachments(mdlBuf) {
  const result = new Map();
  if (!mdlBuf || mdlBuf.length < 32) return result;

  try {
    const bones = [];
    const mdlsIdx = mdlBuf.indexOf(Buffer.from('MDLS000'));
    if (mdlsIdx >= 0) {
      const ver = readCString(mdlBuf, mdlsIdx, 16);
      let off = ver.next + 4;
      const boneCount = mdlBuf.readUInt32LE(off); off += 4;
      for (let i = 0; i < boneCount && i < 256 && off + 80 <= mdlBuf.length; i++) {
        const bName = readCString(mdlBuf, off, 128);
        off = bName.next;
        off += 4;
        const parentIdx = mdlBuf.readInt32LE(off); off += 4;
        const matBytes = mdlBuf.readUInt32LE(off); off += 4;
        let tx = 0, ty = 0;
        if (matBytes >= 64 && off + 64 <= mdlBuf.length) {
          tx = mdlBuf.readFloatLE(off + 48);
          ty = mdlBuf.readFloatLE(off + 52);
        }
        off += matBytes;
        const cJson = readCString(mdlBuf, off, 4096);
        off = cJson.next;
        if (parentIdx >= 0 && parentIdx < bones.length) {
          tx += bones[parentIdx].tx;
          ty += bones[parentIdx].ty;
        }
        bones.push({ tx, ty });
      }
    }

    const mdatIdx = mdlBuf.indexOf(Buffer.from('MDAT000'));
    if (mdatIdx >= 0) {
      const ver = readCString(mdlBuf, mdatIdx, 16);
      let off = ver.next + 4;
      const attCount = mdlBuf.readUInt16LE(off); off += 2;
      for (let i = 0; i < attCount && i < 128 && off + 68 <= mdlBuf.length; i++) {
        const boneIdx = mdlBuf.readUInt16LE(off); off += 2;
        const aName = readCString(mdlBuf, off, 128);
        off = aName.next;
        let tx = mdlBuf.readFloatLE(off + 48);
        let ty = mdlBuf.readFloatLE(off + 52);
        off += 64;
        if (boneIdx < bones.length) {
          tx += bones[boneIdx].tx;
          ty += bones[boneIdx].ty;
        }
        result.set(aName.str, { x: tx, y: ty });
      }
    }
  } catch (_) {}

  return result;
}

function parseVec(val, def = [0, 0, 0]) {
  if (val === undefined || val === null) return def;
  if (typeof val === 'object' && val.value !== undefined) val = val.value;
  if (typeof val === 'number') return [val, val, val];
  if (typeof val === 'string') {
    const parts = val.trim().split(/\s+/).map(Number);
    if (parts.length >= 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
      return [parts[0], parts[1], parts[2] || 0];
    }
  }
  return def;
}

function parseScalar(val, userProps, def = 1) {
  if (val === undefined || val === null) return def;
  if (typeof val === 'number') return val;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'object') {
    if (typeof val.user === 'string' && userProps && userProps[val.user] !== undefined) {
      return userProps[val.user];
    }
    if (val.user && typeof val.user === 'object' && val.user.name && userProps && userProps[val.user.name] !== undefined) {
      return String(userProps[val.user.name]) === String(val.user.condition);
    }
    if (val.value !== undefined) return val.value;
  }
  return def;
}

function extractUserPropertyDefaults(projectData) {
  const map = {};
  const props = projectData && projectData.general && projectData.general.properties;
  if (props && typeof props === 'object') {
    for (const [k, v] of Object.entries(props)) {
      if (v && typeof v === 'object' && v.value !== undefined) {
        map[k] = v.value;
      }
    }
  }
  return map;
}

function analyzeSceneLayers(fd, pkgIndex, projectData) {
  const sjEntry = pkgIndex.byName.get('scene.json');
  if (!sjEntry) return null;

  let scene;
  try {
    scene = JSON.parse(readPkgEntryBuffer(fd, pkgIndex, sjEntry).toString('utf8'));
  } catch (_) {
    return null;
  }

  const objects = Array.isArray(scene.objects) ? scene.objects : [];
  if (objects.length === 0) return null;

  const userProps = extractUserPropertyDefaults(projectData);
  const ortho = (scene.general && scene.general.orthogonalprojection) || {};
  const orthoW = Number(ortho.width) || 3840;
  const orthoH = Number(ortho.height) || 2160;

  const objById = new Map();
  for (const o of objects) {
    if (o && o.id !== undefined) objById.set(o.id, o);
  }

  const visMemo = new Map();
  function isVisible(o, visited = new Set()) {
    if (!o) return false;
    if (o.id !== undefined && visMemo.has(o.id)) return visMemo.get(o.id);
    if (o.id !== undefined) {
      if (visited.has(o.id)) return true;
      visited.add(o.id);
    }
    let res = Boolean(parseScalar(o.visible, userProps, true));
    if (res && o.parent !== undefined && objById.has(o.parent)) {
      res = isVisible(objById.get(o.parent), visited);
    }
    if (o.id !== undefined) visMemo.set(o.id, res);
    return res;
  }

  const mdlAttachmentsCache = new Map();
  function getObjectAttachmentOffset(parentObj, attachmentName) {
    if (!parentObj || !attachmentName || !parentObj.image) return { x: 0, y: 0 };
    const mdlEntry = pkgIndex.byName.get(String(parentObj.image).replace(/\\/g, '/').toLowerCase());
    if (!mdlEntry) return { x: 0, y: 0 };
    let mdlJson;
    try {
      mdlJson = JSON.parse(readPkgEntryBuffer(fd, pkgIndex, mdlEntry).toString('utf8'));
    } catch (_) {
      return { x: 0, y: 0 };
    }
    if (!mdlJson || !mdlJson.puppet) return { x: 0, y: 0 };
    const puppetKey = String(mdlJson.puppet).replace(/\\/g, '/').toLowerCase();
    if (!mdlAttachmentsCache.has(puppetKey)) {
      const pEntry = pkgIndex.byName.get(puppetKey);
      mdlAttachmentsCache.set(
        puppetKey,
        pEntry ? parseMdlAttachments(readPkgEntryBuffer(fd, pkgIndex, pEntry)) : new Map()
      );
    }
    return mdlAttachmentsCache.get(puppetKey).get(attachmentName) || { x: 0, y: 0 };
  }

  const transformMemo = new Map();
  function getWorldTransform(o, visited = new Set()) {
    if (o.id !== undefined && transformMemo.has(o.id)) return transformMemo.get(o.id);
    if (o.id !== undefined) {
      if (visited.has(o.id)) return { x: orthoW / 2, y: orthoH / 2, sx: 1, sy: 1, angleDeg: 0 };
      visited.add(o.id);
    }

    const [ox, oy] = parseVec(o.origin, [orthoW / 2, orthoH / 2, 0]);
    const [sx, sy] = parseVec(o.scale, [1, 1, 1]);
    const [, , az] = parseVec(o.angles, [0, 0, 0]);

    let tf = { x: ox, y: oy, sx, sy, angleDeg: az };
    if (o.parent !== undefined && objById.has(o.parent)) {
      const parentObj = objById.get(o.parent);
      const pTf = getWorldTransform(parentObj, visited);
      const att = o.attachment ? getObjectAttachmentOffset(parentObj, o.attachment) : { x: 0, y: 0 };
      const lx = (att.x + ox) * pTf.sx;
      const ly = (att.y + oy) * pTf.sy;
      const rad = (pTf.angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      tf = {
        x: pTf.x + (lx * cos - ly * sin),
        y: pTf.y + (lx * sin + ly * cos),
        sx: pTf.sx * sx,
        sy: pTf.sy * sy,
        angleDeg: pTf.angleDeg + az
      };
    }
    if (o.id !== undefined) transformMemo.set(o.id, tf);
    return tf;
  }

  const selfReattachedParentIds = new Set();
  for (const o of objects) {
    if (o && o.parent !== undefined && o.image && isVisible(o)) {
      const p = objById.get(o.parent);
      if (p && p.image === o.image) {
        selfReattachedParentIds.add(p.id);
      }
    }
  }

  const layers = [];
  for (const o of objects) {
    if (!o || !o.image) continue;
    if (o.id !== undefined && selfReattachedParentIds.has(o.id)) continue;
    if (!isVisible(o)) continue;

    const imgModelPath = String(o.image).replace(/\\/g, '/');
    if (
      imgModelPath.includes('models/util/') ||
      imgModelPath.includes('solid_instance_model_') ||
      imgModelPath.includes('fullscreenlayer')
    ) {
      continue;
    }

    const alpha = Number(parseScalar(o.alpha, userProps, 1));
    if (alpha <= 0.01) continue;

    const mdlEntry = pkgIndex.byName.get(imgModelPath.toLowerCase());
    if (!mdlEntry) continue;
    let mdl;
    try {
      mdl = JSON.parse(readPkgEntryBuffer(fd, pkgIndex, mdlEntry).toString('utf8'));
    } catch (_) {
      continue;
    }
    if (!mdl || !mdl.material || mdl.fullscreen === true) continue;

    const matEntry = pkgIndex.byName.get(String(mdl.material).replace(/\\/g, '/').toLowerCase());
    if (!matEntry) continue;
    let mat;
    try {
      mat = JSON.parse(readPkgEntryBuffer(fd, pkgIndex, matEntry).toString('utf8'));
    } catch (_) {
      continue;
    }
    const pass0 = mat && Array.isArray(mat.passes) && mat.passes[0];
    const rawTexName = pass0 && Array.isArray(pass0.textures) && pass0.textures[0];
    if (!rawTexName || rawTexName.startsWith('_rt_')) continue;

    let normTex = String(rawTexName).replace(/\\/g, '/');
    if (!normTex.toLowerCase().startsWith('materials/')) {
      normTex = 'materials/' + normTex;
    }
    if (!normTex.toLowerCase().endsWith('.tex')) {
      normTex += '.tex';
    }

    const texEntry = pkgIndex.byName.get(normTex.toLowerCase());
    if (!texEntry) continue;
    if (NON_DIFFUSE_NAME_RE.test(texEntry.name)) continue;

    const hdrBuf = readPkgEntryBuffer(fd, pkgIndex, texEntry, 160);
    const texHdr = parseTexHeader(hdrBuf);
    if (!texHdr) continue;
    if ((texHdr.format === 8 || texHdr.format === 9) && texHdr.payloadKind === 'raw') continue;

    const [sizeW, sizeH] = parseVec(o.size, [texHdr.imgW, texHdr.imgH, 0]);
    const tf = getWorldTransform(o);
    const blending = String((pass0 && pass0.blending) || 'translucent').toLowerCase();
    if (blending === 'additive' && Math.max(sizeW, sizeH) < orthoW * 0.25) continue;

    layers.push({
      name: o.name || texEntry.name,
      texEntry,
      texHdr,
      worldX: tf.x,
      worldY: tf.y,
      width: (sizeW || texHdr.imgW) * tf.sx,
      height: (sizeH || texHdr.imgH) * tf.sy,
      angleDeg: tf.angleDeg || 0,
      alpha: Math.max(0, Math.min(1, alpha)),
      blending
    });
  }

  if (layers.length === 0) return null;
  return { orthoW, orthoH, layers };
}

const COMPOSITOR_CS_SOURCE = `
using System;
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

class WeCompositor {
  static int Main(string[] args) {
    if (args.Length < 1 || !File.Exists(args[0])) return 2;
    string[] lines = File.ReadAllLines(args[0], System.Text.Encoding.UTF8);
    if (lines.Length < 2) return 3;
    string[] header = lines[0].Split('|');
    int outW = int.Parse(header[0]);
    int outH = int.Parse(header[1]);
    string outPath = lines[1];

    using (Bitmap canvas = new Bitmap(outW, outH, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(canvas)) {
        g.Clear(Color.FromArgb(255, 10, 12, 18));
        g.CompositingMode = CompositingMode.SourceOver;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;

        for (int i = 2; i < lines.Length; i++) {
          if (string.IsNullOrWhiteSpace(lines[i])) continue;
          string[] p = lines[i].Split('|');
          if (p.Length < 7) continue;
          string imgPath = p[0];
          if (!File.Exists(imgPath)) continue;
          float cx = float.Parse(p[1], System.Globalization.CultureInfo.InvariantCulture);
          float cy = float.Parse(p[2], System.Globalization.CultureInfo.InvariantCulture);
          float dw = float.Parse(p[3], System.Globalization.CultureInfo.InvariantCulture);
          float dh = float.Parse(p[4], System.Globalization.CultureInfo.InvariantCulture);
          float angle = float.Parse(p[5], System.Globalization.CultureInfo.InvariantCulture);
          float alpha = float.Parse(p[6], System.Globalization.CultureInfo.InvariantCulture);

          using (Image layerImg = Image.FromFile(imgPath)) {
            GraphicsState st = g.Save();
            g.TranslateTransform(cx, cy);
            if (Math.Abs(angle) > 0.01f) {
              g.RotateTransform(-angle);
            }
            if (dw < 0 || dh < 0) {
              g.ScaleTransform(dw < 0 ? -1f : 1f, dh < 0 ? -1f : 1f);
            }
            float aw = Math.Abs(dw);
            float ah = Math.Abs(dh);
            Rectangle destRect = new Rectangle(
              (int)Math.Round(-aw / 2.0f),
              (int)Math.Round(-ah / 2.0f),
              Math.Max(1, (int)Math.Round(aw)),
              Math.Max(1, (int)Math.Round(ah))
            );
            if (alpha >= 0.995f) {
              g.DrawImage(layerImg, destRect, 0, 0, layerImg.Width, layerImg.Height, GraphicsUnit.Pixel);
            } else {
              using (ImageAttributes ia = new ImageAttributes()) {
                ColorMatrix cm = new ColorMatrix();
                cm.Matrix33 = alpha;
                ia.SetColorMatrix(cm, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
                g.DrawImage(layerImg, destRect, 0, 0, layerImg.Width, layerImg.Height, GraphicsUnit.Pixel, ia);
              }
            }
            g.Restore(st);
          }
        }
      }
      canvas.Save(outPath, ImageFormat.Png);
    }
    return 0;
  }
}
`;

function ensureWindowsCompositorExe() {
  const csc = findCscExe();
  if (!csc) return null;
  const cacheDir = getWeCacheDir();
  fs.mkdirSync(cacheDir, { recursive: true });
  const hash = crypto.createHash('sha1').update(COMPOSITOR_CS_SOURCE).digest('hex').slice(0, 10);
  const exePath = path.join(cacheDir, `we_compositor_${hash}.exe`);
  if (fs.existsSync(exePath)) return exePath;

  const csPath = path.join(cacheDir, `we_compositor_${hash}_${process.pid}.cs`);
  const tmpExe = path.join(cacheDir, `we_compositor_${hash}_${process.pid}.exe`);
  try {
    fs.writeFileSync(csPath, COMPOSITOR_CS_SOURCE, 'utf8');
    execFileSync(csc, ['/nologo', '/optimize+', '/target:exe', '/r:System.Drawing.dll', `/out:${tmpExe}`, csPath], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 15000
    });
    if (fs.existsSync(tmpExe)) {
      try {
        fs.renameSync(tmpExe, exePath);
      } catch (_) {
        if (!fs.existsSync(exePath)) fs.copyFileSync(tmpExe, exePath);
        try { fs.unlinkSync(tmpExe); } catch (_) {}
      }
      return exePath;
    }
  } catch (_) {
  } finally {
    try { if (fs.existsSync(csPath)) fs.unlinkSync(csPath); } catch (_) {}
  }
  return null;
}

function execFileAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout, stderr });
    });
  });
}

function decodeTexEntryToImageBufferOrRgba(fd, pkgIndex, texEntry, texHdr) {
  const fullBuf = readPkgEntryBuffer(fd, pkgIndex, texEntry);
  const payload = fullBuf.slice(texHdr.dataOff, texHdr.dataOff + texHdr.byteCount);
  if (texHdr.payloadKind === 'png' || texHdr.payloadKind === 'jpg' || texHdr.payloadKind === 'gif' || texHdr.payloadKind === 'webp') {
    return { kind: texHdr.payloadKind, fileBuf: payload };
  }
  const decoded = decodeTexRawToRgba(texHdr, payload);
  return { kind: 'rgba', width: decoded.width, height: decoded.height, rgba: decoded.rgba };
}

function compositeScenePureJs(outW, outH, preparedLayers) {
  const canvas = Buffer.alloc(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) {
    canvas[i * 4] = 10;
    canvas[i * 4 + 1] = 12;
    canvas[i * 4 + 2] = 18;
    canvas[i * 4 + 3] = 255;
  }

  for (const layer of preparedLayers) {
    let rgbaObj = layer.rgbaObj;
    if (!rgbaObj && layer.pngBuf) {
      rgbaObj = decodePngToRgba(layer.pngBuf);
    }
    if (!rgbaObj) continue;

    const dw = Math.max(1, Math.round(Math.abs(layer.drawW)));
    const dh = Math.max(1, Math.round(Math.abs(layer.drawH)));
    const flipX = layer.drawW < 0;
    const flipY = layer.drawH < 0;
    const x0 = Math.round(layer.cx - dw / 2);
    const y0 = Math.round(layer.cy - dh / 2);
    const sw = rgbaObj.width;
    const sh = rgbaObj.height;
    const src = rgbaObj.rgba;
    const layerAlpha = layer.alpha;

    const startY = Math.max(0, y0);
    const endY = Math.min(outH, y0 + dh);
    const startX = Math.max(0, x0);
    const endX = Math.min(outW, x0 + dw);

    for (let y = startY; y < endY; y++) {
      let sy = Math.min(sh - 1, Math.floor(((y - y0) * sh) / dh));
      if (flipY) sy = sh - 1 - sy;
      for (let x = startX; x < endX; x++) {
        let sx = Math.min(sw - 1, Math.floor(((x - x0) * sw) / dw));
        if (flipX) sx = sw - 1 - sx;
        const sOff = (sy * sw + sx) * 4;
        const sa = ((src[sOff + 3] * layerAlpha) | 0);
        if (sa <= 0) continue;
        const dOff = (y * outW + x) * 4;
        if (sa >= 254) {
          canvas[dOff] = src[sOff];
          canvas[dOff + 1] = src[sOff + 1];
          canvas[dOff + 2] = src[sOff + 2];
          canvas[dOff + 3] = 255;
        } else {
          const inv = 255 - sa;
          canvas[dOff] = ((src[sOff] * sa + canvas[dOff] * inv + 127) / 255) | 0;
          canvas[dOff + 1] = ((src[sOff + 1] * sa + canvas[dOff + 1] * inv + 127) / 255) | 0;
          canvas[dOff + 2] = ((src[sOff + 2] * sa + canvas[dOff + 2] * inv + 127) / 255) | 0;
          canvas[dOff + 3] = 255;
        }
      }
    }
  }
  return encodePngRgba(outW, outH, canvas);
}

async function renderMultiLayerSceneToFileAsync(fd, pkgIndex, sceneAnalysis, destFilePath) {
  const maxLongEdge = 2560;
  const scale = Math.min(1, maxLongEdge / Math.max(sceneAnalysis.orthoW, sceneAnalysis.orthoH));
  const outW = Math.max(64, Math.round(sceneAnalysis.orthoW * scale));
  const outH = Math.max(64, Math.round(sceneAnalysis.orthoH * scale));

  const compositorExe = ensureWindowsCompositorExe();
  const tmpWorkDir = path.join(getWeCacheDir(), `.work_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);

  try {
    if (compositorExe) {
      fs.mkdirSync(tmpWorkDir, { recursive: true });
      const specLines = [`${outW}|${outH}`, destFilePath];
      const decodedPathByTex = new Map();
      let idx = 0;

      for (const layer of sceneAnalysis.layers) {
        const key = layer.texEntry.name.toLowerCase();
        let layerFile = decodedPathByTex.get(key);
        if (!layerFile) {
          const dec = decodeTexEntryToImageBufferOrRgba(fd, pkgIndex, layer.texEntry, layer.texHdr);
          const ext = dec.kind === 'jpg' ? '.jpg' : (dec.kind === 'gif' ? '.gif' : '.png');
          layerFile = path.join(tmpWorkDir, `layer_${idx++}${ext}`);
          if (dec.kind === 'rgba') {
            fs.writeFileSync(layerFile, encodePngRgba(dec.width, dec.height, dec.rgba));
          } else if (dec.kind === 'webp') {
            continue;
          } else {
            fs.writeFileSync(layerFile, dec.fileBuf);
          }
          decodedPathByTex.set(key, layerFile);
        }

        const cx = (layer.worldX * scale).toFixed(2);
        const cy = ((sceneAnalysis.orthoH - layer.worldY) * scale).toFixed(2);
        const dw = (layer.width * scale).toFixed(2);
        const dh = (layer.height * scale).toFixed(2);
        const ang = (layer.angleDeg || 0).toFixed(3);
        const alp = layer.alpha.toFixed(4);
        specLines.push(`${layerFile}|${cx}|${cy}|${dw}|${dh}|${ang}|${alp}`);
      }

      const specPath = path.join(tmpWorkDir, 'scene.spec');
      fs.writeFileSync(specPath, specLines.join('\n'), 'utf8');
      await execFileAsync(compositorExe, [specPath], { windowsHide: true, timeout: 25000 });
      if (fs.existsSync(destFilePath) && fs.statSync(destFilePath).size > 64) {
        return;
      }
    }

    const prepared = [];
    for (const layer of sceneAnalysis.layers) {
      const dec = decodeTexEntryToImageBufferOrRgba(fd, pkgIndex, layer.texEntry, layer.texHdr);
      prepared.push({
        rgbaObj: dec.kind === 'rgba' ? dec : null,
        pngBuf: dec.kind === 'png' ? dec.fileBuf : null,
        cx: layer.worldX * scale,
        cy: (sceneAnalysis.orthoH - layer.worldY) * scale,
        drawW: layer.width * scale,
        drawH: layer.height * scale,
        alpha: layer.alpha
      });
    }
    const pngOut = compositeScenePureJs(outW, outH, prepared);
    fs.writeFileSync(destFilePath, pngOut);
  } finally {
    try {
      if (fs.existsSync(tmpWorkDir)) fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// 6. Fast Workshop Folder Inspection (0-disk-write scan) & On-Demand Extraction
// ---------------------------------------------------------------------------

function walkMediaFiles(rootDir, maxDepth = 4) {
  const videos = [];
  const images = [];

  function walk(curDir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(ent.name.toLowerCase())) {
          walk(path.join(curDir, ent.name), depth + 1);
        }
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const full = path.join(curDir, ent.name);
        if (VIDEO_EXTS.has(ext)) {
          try {
            const st = fs.statSync(full);
            if (st.size > 64 * 1024) videos.push({ path: full, size: st.size, name: ent.name });
          } catch (_) {}
        } else if (IMAGE_EXTS.has(ext)) {
          if (NON_DIFFUSE_NAME_RE.test(ent.name)) continue;
          if (/font|atlas/i.test(ent.name)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size < 32 * 1024) continue;
            const dims = readImageDimensionsFromFile(full);
            if (dims && Math.max(dims.width, dims.height) >= 512) {
              const ratio = dims.width / Math.max(1, dims.height);
              const landscapeBonus = (ratio >= 0.5 && ratio <= 2.6) ? 1.25 : 0.7;
              const score = dims.width * dims.height * landscapeBonus;
              images.push({ path: full, size: st.size, width: dims.width, height: dims.height, score });
            }
          } catch (_) {}
        }
      }
    }
  }

  walk(rootDir, 0);
  videos.sort((a, b) => b.size - a.size);
  images.sort((a, b) => (b.score - a.score) || (b.size - a.size));
  return { videos, images };
}

function inspectPkgForEmbeddedMp4(pkgPath) {
  let pkgIndex;
  try {
    pkgIndex = readPkgIndex(pkgPath);
  } catch (_) {
    return null;
  }
  let fd = null;
  try {
    fd = fs.openSync(pkgPath, 'r');
    for (const entry of pkgIndex.entries) {
      if (!entry.name.toLowerCase().endsWith('.tex') || entry.eSize < 100 * 1024) continue;
      const hdrBuf = readPkgEntryBuffer(fd, pkgIndex, entry, 160);
      const hdr = parseTexHeader(hdrBuf);
      if (hdr && hdr.payloadKind === 'mp4' && hdr.byteCount > 100 * 1024) {
        return {
          kind: 'pkg-tex-single',
          mediaType: 'video',
          ext: '.mp4',
          sizeBytes: hdr.byteCount,
          width: hdr.imgW,
          height: hdr.imgH,
          pkgPath,
          pkgMtimeMs: pkgIndex.pkgMtimeMs,
          entryName: entry.name
        };
      }
    }
  } catch (_) {
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return null;
}

function inspectPkgForStaticPlan(itemFolder, pkgPath, projectData, isWebType) {
  let pkgIndex;
  try {
    pkgIndex = readPkgIndex(pkgPath);
  } catch (_) {
    return null;
  }

  let fd = null;
  try {
    fd = fs.openSync(pkgPath, 'r');

    const texCandidates = [];
    for (const entry of pkgIndex.entries) {
      if (!entry.name.toLowerCase().endsWith('.tex') || entry.eSize < 1024) continue;
      const hdrBuf = readPkgEntryBuffer(fd, pkgIndex, entry, 160);
      const hdr = parseTexHeader(hdrBuf);
      if (!hdr) continue;

      if (!isWebType && hdr.payloadKind === 'mp4' && hdr.byteCount > 100 * 1024) {
        return {
          kind: 'pkg-tex-single',
          mediaType: 'video',
          ext: '.mp4',
          sizeBytes: hdr.byteCount,
          width: hdr.imgW,
          height: hdr.imgH,
          pkgPath,
          pkgMtimeMs: pkgIndex.pkgMtimeMs,
          entryName: entry.name
        };
      }

      if (NON_DIFFUSE_NAME_RE.test(entry.name)) continue;
      if ((hdr.format === 8 || hdr.format === 9) && hdr.payloadKind === 'raw' && pkgIndex.entries.length > 3) {
        continue;
      }
      texCandidates.push({ entry, hdr, pixels: (hdr.imgW || 1) * (hdr.imgH || 1) });
    }

    const sceneAnalysis = analyzeSceneLayers(fd, pkgIndex, projectData);
    if (sceneAnalysis && sceneAnalysis.layers.length >= 2) {
      const firstLayer = sceneAnalysis.layers[0];
      const otherSubstantial = sceneAnalysis.layers.slice(1).filter(l =>
        Math.max(Math.abs(l.width), Math.abs(l.height)) >= Math.min(sceneAnalysis.orthoW, sceneAnalysis.orthoH) * 0.12
      );
      if (otherSubstantial.length >= 1) {
        const totalEstBytes = sceneAnalysis.layers.reduce((acc, l) => acc + l.texEntry.eSize, 0);
        return {
          kind: 'pkg-scene-composite',
          mediaType: 'image',
          ext: '.png',
          sizeBytes: totalEstBytes,
          width: Math.min(2560, sceneAnalysis.orthoW),
          height: Math.min(2560, sceneAnalysis.orthoH),
          pkgPath,
          pkgMtimeMs: pkgIndex.pkgMtimeMs,
          folder: itemFolder
        };
      }
      const singleHdr = firstLayer.texHdr;
      const extMap = { png: '.png', jpg: '.jpg', gif: '.gif', webp: '.webp', raw: '.png' };
      return {
        kind: 'pkg-tex-single',
        mediaType: 'image',
        ext: extMap[singleHdr.payloadKind] || '.png',
        sizeBytes: singleHdr.byteCount,
        width: singleHdr.imgW,
        height: singleHdr.imgH,
        pkgPath,
        pkgMtimeMs: pkgIndex.pkgMtimeMs,
        entryName: firstLayer.texEntry.name
      };
    }

    if (sceneAnalysis && sceneAnalysis.layers.length === 1) {
      const only = sceneAnalysis.layers[0];
      const extMap = { png: '.png', jpg: '.jpg', gif: '.gif', webp: '.webp', raw: '.png' };
      return {
        kind: 'pkg-tex-single',
        mediaType: 'image',
        ext: extMap[only.texHdr.payloadKind] || '.png',
        sizeBytes: only.texHdr.byteCount,
        width: only.texHdr.imgW,
        height: only.texHdr.imgH,
        pkgPath,
        pkgMtimeMs: pkgIndex.pkgMtimeMs,
        entryName: only.texEntry.name
      };
    }

    if (texCandidates.length > 0) {
      texCandidates.sort((a, b) => (b.pixels - a.pixels) || (b.entry.eSize - a.entry.eSize));
      const best = texCandidates[0];
      const extMap = { png: '.png', jpg: '.jpg', gif: '.gif', webp: '.webp', raw: '.png' };
      return {
        kind: 'pkg-tex-single',
        mediaType: 'image',
        ext: extMap[best.hdr.payloadKind] || '.png',
        sizeBytes: best.hdr.byteCount,
        width: best.hdr.imgW,
        height: best.hdr.imgH,
        pkgPath,
        pkgMtimeMs: pkgIndex.pkgMtimeMs,
        entryName: best.entry.name
      };
    }
  } catch (_) {
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return null;
}

function buildCacheFilePath(itemId, plan) {
  const safeId = String(itemId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const tag = Math.floor((plan.pkgMtimeMs || 0) / 1000);
  const modeTag = plan.kind === 'pkg-d3d11-video'
    ? 'd3d11v2'
    : (plan.kind === 'pkg-scene-composite' ? 'scene' : 'tex');
  const fileName = `we_${safeId}_${modeTag}_${tag}${plan.ext}`;
  return path.join(getWeCacheDir(), fileName);
}

/**
 * Inspects a Wallpaper Engine workshop folder and returns high-resolution media metadata.
 */
function inspectWorkshopItem(itemFolder, projectData, itemId, options = {}) {
  const rawType = String((projectData && projectData.type) || 'unknown').toLowerCase();
  const isWebType = rawType === 'web';
  const isSceneType = rawType === 'scene';
  const weExe = options.weExe || null;

  const declaredFile = (projectData && projectData.file) || '';
  const previewFile = (projectData && projectData.preview) || 'preview.jpg';
  const previewCandidate = path.join(itemFolder, previewFile);
  const previewExists = fs.existsSync(previewCandidate);

  // 1. Direct declared video or high-res non-preview image
  if (declaredFile) {
    const ext = path.extname(declaredFile).toLowerCase();
    const candidatePath = path.join(itemFolder, declaredFile);
    if (!isWebType && VIDEO_EXTS.has(ext) && fs.existsSync(candidatePath)) {
      const st = fs.statSync(candidatePath);
      return {
        mediaPath: candidatePath,
        mediaType: 'video',
        previewPath: previewExists ? previewCandidate : candidatePath,
        sizeBytes: st.size,
        isPkgBacked: false
      };
    }
    if (IMAGE_EXTS.has(ext) && fs.existsSync(candidatePath) && !/^preview\./i.test(path.basename(candidatePath))) {
      const st = fs.statSync(candidatePath);
      return {
        mediaPath: candidatePath,
        mediaType: 'image',
        previewPath: previewExists ? previewCandidate : candidatePath,
        sizeBytes: st.size,
        isPkgBacked: false
      };
    }
  }

  let pkgFiles = [];
  try {
    pkgFiles = fs.readdirSync(itemFolder)
      .filter(f => f.toLowerCase().endsWith('.pkg'))
      .sort((a, b) => (a.toLowerCase() === 'scene.pkg' ? -1 : (b.toLowerCase() === 'scene.pkg' ? 1 : 0)))
      .map(f => path.join(itemFolder, f));
  } catch (_) {}

  // 2a. Direct embedded MP4 video inside PKG (instant 5ms slice extraction!)
  if (!isWebType) {
    for (const pkgPath of pkgFiles) {
      const mp4Plan = inspectPkgForEmbeddedMp4(pkgPath);
      if (mp4Plan) {
        const cachePath = buildCacheFilePath(itemId, mp4Plan);
        mp4Plan.itemFolder = itemFolder;
        mp4Plan.itemId = String(itemId);
        _planByCachePath.set(normalizeCacheKey(cachePath), mp4Plan);
        return {
          mediaPath: cachePath,
          mediaType: 'video',
          previewPath: previewExists ? previewCandidate : cachePath,
          sizeBytes: mp4Plan.sizeBytes,
          width: mp4Plan.width,
          height: mp4Plan.height,
          isPkgBacked: true,
          isSceneDynamic: false,
          cachePlan: mp4Plan
        };
      }
    }
  }

  // 2b. Native Wallpaper Engine D3D11 Dynamic Scene -> Seamless 1080p H.264 MP4!
  // Renders 100% authentic skeletal meshes, shaders, particles, and lighting via installed wallpaper64.exe!
  if (isSceneType && weExe) {
    let mtimeMs = 0;
    let estBytes = 0;
    try {
      if (pkgFiles.length > 0) {
        const st = fs.statSync(pkgFiles[0]);
        mtimeMs = st.mtimeMs || 0;
        estBytes = st.size || 0;
      } else {
        const st = fs.statSync(path.join(itemFolder, 'project.json'));
        mtimeMs = st.mtimeMs || 0;
        estBytes = 8 * 1024 * 1024;
      }
    } catch (_) {}

    const d3dPlan = {
      kind: 'pkg-d3d11-video',
      mediaType: 'video',
      ext: '.mp4',
      sizeBytes: estBytes,
      width: 1920,
      height: 1080,
      pkgPath: pkgFiles[0] || path.join(itemFolder, 'project.json'),
      pkgMtimeMs: mtimeMs,
      itemFolder,
      itemId: String(itemId),
      weExe
    };
    const cachePath = buildCacheFilePath(itemId, d3dPlan);
    _planByCachePath.set(normalizeCacheKey(cachePath), d3dPlan);
    return {
      mediaPath: cachePath,
      mediaType: 'video',
      previewPath: previewExists ? previewCandidate : cachePath,
      sizeBytes: estBytes,
      width: 1920,
      height: 1080,
      isPkgBacked: true,
      isSceneDynamic: true,
      cachePlan: d3dPlan
    };
  }

  // 2c. Static PKG texture / multi-layer extraction fallback (when Wallpaper Engine binary is unavailable)
  for (const pkgPath of pkgFiles) {
    const plan = inspectPkgForStaticPlan(itemFolder, pkgPath, projectData, isWebType);
    if (plan) {
      const cachePath = buildCacheFilePath(itemId, plan);
      plan.itemFolder = itemFolder;
      plan.itemId = String(itemId);
      _planByCachePath.set(normalizeCacheKey(cachePath), plan);
      return {
        mediaPath: cachePath,
        mediaType: plan.mediaType,
        previewPath: previewExists ? previewCandidate : cachePath,
        sizeBytes: plan.sizeBytes,
        width: plan.width,
        height: plan.height,
        isPkgBacked: true,
        cachePlan: plan
      };
    }
  }

  // 3. Recursive folder scan for unarchived videos or high-resolution images (Web L2D 8K PNGs, etc.)
  const walked = walkMediaFiles(itemFolder, 4);
  if (!isWebType && walked.videos.length > 0) {
    const v = walked.videos[0];
    return {
      mediaPath: v.path,
      mediaType: 'video',
      previewPath: previewExists ? previewCandidate : v.path,
      sizeBytes: v.size,
      isPkgBacked: false
    };
  }
  if (walked.images.length > 0) {
    const img = walked.images[0];
    return {
      mediaPath: img.path,
      mediaType: 'image',
      previewPath: previewExists ? previewCandidate : img.path,
      sizeBytes: img.size,
      width: img.width,
      height: img.height,
      isPkgBacked: false
    };
  }

  // 4. Last-resort fallback: preview.jpg / preview.gif
  if (previewExists) {
    const st = fs.statSync(previewCandidate);
    return {
      mediaPath: previewCandidate,
      mediaType: 'image',
      previewPath: previewCandidate,
      sizeBytes: st.size,
      isPkgBacked: false,
      isPreviewFallback: true
    };
  }

  try {
    const topImgs = fs.readdirSync(itemFolder).filter(f => IMAGE_EXTS.has(path.extname(f).toLowerCase()));
    if (topImgs.length > 0) {
      const p = path.join(itemFolder, topImgs[0]);
      const st = fs.statSync(p);
      return {
        mediaPath: p,
        mediaType: 'image',
        previewPath: p,
        sizeBytes: st.size,
        isPkgBacked: false,
        isPreviewFallback: true
      };
    }
  } catch (_) {}

  return null;
}

function persistPlansToManifest(plansRecord) {
  if (plansRecord && Object.keys(plansRecord).length > 0) {
    saveManifestEntries(plansRecord);
  }
}

function isWeCachePath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const base = path.basename(targetPath);
  return /^we_[a-zA-Z0-9_-]+_(?:d3d11(?:v\d+)?|scene|tex)_\d+\.[a-z0-9]+$/i.test(base);
}

async function executePlanToFileAsync(plan, targetPath, options = {}) {
  if (plan.kind === 'pkg-d3d11-video') {
    try {
      return await recordSceneViaWallpaperEngineAsync(plan, targetPath, options);
    } catch (d3dErr) {
      // If preview was superseded by a newer click, rethrow immediately without falling back to static
      if (options.mode === 'preview' && _activePreviewKey && _activePreviewKey !== normalizeCacheKey(targetPath)) {
        throw d3dErr;
      }
      // Graceful fallback to static PKG extraction if D3D11 engine fails unexpectedly
      if (plan.pkgPath && plan.pkgPath.toLowerCase().endsWith('.pkg') && fs.existsSync(plan.pkgPath)) {
        let projectData = {};
        try {
          projectData = JSON.parse(fs.readFileSync(path.join(plan.itemFolder, 'project.json'), 'utf8'));
        } catch (_) {}
        const staticPlan = inspectPkgForStaticPlan(plan.itemFolder, plan.pkgPath, projectData, false);
        if (staticPlan) {
          staticPlan.itemFolder = plan.itemFolder;
          const fallbackPath = buildCacheFilePath(plan.itemId, staticPlan);
          return executeStaticPlanToFileAsync(staticPlan, fallbackPath);
        }
      }
      throw d3dErr;
    }
  }
  return executeStaticPlanToFileAsync(plan, targetPath);
}

async function executeStaticPlanToFileAsync(plan, targetPath) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${targetPath}.tmp.${process.pid}.${Date.now()}`;

  let fd = null;
  try {
    const pkgIndex = readPkgIndex(plan.pkgPath);
    fd = fs.openSync(plan.pkgPath, 'r');

    if (plan.kind === 'pkg-scene-composite') {
      let projectData = {};
      const pjPath = path.join(plan.itemFolder || path.dirname(plan.pkgPath), 'project.json');
      try {
        if (fs.existsSync(pjPath)) projectData = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
      } catch (_) {}
      const analysis = analyzeSceneLayers(fd, pkgIndex, projectData);
      if (!analysis) {
        throw new Error('Failed to analyze multi-layer scene.json in ' + plan.pkgPath);
      }
      await renderMultiLayerSceneToFileAsync(fd, pkgIndex, analysis, tmpFile);
    } else {
      const entry = pkgIndex.byName.get(String(plan.entryName).toLowerCase());
      if (!entry) throw new Error(`Entry ${plan.entryName} not found in ${plan.pkgPath}`);
      const fullBuf = readPkgEntryBuffer(fd, pkgIndex, entry);
      const hdr = parseTexHeader(fullBuf);
      if (!hdr) throw new Error(`Invalid TEX header for ${plan.entryName}`);
      const payload = fullBuf.slice(hdr.dataOff, hdr.dataOff + hdr.byteCount);

      if (hdr.payloadKind === 'mp4' || hdr.payloadKind === 'png' || hdr.payloadKind === 'jpg' || hdr.payloadKind === 'gif' || hdr.payloadKind === 'webp') {
        fs.writeFileSync(tmpFile, payload);
      } else {
        const decoded = decodeTexRawToRgba(hdr, payload);
        fs.writeFileSync(tmpFile, encodePngRgba(decoded.width, decoded.height, decoded.rgba));
      }
    }

    try {
      fs.renameSync(tmpFile, targetPath);
    } catch (_) {
      fs.copyFileSync(tmpFile, targetPath);
      try { fs.unlinkSync(tmpFile); } catch (_) {}
    }
    pruneWeCache(45);
    return targetPath;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
  }
}

/**
 * Ensures a Workshop media path (including lazy `we_cache/we_<id>_...` D3D11/PKG assets) is materialized on disk.
 * @param {string} targetPath
 * @param {{mode?: 'apply'|'preview'}} [options]
 * @returns {Promise<string>}
 */
async function ensureWorkshopMediaFile(targetPath, options = {}) {
  if (!targetPath || typeof targetPath !== 'string') return targetPath;
  if (fs.existsSync(targetPath)) return targetPath;
  if (!isWeCachePath(targetPath)) return targetPath;

  const normKey = normalizeCacheKey(targetPath);
  if (_inFlightExtractions.has(normKey)) {
    return _inFlightExtractions.get(normKey);
  }

  const job = (async () => {
    let plan = _planByCachePath.get(normKey);

    if (!plan) {
      const manifest = loadManifest();
      const base = path.basename(targetPath).toLowerCase();
      if (manifest[base] && manifest[base].pkgPath && fs.existsSync(manifest[base].pkgPath)) {
        plan = manifest[base];
        _planByCachePath.set(normKey, plan);
      }
    }

    if (!plan) {
      const m = path.basename(targetPath).match(/^we_(.+)_(?:d3d11|scene|tex)_\d+\.[a-z0-9]+$/i);
      if (m) {
        try {
          const bridge = require('./wallpaper_engine_bridge');
          bridge.scanWorkshopWallpapers({ refresh: true });
          plan = _planByCachePath.get(normKey);
          if (!plan) {
            const item = bridge.getWallpaperById(m[1]);
            if (item && item.mediaPath && fs.existsSync(item.mediaPath)) {
              return item.mediaPath;
            }
            if (item && item.mediaPath) {
              plan = _planByCachePath.get(normalizeCacheKey(item.mediaPath));
              if (plan) targetPath = item.mediaPath;
            }
          }
        } catch (_) {}
      }
    }

    if (!plan) {
      throw new Error('无法定位创意工坊壁纸源包以提取高清素材: ' + targetPath);
    }

    return executePlanToFileAsync(plan, targetPath, options);
  })();

  _inFlightExtractions.set(normKey, job);
  try {
    return await job;
  } finally {
    _inFlightExtractions.delete(normKey);
  }
}

module.exports = {
  findWallpaperEngineExe,
  ensureD3D11RecorderExe,
  sanitizeSceneJsonForAmbientVideo,
  buildSanitizedScenePkg,
  inspectWorkshopItem,
  persistPlansToManifest,
  isWeCachePath,
  ensureWorkshopMediaFile,
  ensureMp4FaststartFile,
  readImageDimensionsFromFile,
  readImageDimensionsFromBuffer
};
