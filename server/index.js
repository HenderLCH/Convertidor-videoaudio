import cors from 'cors';
import express from 'express';
import { randomUUID } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { createReadStream, existsSync, readdirSync, statSync } from 'fs';
import { access, mkdtemp, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join, normalize } from 'path';

const PORT = Number(process.env.PORT) || 8787;

/** Cache: resolved ffmpeg bin folder, or '' if probed and missing */
let ffmpegBinDirMemo = '';
let ffmpegResolved = false;

/** @typedef {{ exe: string, prefix: string[], label: string }} YtDlpInvocation */

const YT_DLP_DEBUG = !!process.env.YT_DLP_DEBUG;

const VIDEO_HEIGHTS_LIST = [1080, 720, 480, 360];
const AUDIO_KBPS_LIST = [320, 160, 128];

const downloadJobs = new Map();

/**
 * Pip instala yt-dlp.exe en %AppData%\Roaming\Python\PythonXYZ\Scripts (puede no estar en PATH).
 * @returns {string[]}
 */
function pipUserYtDlpExeWindows() {
  if (process.platform !== 'win32') return [];
  /** @type {Set<string>} */
  const roots = new Set();
  const appdata = process.env.APPDATA;
  const up = process.env.USERPROFILE;
  const lp = process.env.LOCALAPPDATA;
  if (appdata) roots.add(join(appdata, 'Python'));
  if (up) roots.add(join(up, 'AppData', 'Roaming', 'Python'));
  if (lp) roots.add(join(lp, 'Programs', 'Python'));

  /** @type {string[]} */
  const paths = [];

  const scanRoot = (pythonRoot) => {
    try {
      if (!existsSync(pythonRoot)) return;
      const dirs = readdirSync(pythonRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const name of dirs) {
        const exe = join(pythonRoot, name, 'Scripts', 'yt-dlp.exe');
        if (existsSync(exe)) paths.push(exe);
      }
    } catch {}
  };

  for (const r of roots) scanRoot(r);
  return [...new Set(paths)];
}

function storeStylePythonExeWindows() {
  if (process.platform !== 'win32') return [];
  const local = process.env.LOCALAPPDATA;
  if (!local) return [];
  const base = join(local, 'Programs', 'Python');
  /** @type {string[]} */
  const paths = [];
  try {
    if (!existsSync(base)) return paths;
    for (const dirent of readdirSync(base, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const py = join(base, dirent.name, 'python.exe');
      if (existsSync(py)) paths.push(py);
    }
  } catch {}
  return paths.sort().reverse();
}

function whereExeFirst(binaryName) {
  if (process.platform !== 'win32') return null;
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const wherePath = join(sysRoot, 'System32', 'where.exe');
  try {
    if (!existsSync(wherePath)) return null;
    const r = spawnSync(wherePath, [binaryName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    if (r.status !== 0) return null;
    const line = (r.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return line || null;
  } catch {
    return null;
  }
}

/** @returns {YtDlpInvocation | null} */
function detectYtDlp() {
  const debug = (msg, extra) => {
    if (YT_DLP_DEBUG) console.warn('[yt-dlp detect]', msg, extra ?? '');
  };

  const probe = (exe, prefix, label) => {
    try {
      const r = spawnSync(exe, [...prefix, '--version'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 25000,
      });
      if (r.status === 0) return { exe, prefix, label };
      debug('falló', { label, status: r.status, stderr: (r.stderr || '').slice(0, 200) });
    } catch (e) {
      debug('excepción', { label, err: String(e?.message ?? e) });
    }
    return null;
  };

  const envExe = process.env.YT_DLP_PATH?.trim();
  if (envExe) {
    const c = probe(envExe, [], envExe);
    if (c) return c;
  }

  for (const exePath of pipUserYtDlpExeWindows()) {
    const c = probe(exePath, [], exePath);
    if (c) return c;
  }

  if (process.platform === 'win32') {
    for (const pythonExe of storeStylePythonExeWindows()) {
      let c = probe(pythonExe, ['-m', 'yt_dlp'], `${pythonExe} -m yt_dlp`);
      if (c) return c;
      const ytScript = normalize(join(dirname(pythonExe), 'Scripts', 'yt-dlp.exe'));
      if (existsSync(ytScript)) {
        c = probe(ytScript, [], ytScript);
        if (c) return c;
      }
    }

    for (const name of ['yt-dlp.exe', 'yt-dlp', 'py.exe', 'py', 'python.exe', 'python']) {
      const resolved = whereExeFirst(name);
      if (!resolved) continue;
      const file = basename(resolved);
      let tried = null;
      if (/yt-dlp/i.test(file)) tried = probe(resolved, [], resolved);
      else if (/^py(\.exe)?$/i.test(file) || /^python[\d.]*\.exe$/i.test(file))
        tried = probe(resolved, ['-m', 'yt_dlp'], `${resolved} -m yt_dlp`);
      if (tried) return tried;
    }
  }

  const candidates =
    process.platform === 'win32'
      ? [
          ['yt-dlp', [], 'yt-dlp'],
          ['yt-dlp.exe', [], 'yt-dlp.exe'],
          ['py', ['-m', 'yt_dlp'], 'py -m yt_dlp'],
          ['python', ['-m', 'yt_dlp'], 'python -m yt_dlp'],
          ['python3', ['-m', 'yt_dlp'], 'python3 -m yt_dlp'],
        ]
      : [
          ['yt-dlp', [], 'yt-dlp'],
          ['python3', ['-m', 'yt_dlp'], 'python3 -m yt_dlp'],
          ['python', ['-m', 'yt_dlp'], 'python -m yt_dlp'],
        ];

  for (const row of candidates) {
    const c = probe(row[0], row[1], row[2]);
    if (c) return c;
  }
  return null;
}

let ytDlpInvocation = detectYtDlp();

function ensureYtDlp() {
  if (!ytDlpInvocation) ytDlpInvocation = detectYtDlp();
  return ytDlpInvocation;
}

/** Busca carpetas bin bajo Local\Microsoft\WinGet\Packages para paquetes cuyo nombre contiene "ffmpeg". */
function scanWinGetPackageRootsForBin(hasTools) {
  const la = process.env.LOCALAPPDATA;
  if (!la) return null;
  const base = join(la, 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(base)) return null;
  try {
    for (const top of readdirSync(base, { withFileTypes: true })) {
      if (!top.isDirectory()) continue;
      const name = top.name.toLowerCase();
      if (!name.includes('ffmpeg')) continue;
      const root = join(base, top.name);
      /** @type {string[]} */
      const tries = [join(root, 'ffmpeg', 'bin'), join(root, 'bin')];
      for (const candidate of tries) {
        try {
          if (hasTools(candidate)) return candidate;
        } catch {}
      }
      try {
        for (const sub of readdirSync(root, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const r2 = join(root, sub.name);
          const more = [join(r2, 'ffmpeg', 'bin'), join(r2, 'bin')];
          for (const candidate of more) {
            try {
              if (hasTools(candidate)) return candidate;
            } catch {}
          }
        }
      } catch {}
    }
  } catch {}
  return null;
}

/** Carpeta donde existe ffmpeg.exe y ffprobe.exe (para --ffmpeg-location de yt-dlp). */
function resolveFFmpegBinDir() {
  if (ffmpegResolved) return ffmpegBinDirMemo || '';
  ffmpegResolved = true;
  const isWin = process.platform === 'win32';
  const ffExe = isWin ? 'ffmpeg.exe' : 'ffmpeg';
  /** @returns {boolean} */
  const hasTools = (d) =>
    !!(
      d &&
      existsSync(join(d, ffExe)) &&
      existsSync(join(d, isWin ? 'ffprobe.exe' : 'ffprobe'))
    );

  /** @param {string} p */
  const tryResolved = (p) => {
    if (!p) return null;
    const np = normalize(p.trim());
    try {
      if (!existsSync(np)) return null;
      const st = statSync(np);
      if (st.isDirectory() && hasTools(np)) return np;
      if (st.isFile() && basename(np).toLowerCase() === ffExe.toLowerCase()) {
        const d = dirname(np);
        return hasTools(d) ? d : null;
      }
    } catch {}
    return null;
  };

  /** @type {string[]} */
  const candidates = [];

  const envFf = process.env.FFMPEG_PATH?.trim();
  if (envFf) candidates.push(envFf);

  if (isWin) {
    const pathVar = process.env.Path || process.env.PATH || '';
    for (const seg of pathVar.split(';')) {
      const s = seg.trim();
      if (s) candidates.push(s);
    }

    const ww = whereExeFirst('ffmpeg');
    if (ww) candidates.push(ww);

    const la = process.env.LOCALAPPDATA;
    const pf = process.env.ProgramFiles;
    const pf86 = process.env['ProgramFiles(x86)'];
    const up = process.env.USERPROFILE;
    const choco = process.env.ChocolateyInstall;
    const pub = process.env['PUBLIC'];

    if (la) {
      candidates.push(join(la, 'Programs', 'ffmpeg', 'bin'));
      candidates.push(join(la, 'Microsoft', 'WinGet', 'Links'));
      candidates.push(join(la, 'ffmpeg', 'bin'));
    }
    if (pf) {
      candidates.push(join(pf, 'ffmpeg', 'bin'));
      candidates.push(join(pf, 'FFmpeg', 'bin'));
    }
    if (pf86) candidates.push(join(pf86, 'ffmpeg', 'bin'));
    if (up) {
      candidates.push(join(up, 'scoop', 'apps', 'ffmpeg', 'current', 'bin'));
      candidates.push(join(up, 'scoop', 'shims'));
      candidates.push(join(up, 'Downloads', 'ffmpeg', 'bin'));
    }
    if (choco) candidates.push(join(choco, 'lib', 'ffmpeg', 'tools', 'ffmpeg', 'bin'));
    if (pub) candidates.push(join(pub, 'Downloads', 'ffmpeg', 'bin'));
    candidates.push('C:\\ffmpeg\\bin');
    candidates.push('D:\\ffmpeg\\bin');
  } else {
    const pathUnix = process.env.PATH || '';
    for (const seg of pathUnix.split(':')) {
      const s = seg.trim();
      if (s) candidates.push(s);
    }
    try {
      const rr = spawnSync('which', ['ffmpeg'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 7000,
      });
      const line =
        rr.status === 0 && rr.stdout
          ? rr.stdout
              .split(/\r?\n/)
              .map((x) => x.trim())
              .find(Boolean)
          : null;
      if (line) candidates.push(line);
    } catch {}
    candidates.push(join('/usr', 'local', 'bin'));
    candidates.push(join('/opt', 'homebrew', 'bin'));
    candidates.push('/usr/bin');
  }

  const seen = new Set();
  let hit = null;
  for (const raw of candidates) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    hit = tryResolved(raw);
    if (hit) break;
  }

  if (!hit && isWin) hit = scanWinGetPackageRootsForBin(hasTools);

  if (YT_DLP_DEBUG && !hit)
    console.warn('[FFmpeg] No encontrado tras revisar PATH, where, rutas típicas y WinGet/Packages');

  ffmpegBinDirMemo = hit || '';
  return ffmpegBinDirMemo;
}

/** @returns {string[]} */
function ffmpegLocationArgsForYtDlp() {
  const d = resolveFFmpegBinDir();
  return d ? ['--ffmpeg-location', d] : [];
}

/**
 * Cookies opcionales para YouTube cuando el servidor responde 403 (yt-dlp).
 * @returns {string[]}
 */
function extraYtDlpCookieArgs() {
  /** @type {string[]} */
  const out = [];
  const browser = process.env.YT_DLP_COOKIES_FROM_BROWSER?.trim();
  if (browser) {
    out.push('--cookies-from-browser', browser);
  }
  const cookiesPath = process.env.YT_DLP_COOKIES?.trim();
  if (cookiesPath) {
    try {
      if (existsSync(cookiesPath)) {
        out.push('--cookies', cookiesPath);
      } else if (YT_DLP_DEBUG) {
        console.warn('[yt-dlp] YT_DLP_COOKIES apunta a un archivo que no existe:', cookiesPath);
      }
    } catch {}
  }
  return out;
}

function ffmpegRequiredOrThrow(m) {
  if (!resolveFFmpegBinDir())
    throw new Error(
      m ||
        'FFmpeg y ffprobe no están accesibles. Instálalos (misma carpeta), añádela al PATH o define la variable FFMPEG_PATH apuntando a ffmpeg.exe (o la carpeta bin). En Windows suele funcionar con: winget install ffmpeg',
    );
}

const VIDEO_HEIGHTS = new Set(VIDEO_HEIGHTS_LIST);
const AUDIO_KBPS_VALUES = new Set(AUDIO_KBPS_LIST);

/** yt-dlp: la coma es cadena alternativa; solo debe usarse el primer id para -f a+b */
function primaryYtFormatId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.split(',')[0].split('+')[0].trim();
}

function formatIsYtDownloadableRow(f) {
  if (!f || typeof f !== 'object') return false;
  const proto = String(f.protocol ?? '').toLowerCase();
  if (proto.includes('m3u8')) return false;
  const note = `${String(f.format_note ?? '')} ${String(f.format_id ?? '')}`.toLowerCase();
  if (/\bstoryboard\b|\bthumbnail\b|\bspr\b|player_storyboard|\b(?:sb\d)\b/.test(note)) return false;
  return true;
}

function normalizeYouTubeHost(host) {
  return host.replace(/^www\./, '').toLowerCase();
}

function isYouTubeUrl(urlString) {
  try {
    const u = new URL(urlString.trim());
    const host = normalizeYouTubeHost(u.hostname);
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1).split(/[/?#]/)[0];
      return /^[\w-]{11}$/.test(id);
    }
    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'www.youtube.com'
    ) {
      if (u.pathname === '/watch') return u.searchParams.has('v');
      if (/^\/(shorts|embed|live)\/[\w-]{11}\/?/.test(u.pathname)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function extractVideoId(urlString) {
  try {
    const u = new URL(urlString.trim());
    const host = normalizeYouTubeHost(u.hostname);
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1).split(/[/?#]/)[0];
      return /^[\w-]{11}$/.test(id) ? id : null;
    }
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/\/(shorts|embed|live)\/([\w-]{11})/);
    return m ? m[2] : null;
  } catch {
    return null;
  }
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function pickMergedOutputMedia(dir, wantVideoMp4) {
  const entries = await readdir(dir);
  const outs = entries.filter((n) => /^out\./.test(n) && !n.endsWith('.part') && !n.endsWith('.ytdl'));
  if (!outs.length) throw new Error('yt-dlp no generó archivo de salida');
  const lowerMp4 = outs.find((n) => n.toLowerCase().endsWith('.mp4'));
  const lowerMp3 = outs.find((n) => n.toLowerCase().endsWith('.mp3'));
  if (wantVideoMp4 && lowerMp4) return join(dir, lowerMp4);
  if (!wantVideoMp4 && lowerMp3) return join(dir, lowerMp3);
  outs.sort((a, b) => a.localeCompare(b));
  return join(dir, outs[outs.length - 1]);
}

function assertMergedVideoContainStream(absPath, kindWasVideo) {
  if (!kindWasVideo) return;
  const fd = resolveFFmpegBinDir();
  if (!fd) return;
  const probeExe = join(fd, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const rr = spawnSync(
    probeExe,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', absPath],
    { encoding: 'utf8', windowsHide: true, timeout: 90_000 },
  );
  if (rr.status !== 0) {
    throw new Error(
      String(rr.stderr || rr.stdout || '').trim().slice(0, 280) ||
        'ffprobe no pudo validar el vídeo. Comprueba ffmpeg/ffprobe.',
    );
  }
  const txt = String(rr.stdout ?? '').trim();
  if (!txt || !/^video\b/i.test(txt)) {
    throw new Error(
      'El archivo MP4 fusionado no contiene vídeo completo — suele pasar si falla FFmpeg en la fusión o el formato no es válido.',
    );
  }
}

function parseYtDlpDownloadLine(line) {
  /** @type {{ pct?: number, etaSeconds?: number, speedLabel?: string|null }} */
  const o = {};
  const dm = line.match(/\[download\][^\n]*?(\d{1,3}(?:\.\d+)?)%/);
  if (dm) {
    const n = Number(dm[1]);
    if (!Number.isNaN(n)) o.pct = n;
  }
  const etaM = line.match(/\bETA\s+(\d{1,3}):(\d{2})(?::(\d{2}))?\b/i);
  if (etaM) {
    if (etaM[3])
      o.etaSeconds =
        Number(etaM[1]) * 3600 + Number(etaM[2]) * 60 + Number(etaM[3]);
    else o.etaSeconds = Number(etaM[1]) * 60 + Number(etaM[2]);
  }
  const sp = line.match(/\bat\s+([\d.]+\s*[^\s/]+\s*\/s)\b/i);
  if (sp) o.speedLabel = sp[1].replace(/\s+/g, '');
  return o;
}

/**
 * @param {string[]} args sin URL
 * @param {string} url
 * @param {{ needsFFmpeg?: boolean,
 *   onProgress: (pct: number, phase: string, meta?: { etaSeconds?: number | null; speedLabel?: string | null }) => void }} opt
 */
function runYtDlp(args, url, opt) {
  const needsFFmpeg = !!opt.needsFFmpeg;
  const onProgress = opt.onProgress;
  if (needsFFmpeg) ffmpegRequiredOrThrow();
  const inv = ensureYtDlp();
  return new Promise((resolve, reject) => {
    if (!inv) {
      reject(new Error('yt-dlp no está instalado o no está en el PATH. Instala yt-dlp o define YT_DLP_PATH.'));
      return;
    }
    const ffm = ffmpegLocationArgsForYtDlp();
    const fullArgs = [
      ...prefixArgs(inv),
      ...ffm,
      ...extraYtDlpCookieArgs(),
      ...args,
      '--newline',
      url,
    ];
    const child = spawn(inv.exe, fullArgs, { windowsHide: true });
    let stderr = '';
    let buf = '';

    /** @type {number} */
    let lastPct = 0;

    function feedProgress(chunk) {
      buf += chunk;
      const lines = buf.split(/\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (/^\[Merger\]/.test(line) || /^(?:Fixing|Merging formats|Deleting original)/i.test(line)) {
          lastPct = Math.max(lastPct, 92);
          onProgress(lastPct, 'merging', { etaSeconds: null, speedLabel: null });
          continue;
        }
        const pr = parseYtDlpDownloadLine(line);
        const meta =
          pr.etaSeconds != null || pr.speedLabel
            ? { etaSeconds: pr.etaSeconds ?? null, speedLabel: pr.speedLabel ?? null }
            : {};
        if (pr.pct != null && Number.isFinite(pr.pct)) {
          lastPct = Math.max(lastPct, Math.min(90, pr.pct));
          onProgress(lastPct, 'downloading', meta);
        } else if (Object.keys(meta).length) {
          onProgress(lastPct || 0, 'downloading', meta);
        }
      }
    }

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
      feedProgress(chunk);
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      feedProgress(chunk);
    });

    child.on('error', (err) => {
      const code = err && 'code' in err ? err.code : '';
      reject(new Error(`No se pudo ejecutar ${inv.label} (${code || err.message}).`));
    });
    child.on('close', (code) => {
      if (code === 0) {
        onProgress(100, 'done', {});
        resolve();
      } else {
        const msg = stderr.trim() || `yt-dlp terminó con código ${code}`;
        reject(new Error(msg));
      }
    });
  });
}

/** @param {YtDlpInvocation} inv */
function prefixArgs(inv) {
  return [...inv.prefix];
}

/**
 * @param {string} url
 * @returns {Promise<any>}
 */
function ytDlpDumpJson(url) {
  const inv = ensureYtDlp();
  if (!inv) return Promise.reject(new Error('yt-dlp no disponible'));

  return new Promise((resolve, reject) => {
    const args = [
      ...prefixArgs(inv),
      ...extraYtDlpCookieArgs(),
      '-J',
      '--no-download',
      '--no-playlist',
      '--skip-download',
      '--no-warnings',
      url,
    ];
    const child = spawn(inv.exe, args, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error((err || out || `código ${code}`).slice(0, 2000)));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error('Respuesta JSON de yt-dlp no válida'));
      }
    });
  });
}

/** @returns {number|null} */
function formatBytesEstimate(f) {
  if (typeof f.filesize === 'number' && f.filesize > 0) return f.filesize;
  if (typeof f.filesize_approx === 'number' && f.filesize_approx > 0) return f.filesize_approx;
  if (typeof f.tbr === 'number' && f.tbr > 0 && typeof f.duration === 'number' && f.duration > 0) {
    return Math.round(((f.tbr * 1000) / 8) * f.duration);
  }
  return null;
}

/** @returns {number} */
function videoMergeScoreFormat(f) {
  let s = (typeof f.height === 'number' ? f.height : 0) * 1e6;
  const vcodec = String(f.vcodec ?? '').toLowerCase();
  if (/(avc\d?|h264)/.test(vcodec)) s += 8e5;
  if (String(f.ext ?? '').toLowerCase() === 'mp4') s += 4e5;
  if (vcodec.includes('vp9')) s += 1e5;
  if (/(av01|av1)/.test(vcodec)) s += 5e4;
  s += Math.min(formatBytesEstimate(f) || 0, 5e9) / 5000;
  return s;
}

/** @returns {number} */
function audioMergeScoreFormat(f) {
  const br = typeof f.abr === 'number' ? f.abr : typeof f.tbr === 'number' ? f.tbr : 0;
  let s = br * 1e6;
  const ext = String(f.ext ?? '').toLowerCase();
  const ac = String(f.acodec ?? '').toLowerCase();
  if (ext === 'm4a' || ext === 'mp4') s += 5e8;
  if (ac.includes('aac')) s += 3e8;
  if (ext === 'webm' && ac.includes('opus')) s += 1e8;
  s += Math.min(formatBytesEstimate(f) || 0, 8e9) / 9000;
  return s;
}

/** @param {any[]} formats */
function pickBestAudioTrack(formats) {
  /** @type {any[]} */
  const audios = formats.filter((f) => {
    if (!formatIsYtDownloadableRow(f)) return false;
    const fid = primaryYtFormatId(f?.format_id);
    if (!fid) return false;
    return (
      f.acodec &&
      f.acodec !== 'none' &&
      (!f.vcodec || f.vcodec === 'none') &&
      !String(f.format_note || '').toLowerCase().includes('premium')
    );
  });
  if (!audios.length) return null;
  audios.sort((a, b) => audioMergeScoreFormat(b) - audioMergeScoreFormat(a));
  return audios[0];
}

/** @param {any[]} formats @param {number} maxH */
/** @returns {any|null} */
function pickBestVideoTrack(formats, maxH) {
  /** @type {any[]} */
  const vids = formats.filter((f) => {
    if (!formatIsYtDownloadableRow(f)) return false;
    const fid = primaryYtFormatId(f?.format_id);
    if (!fid) return false;
    return (
      typeof f.height === 'number' &&
      f.height > 0 &&
      f.height <= maxH &&
      f.vcodec &&
      f.vcodec !== 'none'
    );
  });
  if (!vids.length) return null;
  vids.sort((a, b) => videoMergeScoreFormat(b) - videoMergeScoreFormat(a));
  return vids[0];
}

function buildAnalyzePayload(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const duration = typeof info.duration === 'number' ? info.duration : 0;
  const title = typeof info.title === 'string' ? info.title : 'video';
  const audioBase = pickBestAudioTrack(formats);

  /** @type {Record<string, any>} */
  const video = {};
  for (const h of VIDEO_HEIGHTS_LIST) {
    const v = pickBestVideoTrack(formats, h);
    if (!v || !audioBase) {
      video[String(h)] = null;
      continue;
    }
    const bV = formatBytesEstimate(v);
    const bA = formatBytesEstimate(audioBase);
    const bytes =
      bV != null && bA != null ? bV + bA + Math.round((bV + bA) * 0.02) : bV ?? bA ?? null;
    video[String(h)] = {
      height: v.height,
      estimatedBytes:
        typeof bytes === 'number' ? bytes : v.height * (duration || 180) * 5000,
      formatIdVideo: primaryYtFormatId(v.format_id),
      formatIdAudio: primaryYtFormatId(audioBase.format_id),
    };
  }

  /** @type {Record<string, any>} */
  const audioOut = {};
  for (const kbps of AUDIO_KBPS_LIST) {
    if (!duration || duration <= 0) {
      audioOut[String(kbps)] = { estimatedBytes: null };
      continue;
    }
    const approx = Math.round((duration * kbps * 1000) / 8);
    audioOut[String(kbps)] = { estimatedBytes: approx };
  }

  const thumb =
    typeof info.thumbnail === 'string'
      ? info.thumbnail
      : Array.isArray(info.thumbnails) && info.thumbnails.length
        ? String(info.thumbnails[info.thumbnails.length - 1]?.url || '')
        : null;

  return {
    title,
    duration,
    thumbnail: thumb,
    video,
    audio: audioOut,
    bestaudioFormatId: audioBase ? primaryYtFormatId(audioBase.format_id) : null,
  };
}

function pruneJobs() {
  const now = Date.now();
  for (const [id, j] of downloadJobs) {
    if (j.expires < now) {
      if (j.tmpRoot) void rm(j.tmpRoot, { recursive: true, force: true }).catch(() => {});
      downloadJobs.delete(id);
    }
  }
}

setInterval(pruneJobs, 60_000).unref?.();

const app = express();
app.disable('x-powered-by');
app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      if (/^http:\/\/localhost(:\d+)?$/.test(origin) || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) {
        return cb(null, true);
      }
      return cb(null, false);
    },
  }),
);
app.use(express.json({ limit: '32kb' }));

app.get('/api/health', (_req, res) => {
  const ffBin = resolveFFmpegBinDir();
  const inv = ensureYtDlp();
  if (!inv) {
    res.status(503).json({
      ok: false,
      ytDlp: null,
      command: null,
      ffmpeg: { ok: !!ffBin, binDir: ffBin || null },
    });
    return;
  }
  try {
    const r = spawnSync(inv.exe, [...inv.prefix, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    });
    if (r.status === 0) {
      res.json({
        ok: true,
        ytDlp: inv.label,
        command: inv.label,
        ffmpeg: { ok: !!ffBin, binDir: ffBin || null },
      });
      return;
    }
  } catch {}
  res.status(503).json({
    ok: false,
    ytDlp: inv.label,
    command: inv.label,
    ffmpeg: { ok: !!ffBin, binDir: ffBin || null },
  });
});

app.post('/api/analyze', async (req, res) => {
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  if (!url || !isYouTubeUrl(url)) {
    res.status(400).json({ error: 'URL de YouTube no válida.' });
    return;
  }
  try {
    const info = await ytDlpDumpJson(url);
    const payload = buildAnalyzePayload(info);
    res.json(payload);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Error al analizar' });
  }
});

app.post('/api/download/start', async (req, res) => {
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const kind = req.body?.kind;
  if (!url || !isYouTubeUrl(url)) {
    res.status(400).json({ error: 'URL no válida.' });
    return;
  }
  const id = extractVideoId(url) || 'video';

  const inv = ensureYtDlp();
  if (!inv) {
    res.status(503).json({ error: 'yt-dlp no disponible.' });
    return;
  }

  try {
    ffmpegRequiredOrThrow();
  } catch (e) {
    res.status(503).json({
      error: e instanceof Error ? e.message : 'Instala FFmpeg (ffmpeg + ffprobe).',
    });
    return;
  }

  pruneJobs();

  const jobId = randomUUID();
  const job = {
    status: /** @type {'running'} */ ('running'),
    percent: 0,
    phase: 'starting',
    tmpRoot: null,
    filePath: null,
    suggestedFilename: null,
    contentType: null,
    error: null,
    etaSeconds: /** @type {number | null} */ (null),
    speedLabel: /** @type {string | null} */ (null),
    expires: Date.now() + 3_600_000,
    fileConsumed: false,
  };
  downloadJobs.set(jobId, job);

  res.json({ jobId });

  void (async () => {
    let tmpRoot = null;
    try {
      /** @type {string[]} */
      let args;
      let suggestedFilename;
      let contentType;

      if (kind === 'video') {
        const h = VIDEO_HEIGHTS.has(Number(req.body?.height)) ? Number(req.body.height) : 720;
        const fv = primaryYtFormatId(req.body?.formatIdVideo);
        const fa = primaryYtFormatId(req.body?.formatIdAudio);
        if (!fv || !fa) throw new Error('Analiza el video de nuevo antes de descargar (faltan formatos).');
        suggestedFilename = `${id}_${h}p.mp4`;
        contentType = 'video/mp4';
      } else if (kind === 'audio') {
        const kbps = AUDIO_KBPS_VALUES.has(Number(req.body?.kbps)) ? Number(req.body.kbps) : 128;
        const fa = primaryYtFormatId(req.body?.bestaudioFormatId);
        if (!fa) throw new Error('Analiza el video antes de descargar (falta pista de audio).');
        suggestedFilename = `${id}_audio_${kbps}kbps.mp3`;
        contentType = 'audio/mpeg';
      } else {
        throw new Error('Tipo de descarga no reconocido.');
      }

      tmpRoot = await mkdtemp(join(tmpdir(), 'ytdl-'));
      job.tmpRoot = tmpRoot;
      job.phase = 'downloading';
      const outTemplate = join(tmpRoot, 'out.%(ext)s');

      if (kind === 'video') {
        const fv = primaryYtFormatId(req.body?.formatIdVideo);
        const fa = primaryYtFormatId(req.body?.formatIdAudio);
        args = [
          '--no-playlist',
          '--no-warnings',
          '-f',
          `${fv}+${fa}`,
          '--merge-output-format',
          'mp4',
          '-o',
          outTemplate,
        ];
      } else {
        const kbps = AUDIO_KBPS_VALUES.has(Number(req.body?.kbps)) ? Number(req.body.kbps) : 128;
        const fa = primaryYtFormatId(req.body?.bestaudioFormatId);
        args = [
          '--no-playlist',
          '--no-warnings',
          '-f',
          fa,
          '-x',
          '--audio-format',
          'mp3',
          '--audio-quality',
          String(kbps),
          '-o',
          outTemplate,
        ];
      }

      await runYtDlp(args, url, {
        needsFFmpeg: true,
        onProgress(pct, phase, meta = {}) {
          job.percent = pct;
          job.phase = phase;
          if (phase === 'merging') {
            job.status = 'merging';
            job.etaSeconds = null;
            job.speedLabel = null;
            return;
          }
          if (phase === 'downloading') {
            if (typeof meta?.etaSeconds === 'number' && Number.isFinite(meta.etaSeconds)) {
              job.etaSeconds = Math.max(0, Math.round(meta.etaSeconds));
            }
            if (typeof meta?.speedLabel === 'string' && meta.speedLabel) job.speedLabel = meta.speedLabel;
          }
          if (phase === 'done') {
            job.etaSeconds = null;
            job.speedLabel = null;
          }
        },
      });

      const wantsVideoMp4 = kind === 'video';
      const filePath = await pickMergedOutputMedia(tmpRoot, wantsVideoMp4);
      await fileExists(filePath);
      assertMergedVideoContainStream(filePath, wantsVideoMp4);

      job.filePath = filePath;
      job.suggestedFilename = suggestedFilename ?? null;
      job.contentType = contentType ?? null;
      job.status = 'done';
      job.percent = 100;
      job.phase = 'done';
    } catch (e) {
      job.status = 'error';
      job.phase = 'error';
      job.error = e instanceof Error ? e.message : 'Error desconocido';
      if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      job.tmpRoot = null;
    }
  })();
});

app.get('/api/download/progress/:jobId', (req, res) => {
  const job = downloadJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Job no encontrado' });
    return;
  }
  res.json({
    status: job.status,
    percent: job.percent,
    phase: job.phase,
    etaSeconds: job.etaSeconds,
    speedLabel: job.speedLabel,
    error: job.error,
  });
});

app.get('/api/download/file/:jobId', async (req, res) => {
  const job = downloadJobs.get(req.params.jobId);
  if (!job || job.status !== 'done' || !job.filePath || !job.suggestedFilename || !job.contentType) {
    res.status(404).json({ error: 'Archivo no listo' });
    return;
  }
  if (job.fileConsumed) {
    res.status(410).json({ error: 'Descarga ya consumida' });
    return;
  }
  job.fileConsumed = true;

  const safeNameAscii = job.suggestedFilename.replace(/[^\w.-]+/g, '_');
  res.setHeader('Content-Type', job.contentType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${safeNameAscii}"; filename*=UTF-8''${encodeURIComponent(job.suggestedFilename)}`,
  );

  const stream = createReadStream(job.filePath);
  const tmpRoot = job.tmpRoot;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    stream.destroy();
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    downloadJobs.delete(req.params.jobId);
  };

  res.once('finish', cleanup);
  res.once('close', cleanup);
  stream.once('error', async (err) => {
    if (!res.headersSent) res.status(500).json({ error: err.message });
    await cleanup();
  });
  stream.pipe(res);
});

const server = app.listen(PORT, () => {
  console.log(`API lista en http://localhost:${PORT}`);
  const inv = ensureYtDlp();
  if (inv) console.log(`yt-dlp detectado: ${inv.label}`);
  else {
    console.warn(
      '[yt-dlp] No encontrado ejecutable. En Cursor/VSCode el proceso de Node suele tener un PATH distinto al de PowerShell:',
    );
    console.warn('       → Cierra todas las ventanas del editor, ábrelo de nuevo y ejecuta npm run dev; o pon YT_DLP_PATH con la ruta al yt-dlp.exe');
    console.warn('       → Comprueba: py -m yt_dlp --version en esa misma terminal desde la que lanzas npm run dev');
    if (YT_DLP_DEBUG) {
      console.warn('[YT_DLP_DEBUG] APPDATA=', process.env.APPDATA);
      console.warn('[YT_DLP_DEBUG] pip Scripts candidatos=', pipUserYtDlpExeWindows());
    }
  }
  const ffm = resolveFFmpegBinDir();
  if (ffm) console.log(`ffmpeg/ffprobe carpeta: ${ffm}`);
  else
    console.warn(
      '[ffmpeg] No encontrado. Las descargas MP4 fusionadas y la extracción MP3 necesitan ffmpeg + ffprobe. winget install ffmpeg o define FFMPEG_PATH.',
    );
});

server.timeout = 0;
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;
