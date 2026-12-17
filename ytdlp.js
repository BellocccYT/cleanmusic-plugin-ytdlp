'use strict';

/**
 * CleanMusic source plugin: yt-dlp
 *
 * USE AT YOUR OWN RESPONSIBILITY AND RISK – NUTZUNG AUF EIGENE
 * VERANTWORTUNG UND EIGENES RISIKO. Requires yt-dlp, which is NOT
 * included. Provided as is, without warranty and without support.
 *
 * Not part of CleanMusic. Copy this file into CleanMusic's plugin folder
 * (Einstellungen → Plugins → Plugin-Ordner öffnen) and enable it there.
 *
 * It does not ship yt-dlp either. If the user has installed yt-dlp
 * themselves (winget, scoop, pip, package manager, or a manually
 * downloaded binary), this plugin calls it to
 *   - search YouTube,
 *   - resolve a direct audio stream URL for in-app playback,
 *   - read a YouTube mix for recommendations.
 *
 * Optional (1.7.0, off by default): the user's own YouTube Premium cookies
 * (Firefox or an exported cookies.txt) for the premium audio formats. The
 * cookies never leave the PC; yt-dlp gets a private copy per run.
 *
 * Nothing is written to disk: yt-dlp only prints metadata (-J), the
 * audio is streamed by CleanMusic's <audio> element like any other URL.
 * Every call uses execFile with an argument array (no shell).
 */

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const IS_WIN = process.platform === 'win32';
const BIN_NAMES = IS_WIN ? ['yt-dlp.exe'] : ['yt-dlp'];

// Direct HTTPS audio only; HLS/DASH manifests can't go into <audio>.
// 1.7.0: "best" lets yt-dlp pick the highest audio quality – Opus (~130–160
// kbps) before AAC, and with cookies of a YouTube Premium account the premium
// formats (up to ~256 kbps). "aac" keeps the m4a choice of 1.6 and earlier.
const AUDIO_FORMATS = {
  best: ['bestaudio[protocol=https]', 'bestaudio[ext=m4a][protocol=https]', 'best[protocol=https][acodec!=none]'].join('/'),
  aac: ['bestaudio[ext=m4a][protocol=https]', 'bestaudio[protocol=https]', 'best[protocol=https][acodec!=none]'].join('/'),
};
const COOKIE_MODES = ['off', 'firefox', 'file'];
const PREMIUM_PAUSE_MS = 10 * 60 * 1000;
let prefs = { quality: 'best', cookies: 'off' };
let cookiesFile = null;     // cookies.txt chosen via "cookies.txt wählen …", persisted by main.js
let lastPremium = null;     // { at, premium, bitrate, id } of the last resolved stream

function audioFormat() {
  return AUDIO_FORMATS[prefs.quality] || AUDIO_FORMATS.best;
}

function cookiesActive() {
  if (prefs.cookies === 'firefox') return true;
  return prefs.cookies === 'file' && Boolean(cookiesFile) && fs.existsSync(cookiesFile);
}

// Premium audio comes from YouTube Music; the video ID is the same there.
function watchUrl(id) {
  return cookiesActive() ? `https://music.youtube.com/watch?v=${id}` : `https://www.youtube.com/watch?v=${id}`;
}

// yt-dlp writes the cookie jar back when it exits. Each run gets its own
// private copy, so parallel runs never write over the user's file or each
// other; the copy is deleted right after the run.
function withCookies(task) {
  if (!cookiesActive()) return task([]);
  if (prefs.cookies === 'firefox') return task(['--cookies-from-browser', 'firefox']);
  const copy = path.join(os.tmpdir(), `cm-ytdlp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  fs.copyFileSync(cookiesFile, copy);
  try {
    fs.chmodSync(copy, 0o600);
  } catch {
    /* Windows ignores the mode */
  }
  return Promise.resolve(task(['--cookies', copy])).finally(() => {
    fs.rm(copy, { force: true }, () => {});
  });
}

function applySettings(values) {
  const next = values || {};
  const quality = AUDIO_FORMATS[next.quality] ? next.quality : 'best';
  const cookies = COOKIE_MODES.includes(next.cookies) ? next.cookies : 'off';
  if (quality !== prefs.quality || cookies !== prefs.cookies) {
    streamCache.clear();
    lastPremium = null;
  }
  prefs = { quality, cookies };
}

const BASE_ARGS = ['--no-warnings', '--no-progress', '--socket-timeout', '15'];

let status = null;          // { found, path, version, custom, error }
let customPath = null;      // set via the file picker, persisted by main.js
let extraPathDirs = [];     // fresh PATH entries (Windows registry) for yt-dlp + JS runtime
let userAgent = null;       // same UA as the <audio> element
let fetchImpl = (...args) => fetch(...args);

let pythonFailed = false;    // the Python module failed where the EXE worked → EXE for this session

const streamCache = new Map(); // videoId -> stream info
const matchCache = new Map();  // "artist|title" -> videoId
const inflight = new Map();    // key -> Promise

/* ------------------------------------------------------------------ *
 * Locating the binary
 * ------------------------------------------------------------------ */

function readRegistryPath(hive) {
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', hive, '/v', 'Path'],
      { windowsHide: true, timeout: 5000, encoding: 'utf8' },
      (error, stdout) => {
        if (error || !stdout) return resolve([]);
        const match = stdout.match(/Path\s+REG(?:_EXPAND)?_SZ\s+(.+)/i);
        if (!match) return resolve([]);
        const expanded = match[1]
          .trim()
          .replace(/%([^%]+)%/g, (_, name) => process.env[name] || `%${name}%`);
        resolve(expanded.split(';').map((dir) => dir.trim()).filter(Boolean));
      }
    );
  });
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function wingetPackageDirs(prefix) {
  const root = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  return listDir(root)
    .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().startsWith(prefix))
    .map((entry) => path.join(root, entry.name));
}

function pythonScriptDirs() {
  const dirs = [];
  const roots = [
    path.join(process.env.APPDATA || '', 'Python'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python'),
  ];

  for (const root of roots) {
    for (const entry of listDir(root)) {
      if (entry.isDirectory() && /^Python\d+/i.test(entry.name)) {
        dirs.push(path.join(root, entry.name, 'Scripts'));
      }
    }
  }

  return dirs;
}

async function searchDirs() {
  const home = os.homedir();
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);

  if (IS_WIN) {
    // An app started before `winget install` still has the old PATH.
    const fresh = [
      ...(await readRegistryPath('HKCU\\Environment')),
      ...(await readRegistryPath(
        'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
      )),
    ];
    extraPathDirs = fresh.filter((dir) => !dirs.includes(dir));

    dirs.push(
      ...fresh,
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links'),
      ...wingetPackageDirs('yt-dlp.yt-dlp'),
      path.join(home, 'scoop', 'shims'),
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'),
      ...pythonScriptDirs()
    );
  } else {
    dirs.push(
      path.join(home, '.local', 'bin'),
      path.join(home, 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/snap/bin'
    );
  }

  return Array.from(new Set(dirs));
}

async function candidates() {
  const out = [];
  if (customPath) out.push(customPath);

  for (const dir of await searchDirs()) {
    for (const name of BIN_NAMES) out.push(path.join(dir, name));
  }

  return Array.from(new Set(out)).filter((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

function childEnv() {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };

  // Let yt-dlp find its JS runtime (Deno) even if it was installed
  // after CleanMusic started.
  const extra = [...extraPathDirs];
  if (IS_WIN) extra.push(...wingetPackageDirs('denoland.deno'));

  if (extra.length) {
    const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
    env[key] = [env[key] || '', ...extra].filter(Boolean).join(path.delimiter);
  }

  return env;
}

function execBin(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
        env: childEnv(),
      },
      (error, stdout, stderr) => {
        if (error) {
          const lines = String(stderr || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          const errorLine = lines.reverse().find((line) => line.startsWith('ERROR:'));
          const message = errorLine
            ? errorLine.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '')
            : error.killed
              ? 'yt-dlp hat zu lange gebraucht'
              : error.message;
          reject(new Error(message));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function probe(file) {
  const stdout = await execBin(file, ['--version'], 20000);
  const version = String(stdout).trim().split(/\s+/)[0];
  if (!/^\d{4}\.\d{2}\.\d{2}/.test(version)) throw new Error('Keine yt-dlp-Version erkannt');
  return version;
}

let detecting = null;

function detect(force = false) {
  if (status && !force) return Promise.resolve(status);
  if (detecting) return detecting;

  detecting = runDetect().finally(() => {
    detecting = null;
  });
  return detecting;
}

// "python -m yt_dlp" starts in ~1.5 s, the one-file EXE unpacks itself on
// every call (~3.5 s). Used only when it is at least as new as the EXE.
const PYTHON_CANDIDATES = IS_WIN ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]];

async function probePython() {
  for (const [bin, pre] of PYTHON_CANDIDATES) {
    try {
      const stdout = await execBin(bin, [...pre, '-m', 'yt_dlp', '--version'], 15000);
      const version = String(stdout).trim().split(/\s+/)[0];
      if (/^\d{4}\.\d{2}\.\d{2}/.test(version)) return { bin, pre: [...pre, '-m', 'yt_dlp'], version };
    } catch {
      /* next candidate */
    }
  }
  return null;
}

async function runDetect() {
  let lastError = null;
  pythonFailed = false;
  const python = customPath ? null : await probePython();
  for (const file of await candidates()) {
    try {
      const version = await probe(file);
      const custom = Boolean(customPath) && file === customPath;
      status = {
        found: true,
        path: file,
        version,
        custom,
        error: null,
        fast: !custom && python && python.version >= version ? python : null,
        pythonVersion: python ? python.version : null,
      };
      return status;
    } catch (error) {
      lastError = error;
    }
  }

  if (python) {
    status = { found: true, path: null, version: python.version, custom: false, error: null, fast: python, pythonVersion: python.version };
    return status;
  }

  status = {
    found: false,
    path: null,
    version: null,
    custom: false,
    error: customPath && lastError ? lastError.message : null,
  };
  return status;
}

function setCustomPath(file) {
  customPath = typeof file === 'string' && file ? file : null;
  status = null;
}

async function validateBinary(file) {
  if (typeof file !== 'string' || !file) throw new Error('Keine Datei gewählt');
  const base = path.basename(file).toLowerCase();
  if (!/^yt-dlp([_.-][\w.-]*)?(\.exe)?$/.test(base)) {
    throw new Error('Das sieht nicht nach yt-dlp aus (Dateiname muss mit „yt-dlp“ beginnen).');
  }
  return probe(file);
}

function runners(current) {
  const exe = current.path ? { bin: current.path, pre: [] } : null;
  if (current.fast && !(pythonFailed && exe)) return [current.fast, exe].filter(Boolean);
  return [exe].filter(Boolean);
}

async function run(args, timeoutMs = 60000) {
  const current = await detect();
  if (!current.found) throw new Error('yt-dlp ist nicht installiert');
  const [first, second] = runners(current);
  try {
    return await execBin(first.bin, [...first.pre, ...BASE_ARGS, ...args], timeoutMs);
  } catch (error) {
    if (!second) throw error;
    const stdout = await execBin(second.bin, [...second.pre, ...BASE_ARGS, ...args], timeoutMs);
    pythonFailed = true; // the EXE could, the Python module could not
    return stdout;
  }
}

function stderrError(stderr, fallback) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = lines.reverse().find((line) => line.startsWith('ERROR:'));
  return new Error(errorLine ? errorLine.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '') : fallback);
}

// Like execBin, but hands every stdout line over as soon as it arrives
// (yt-dlp -j prints one JSON line per finished video).
function spawnLines(bin, args, timeoutMs, onLine) {
  return new Promise((resolveRun, rejectRun) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, env: childEnv() });
    } catch (error) {
      rejectRun(error);
      return;
    }
    let buffer = '';
    let stderr = '';
    let lines = 0;
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill();
    }, timeoutMs);
    const emit = (line) => {
      if (!line) return;
      lines += 1;
      try {
        onLine(line);
      } catch {
        /* ignore a bad line */
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        emit(buffer.slice(0, index).trim());
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-20000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      emit(buffer.trim());
      if (code === 0) {
        resolveRun(lines);
        return;
      }
      const error = stderrError(stderr, killed ? 'yt-dlp hat zu lange gebraucht' : `yt-dlp beendet mit Code ${code}`);
      error.lines = lines;
      error.stderr = stderr;
      rejectRun(error);
    });
  });
}

async function runLines(args, timeoutMs, onLine) {
  const current = await detect();
  if (!current.found) throw new Error('yt-dlp ist nicht installiert');
  const [first, second] = runners(current);
  try {
    return await spawnLines(first.bin, [...first.pre, ...BASE_ARGS, ...args], timeoutMs, onLine);
  } catch (error) {
    if (!second || error.lines) throw error;
    const lines = await spawnLines(second.bin, [...second.pre, ...BASE_ARGS, ...args], timeoutMs, onLine);
    if (lines) pythonFailed = true;
    return lines;
  }
}

/* Stream info for several videos in one process: calls that arrive within
 * 120 ms share one yt-dlp start, and every video is handed over as soon as
 * its line is printed (the first one never waits for the others). */
const pendingInfo = new Map(); // videoId -> { resolve, reject, promise }
let infoTimer = null;
const INFO_BATCH = 3;

function fetchInfo(id) {
  const known = pendingInfo.get(id);
  if (known) return known.promise;
  let done;
  let fail;
  const promise = new Promise((resolveInfo, rejectInfo) => {
    done = resolveInfo;
    fail = rejectInfo;
  });
  pendingInfo.set(id, { resolve: done, reject: fail, promise });
  if (!infoTimer) infoTimer = setTimeout(flushInfo, 120);
  return promise;
}

function flushInfo() {
  infoTimer = null;
  const batch = Array.from(pendingInfo.entries()).slice(0, INFO_BATCH);
  batch.forEach(([id]) => pendingInfo.delete(id));
  if (pendingInfo.size) infoTimer = setTimeout(flushInfo, 0);
  if (batch.length) runInfoBatch(batch).catch(() => {});
}

// Why a fetch with cookies failed, in words for the plugin card.
function premiumFailure(error) {
  const text = `${(error && error.stderr) || ''}\n${(error && error.message) || ''}`;
  // With --no-warnings only "Requested format is not available" is left: signed
  // in, that almost always means the JS challenge was not solved.
  if (/challenge|signature solving|javascript runtime|\bEJS\b|deno|requested format is not available|only images/i.test(text)) {
    return 'yt-dlp kann YouTubes Prüfung für angemeldete Abrufe nicht lösen – yt-dlp aktualisieren';
  }
  if (/could not (find|copy|open)[^\n]*cookie|cookies? database|failed to decrypt|permission denied/i.test(text)) {
    return prefs.cookies === 'firefox' ? 'Firefox-Cookies nicht lesbar' : 'cookies.txt nicht lesbar';
  }
  if (/sign in to confirm|no longer valid|rotated|login required|log in/i.test(text)) {
    return 'Anmeldung abgelaufen – bei music.youtube.com neu anmelden bzw. cookies.txt neu exportieren';
  }
  return 'Abruf mit Cookies fehlgeschlagen';
}

async function runInfoBatch(batch, plain = false) {
  const waiting = new Map(batch);
  // After a failed signed-in fetch, skip Premium for 10 minutes so every
  // title does not wait for the same failure ("Erneut suchen" tries again).
  const paused = Boolean(lastPremium && lastPremium.failed && Date.now() - lastPremium.at < PREMIUM_PAUSE_MS);
  const signedIn = !plain && cookiesActive() && !paused;
  let failure = null;
  const run = (cookieArgs) =>
    runLines(
      [
        '-j',
        '--no-playlist',
        '--ignore-errors',
        ...cookieArgs,
        '-f',
        audioFormat(),
        '--extractor-args',
        'youtube:skip=hls,translated_subs',
        '--',
        ...batch.map(([id]) => (signedIn ? watchUrl(id) : `https://www.youtube.com/watch?v=${id}`)),
      ],
      60000 + batch.length * 30000,
      (line) => {
        const info = JSON.parse(line);
        const entry = waiting.get(info && info.id);
        if (!entry) return;
        waiting.delete(info.id);
        info.cmSignedIn = signedIn;
        entry.resolve(info);
      }
    );
  try {
    await (signedIn ? withCookies(run) : run([]));
  } catch (error) {
    failure = error;
  }
  // 1.7.1: if the signed-in fetch gives no audio (outdated yt-dlp, expired
  // login, unreadable cookies), the same videos play without Premium.
  if (signedIn && waiting.size) {
    lastPremium = { at: Date.now(), premium: false, failed: true, reason: premiumFailure(failure), bitrate: 0, id: '' };
    return runInfoBatch(Array.from(waiting.entries()), true);
  }
  for (const entry of waiting.values()) entry.reject(failure || new Error('Kein direkt abspielbarer Audio-Stream gefunden'));
}

/* ------------------------------------------------------------------ *
 * Metadata helpers
 * ------------------------------------------------------------------ */

const TITLE_NOISE = new RegExp(
  [
    'official\\s*(music\\s*)?(video|audio|visuali[sz]er|lyric\\s*video|hd\\s*video|4k\\s*video)',
    'music\\s*video',
    'lyric(s)?(\\s*video)?',
    'audio',
    'visuali[sz]er',
    'video\\s*oficial',
    'clip\\s*officiel',
    'offizielles\\s*(musik)?video',
    'hd|hq|4k',
    'remastered(\\s*\\d{4})?(\\s*hd)?',
  ]
    .map((part) => `[\\(\\[]\\s*(?:${part})\\s*[\\)\\]]`)
    .join('|'),
  'gi'
);

function cleanTitle(title) {
  return String(title || '')
    .replace(TITLE_NOISE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+[-–—|]\s*$/, '')
    .trim();
}

function cleanChannel(name) {
  return String(name || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .replace(/\s*Official$/i, '')
    .trim();
}

function splitArtistTitle(rawTitle, channel) {
  const title = String(rawTitle || '');
  const match = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);

  if (match) {
    return { artist: match[1].trim(), title: cleanTitle(match[2]) };
  }

  return { artist: cleanChannel(channel), title: cleanTitle(title) };
}

function thumbnailFor(id) {
  return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

function normalizeVideo(entry) {
  if (!entry || !VIDEO_ID.test(String(entry.id || ''))) return null;
  if (entry.live_status === 'is_live' || entry.live_status === 'is_upcoming') return null;

  const channel = entry.channel || entry.uploader || '';
  const parsed = splitArtistTitle(entry.title, channel);

  return {
    id: entry.id,
    title: parsed.title || entry.title || 'Unbekannt',
    artist: parsed.artist,
    rawTitle: entry.title || '',
    channel: cleanChannel(channel),
    duration: Number(entry.duration) || 0,
    artwork: thumbnailFor(entry.id),
    link: `https://music.youtube.com/watch?v=${entry.id}`,
  };
}

function normKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(feat|ft|featuring)\b.*$/g, '')
    .replace(/[^a-z0-9äöüß]+/g, ' ')
    .trim();
}

function words(value) {
  return normKey(value).split(' ').filter((word) => word.length > 1);
}

/* ------------------------------------------------------------------ *
 * Search, stream resolution, matching, mixes
 * ------------------------------------------------------------------ */

// Marked as AI in title, channel, description or tags (only what uploaders say).
const AI_HINT = /(^|[^\p{L}\p{N}])(ai[- ]generated|generated (?:by|with) ai|ai cover|ai music|ai song|ki[- ]generiert|mit ki (?:erstellt|generiert)|suno|udio|#ai|aimusic|artificial intelligence|künstliche intelligenz)(?=$|[^\p{L}\p{N}])/iu;

function aiHintFor(...parts) {
  return parts.some((part) => AI_HINT.test(Array.isArray(part) ? part.join(' ') : String(part || '')));
}

function withHints(item, info = {}) {
  if (!item) return null;
  item.aiHint = aiHintFor(info.title || item.rawTitle, item.channel, info.description, info.tags);
  if (/creative commons/i.test(String(info.license || ''))) item.license = 'cc-by';
  return item;
}

async function search(query, limit = 15, options = {}) {
  const term = String(query || '').trim().slice(0, 120);
  if (!term) return [];

  const count = Math.max(1, Math.min(30, Number(limit) || 15));
  // YouTube's own "Creative Commons" filter (sp=EgIwAQ==) for the Cutter mode.
  const source = options.creativeCommons
    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(term)}&sp=EgIwAQ%3D%3D`
    : `ytsearch${count}:${term}`;
  const args = options.creativeCommons
    ? ['--flat-playlist', '-J', '-I', `1:${count}`, '--', source]
    : ['--flat-playlist', '-J', '--', source];
  const json = JSON.parse(await run(args, 45000));
  const entries = Array.isArray(json.entries) ? json.entries : [];

  return entries
    .map((entry) => withHints(normalizeVideo(entry), entry))
    .filter(Boolean)
    .map((item) => (options.creativeCommons ? Object.assign(item, { license: 'cc-by' }) : item));
}

// One video from a link (song requests): youtube.com/watch?v=…, youtu.be/…,
// music.youtube.com/watch?v=…, youtube.com/shorts/…
function videoIdFromUrl(input) {
  let parsed;
  try {
    parsed = new URL(String(input || '').trim());
  } catch {
    throw new Error('Kein gültiger YouTube-Link.');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('Nur HTTPS-Links von YouTube.');
  let id = '';
  if (host === 'youtu.be') id = parsed.pathname.slice(1).split('/')[0];
  else if (['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
    const shorts = parsed.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})/);
    id = shorts ? shorts[1] : parsed.searchParams.get('v') || '';
  } else throw new Error('Nur Links von YouTube oder YouTube Music.');
  if (!VIDEO_ID.test(id)) throw new Error('Der Link enthält keine gültige Video-ID.');
  return id;
}

// Cutter mode: download ONLY when YouTube itself lists the video as Creative
// Commons (checked per video, not just via the search filter). m4a, no conversion.
async function download(id, options = {}) {
  if (!VIDEO_ID.test(String(id || ''))) throw new Error('Ungültige Video-ID');
  const dir = String(options.dir || '');
  if (!dir || !path.isAbsolute(dir)) throw new Error('Kein Zielordner');
  const info = await fetchInfo(id);
  const license = String(info.license || '');
  if (!/creative commons/i.test(license)) {
    throw new Error('Dieses Video ist bei YouTube nicht als Creative Commons gekennzeichnet – kein Download.');
  }
  const item = normalizeVideo(info) || { title: info.title || id, artist: info.channel || '' };
  const stem = `${item.artist ? `${item.artist} - ` : ''}${item.title}`
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || id;
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${stem}.m4a`);
  await run(
    ['--no-playlist', '--no-part', '--force-overwrites', '-f', 'bestaudio[ext=m4a]', '-o', target, '--', `https://www.youtube.com/watch?v=${id}`],
    300000
  );
  if (!fs.existsSync(target)) throw new Error('Download fehlgeschlagen');
  return {
    file: target,
    title: item.title,
    artist: item.artist || info.channel || '',
    license,
    link: `https://www.youtube.com/watch?v=${id}`,
  };
}

async function lookup(input) {
  const id = videoIdFromUrl(input);
  const info = await fetchInfo(id);
  const item = withHints(normalizeVideo(info), info);
  if (!item) throw new Error('Dieses Video lässt sich nicht abspielen.');
  return item;
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * Freshly extracted googlevideo URLs often answer the very first request
 * with 403 and work a second later. <audio> never retries, so we touch
 * the URL with a tiny range request until it answers 2xx.
 */
async function warmUp(url, budgetMs = 15000) {
  const started = Date.now();

  for (let attempt = 0; Date.now() - started < budgetMs; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);

    try {
      const headers = { Range: 'bytes=0-1' };
      if (userAgent) headers['User-Agent'] = userAgent;
      const response = await fetchImpl(url, { headers, signal: controller.signal });
      try {
        await response.arrayBuffer();
      } catch {
        /* body not needed */
      }
      if (response.ok) return true;
      if (response.status !== 403 && response.status !== 429 && response.status < 500) return false;
    } catch {
      /* network hiccup – retry */
    } finally {
      clearTimeout(timer);
    }

    await sleep(Math.min(1500, 500 + attempt * 200));
  }
  return false;
}

function expiryOf(url) {
  try {
    const expire = Number(new URL(url).searchParams.get('expire'));
    if (Number.isFinite(expire) && expire > 0) return expire * 1000;
  } catch {
    /* fall through */
  }
  return Date.now() + 2 * 60 * 60 * 1000;
}

async function resolve(id, force = false) {
  if (!VIDEO_ID.test(String(id || ''))) throw new Error('Ungültige Video-ID');

  const cached = streamCache.get(id);
  if (!force && cached && cached.expires - Date.now() > 5 * 60 * 1000) return cached;

  const key = `resolve:${id}`;
  if (!force && inflight.has(key)) return inflight.get(key);

  const task = (async () => {
    const info = await fetchInfo(id);
    let url = info.url;

    if (!url && Array.isArray(info.requested_formats)) {
      const audioFormat = info.requested_formats.find((format) => format.acodec !== 'none');
      url = audioFormat && audioFormat.url;
    }

    if (!url || !/^https:\/\//i.test(url)) {
      throw new Error('Kein direkt abspielbarer Audio-Stream gefunden');
    }

    // Some signed media URLs only accept requests that look like a normal
    // YouTube client. CleanMusic applies these headers to the <audio> request.
    const site = info.cmSignedIn ? 'https://music.youtube.com' : 'https://www.youtube.com';
    const headers = { Referer: `${site}/`, Origin: site };
    if (userAgent) headers['User-Agent'] = userAgent;

    // 1.6.0: the audio-only versions with their quality. CleanMusic shows the
    // bit rate and lets the user pick one ("Qualität"). Only direct HTTPS
    // formats in the language of the chosen one, no DRC duplicates.
    const formats = Array.isArray(info.formats) ? info.formats : [];
    const chosen =
      formats.find((format) => format && format.url === url) ||
      (Array.isArray(info.requested_formats) ? info.requested_formats.find((format) => format && format.url === url) : null) ||
      info;
    const qualityOf = (format) => {
      const out = {};
      const codec = String(format.acodec || '').split('.')[0].toLowerCase();
      if (codec && codec !== 'none') out.codec = codec;
      const bitrate = Math.round(Number(format.abr) || 0);
      if (bitrate > 0) out.bitrate = bitrate;
      const rate = Math.round(Number(format.asr) || 0);
      if (rate > 0) out.sampleRate = rate;
      const channels = Math.round(Number(format.audio_channels) || 0);
      if (channels > 0) out.channels = channels;
      return out;
    };
    const variants = [];
    formats
      .filter(
        (format) =>
          format &&
          format.acodec &&
          format.acodec !== 'none' &&
          (!format.vcodec || format.vcodec === 'none') &&
          /^https:\/\//i.test(String(format.url || '')) &&
          (!format.protocol || format.protocol === 'https') &&
          !/drc/i.test(String(format.format_id || '')) &&
          (!chosen.language || !format.language || format.language === chosen.language)
      )
      .forEach((format) => {
        if (variants.some((item) => item.url === format.url)) return;
        variants.push({ url: format.url, id: String(format.format_id || '').slice(0, 24), ...qualityOf(format) });
      });
    variants.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

    // Alternate URLs if the first one is rejected: the next best versions
    // first (1.7.0 – before, the worst came first), then anything audio.
    const alternates = [];
    const addAlternate = (candidate) => {
      if (!candidate || !/^https:\/\//i.test(candidate) || candidate === url) return;
      if (!alternates.includes(candidate)) alternates.push(candidate);
    };
    variants.forEach((item) => addAlternate(item.url));
    (Array.isArray(info.requested_formats) ? info.requested_formats : []).forEach((format) => addAlternate(format && format.url));
    formats
      .filter((format) => format && format.acodec !== 'none' && (!format.vcodec || format.vcodec === 'none'))
      .forEach((format) => addAlternate(format.url));

    // Premium audio (YouTube Music, Premium account): 141 (AAC 256), 774
    // (Opus ~256) or anything above 200 kbps.
    const quality = qualityOf(chosen);
    const premium = /^(141|774)(-|$)/.test(String(chosen.format_id || '')) || (quality.bitrate || 0) > 200;
    if (info.cmSignedIn) lastPremium = { at: Date.now(), premium, bitrate: quality.bitrate || 0, id: String(chosen.format_id || '') };

    const parsed = splitArtistTitle(info.title, info.channel || info.uploader);
    const result = {
      id,
      url,
      headers,
      alternates: alternates.slice(0, 3),
      ...quality,
      variants: variants.length > 1 ? variants.slice(0, 8) : [],
      expires: expiryOf(url),
      duration: Number(info.duration) || 0,
      title: info.track || parsed.title || info.title || '',
      artist:
        (Array.isArray(info.artists) && info.artists.join(', ')) ||
        info.artist ||
        parsed.artist ||
        '',
      artwork: thumbnailFor(id),
      format: [chosen.ext || info.ext, chosen.acodec || info.acodec, quality.bitrate ? `${quality.bitrate} kbps` : '', premium ? 'Premium' : '']
        .filter(Boolean)
        .join(' · '),
      warm: false,
    };

    result.warm = await warmUp(url);
    streamCache.set(id, result);
    return result;
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

const UNWANTED = [
  'live', 'cover', 'karaoke', 'instrumental', 'remix', 'sped up', 'slowed',
  'reverb', 'nightcore', '8d', 'reaction', 'tutorial', 'lesson', 'piano version',
  'acoustic', 'extended', 'mashup', 'bass boosted', '1 hour', '10 hours',
].map((word) => ({ word, pattern: new RegExp(`\\b${word}\\b`, 'i') }));

function scoreCandidate(candidate, wanted) {
  const haystack = normKey(`${candidate.rawTitle} ${candidate.channel}`);
  const rawLower = String(candidate.rawTitle || '').toLowerCase();
  let score = 0;

  const titleWords = words(wanted.title);
  if (titleWords.length) {
    const hits = titleWords.filter((word) => haystack.includes(word)).length;
    score += (hits / titleWords.length) * 40;
    if (hits === 0) score -= 40;
  }

  const artistWords = words(wanted.artist);
  if (artistWords.length) {
    const hits = artistWords.filter((word) => haystack.includes(word)).length;
    score += (hits / artistWords.length) * 25;
  }

  if (wanted.duration && candidate.duration) {
    const diff = Math.abs(candidate.duration - wanted.duration);
    if (diff <= 3) score += 30;
    else if (diff <= 8) score += 20;
    else if (diff <= 20) score += 6;
    else if (diff > 60) score -= 35;
  }

  if (/official audio|provided to youtube/.test(rawLower)) score += 10;
  else if (/official (music )?video/.test(rawLower)) score += 5;

  const wantedText = `${wanted.title} ${wanted.album || ''}`;
  for (const { pattern } of UNWANTED) {
    if (pattern.test(rawLower) && !pattern.test(wantedText)) score -= 25;
  }

  if (candidate.duration > 20 * 60) score -= 50;
  return score;
}

async function match(track, force = false) {
  const title = String((track && track.title) || '').trim().slice(0, 160);
  const artist = String((track && track.artist) || '').trim().slice(0, 160);
  if (!title) throw new Error('Kein Titel zum Suchen');

  // Ids CleanMusic found unusable (e.g. an upload whose sound was muted).
  const exclude = new Set(
    (Array.isArray(track && track.exclude) ? track.exclude : []).filter((ref) => VIDEO_ID.test(String(ref)))
  );

  const key = `${normKey(artist)}|${normKey(title)}`;
  const cachedId = !force && matchCache.get(key);
  if (cachedId && !exclude.has(cachedId)) return { ...(await resolve(cachedId)), matchedTitle: null };

  const inflightKey = `match:${key}:${exclude.size}`;
  if (!force && inflight.has(inflightKey)) return inflight.get(inflightKey);

  const task = (async () => {
    const results = await search(artist ? `${artist} - ${title}` : title, 8);
    const wanted = {
      title,
      artist,
      album: (track && track.album) || '',
      duration: Number(track && track.duration) || 0,
    };

    const ranked = results
      .filter((candidate) => !exclude.has(candidate.id))
      .map((candidate) => ({ candidate, score: scoreCandidate(candidate, wanted) }))
      .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    if (!best || best.score < 25) {
      throw new Error('Kein passender voller Titel auf YouTube gefunden');
    }

    matchCache.set(key, best.candidate.id);
    const stream = await resolve(best.candidate.id, force);
    return { ...stream, matchedTitle: best.candidate.rawTitle };
  })();

  inflight.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inflight.delete(inflightKey);
  }
}

async function mix(id, limit = 12) {
  if (!VIDEO_ID.test(String(id || ''))) return [];
  const count = Math.max(2, Math.min(25, Number(limit) || 12));

  const stdout = await run(
    [
      '--flat-playlist',
      '-J',
      '-I',
      `1:${count + 1}`,
      '--',
      `https://www.youtube.com/watch?v=${id}&list=RD${id}`,
    ],
    45000
  );

  const json = JSON.parse(stdout);
  const entries = Array.isArray(json.entries) ? json.entries : [];
  return entries
    .map(normalizeVideo)
    .filter((video) => video && video.id !== id && (!video.duration || video.duration < 15 * 60));
}

// YouTube Music chart playlist (public): Top 100 Songs Global.
const CHARTS_LIST = 'PL4fGSI1pDJn6puJdseH2Rt9sMvt9E2M4i';
const CHARTS_TTL = 3 * 60 * 60 * 1000;
let chartsCache = null; // { at, items }
let chartsTask = null;

async function charts(limit = 30) {
  const count = Math.max(5, Math.min(50, Number(limit) || 30));
  if (chartsCache && Date.now() - chartsCache.at < CHARTS_TTL && chartsCache.items.length >= count) {
    return chartsCache.items.slice(0, count);
  }
  if (!chartsTask) {
    chartsTask = (async () => {
      const stdout = await run(
        ['--flat-playlist', '-J', '-I', `1:${count}`, '--', `https://www.youtube.com/playlist?list=${CHARTS_LIST}`],
        60000
      );
      const json = JSON.parse(stdout);
      const items = (Array.isArray(json.entries) ? json.entries : []).map(normalizeVideo).filter(Boolean);
      chartsCache = { at: Date.now(), items };
      return items;
    })().finally(() => {
      chartsTask = null;
    });
  }
  return (await chartsTask).slice(0, count);
}

function playlistUrl(input) {
  let parsed;
  try {
    parsed = new URL(String(input || ''));
  } catch {
    throw new Error('Bitte einen gültigen YouTube-Playlist-Link eingeben.');
  }
  const allowedHosts = new Set(['music.youtube.com', 'www.youtube.com', 'youtube.com', 'm.youtube.com']);
  if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname) || parsed.username || parsed.password) {
    throw new Error('Für den Playlist-Import sind nur HTTPS-Links von YouTube Music oder YouTube erlaubt.');
  }
  const listId = parsed.searchParams.get('list') || '';
  if (!/^[A-Za-z0-9_-]{10,64}$/.test(listId)) {
    throw new Error('Der YouTube-Playlist-Link enthält keine gültige Playlist-ID.');
  }
  return `https://www.youtube.com/playlist?list=${listId}`;
}

async function playlist(input) {
  const url = playlistUrl(input);
  const stdout = await run(
    ['--flat-playlist', '-J', '-I', '1:2000', '--', url],
    120000
  );
  const json = JSON.parse(stdout);
  const items = (Array.isArray(json.entries) ? json.entries : [])
    .map(normalizeVideo)
    .filter(Boolean);
  return {
    name: String(json.title || 'YouTube Music Playlist').slice(0, 100),
    items,
  };
}

/* ------------------------------------------------------------------ *
 * CleanMusic plugin API (v1)
 * ------------------------------------------------------------------ */

let context = null;

function withRef(stream) {
  return Object.assign({}, stream, { refId: stream.id });
}

function qualityStatus() {
  const parts = [prefs.quality === 'aac' ? 'AAC/m4a' : 'beste Qualität (Opus bevorzugt)'];
  if (prefs.cookies === 'firefox') parts.push('Premium-Cookies aus Firefox');
  if (prefs.cookies === 'file') parts.push(cookiesActive() ? 'Premium-Cookies aus cookies.txt' : 'cookies.txt fehlt – „cookies.txt wählen …“');
  return parts.join(' · ');
}

function premiumStatus() {
  if (!cookiesActive() || !lastPremium) return '';
  if (lastPremium.failed) {
    return ` · Premium-Abruf fehlgeschlagen: ${lastPremium.reason} – Titel laufen solange ohne Premium (neuer Versuch nach „Erneut suchen“ oder in 10 Minuten)`;
  }
  if (lastPremium.premium) return ` · Premium-Audio aktiv (zuletzt ${lastPremium.bitrate} kbps)`;
  return ' · Zuletzt kein Premium-Audio – Premium-Konto, Anmeldung bei YouTube Music und Cookies prüfen';
}

module.exports = {
  apiVersion: 2,
  id: 'ytdlp',
  name: 'yt-dlp',
  version: '1.7.1',

  // 1.7.0: quality and optional YouTube Premium with the user's own cookies.
  settings: [
    {
      id: 'quality',
      type: 'select',
      label: 'Audio-Qualität',
      default: 'best',
      options: [
        { value: 'best', label: 'Beste – Opus bevorzugt (ca. 130–160 kbps)' },
        { value: 'aac', label: 'AAC/m4a wie bis 1.6 (ca. 130 kbps)' },
      ],
      help:
        'Opus klingt bei gleicher Bitrate besser als AAC. Spielt ein Titel nicht, versucht CleanMusic ' +
        'automatisch die nächste Fassung; sonst hier auf AAC stellen.',
    },
    {
      id: 'cookies',
      type: 'select',
      label: 'YouTube Premium (bis ca. 256 kbps)',
      default: 'off',
      options: [
        { value: 'off', label: 'Aus' },
        { value: 'firefox', label: 'Cookies aus Firefox' },
        { value: 'file', label: 'cookies.txt (über „cookies.txt wählen …“)' },
      ],
      help:
        'Nur mit deinem eigenen YouTube-Premium-Konto, in Firefox bzw. beim Export bei music.youtube.com ' +
        'angemeldet. Chrome/Edge sperren das Auslesen unter Windows – dort eine cookies.txt exportieren. ' +
        'Cookies sind so geheim wie dein Passwort: Die Datei bleibt bei dir, yt-dlp bekommt je Abruf eine ' +
        'Kopie, die danach gelöscht wird. Risiko: YouTube kann Abrufe mit Cookies erkennen und Konto oder ' +
        'IP einschränken. Auf eigene Verantwortung.',
    },
  ],

  async onSettings(values) {
    applySettings(values);
  },
  description:
    'Sucht auf YouTube und spielt volle Titel über ein lokal installiertes yt-dlp ab. ' +
    'Gleicht auf Wunsch Apple-Music-/Deezer-Vorschauen mit dem passenden Upload ab. ' +
    'Benötigt yt-dlp (nicht enthalten).',
  source: { id: 'youtube', label: 'YouTube' },
  help:
    'yt-dlp selbst installieren – Windows: winget install yt-dlp.yt-dlp (bringt Deno als ' +
    'JS-Runtime mit). Linux/macOS: Paketmanager, pipx install yt-dlp oder Homebrew, plus Deno. ' +
    'Danach „Erneut suchen“.',
  notice:
    'Nutzung auf eigene Verantwortung und eigenes Risiko. yt-dlp wird benötigt und ist nicht ' +
    'enthalten – dieses Plugin ruft nur das yt-dlp auf, das du selbst installiert hast. YouTube ' +
    'erlaubt in seinen Nutzungsbedingungen keinen Zugriff über Drittprogramme wie yt-dlp. ' +
    'Streams werden nicht gespeichert; heruntergeladen wird nur, was YouTube selbst als ' +
    'Creative Commons kennzeichnet (Cutter-Modus). Die optionale Premium-Funktion nutzt Cookies ' +
    'deines eigenen YouTube-Kontos – ebenfalls auf eigenes Risiko. Kein offizieller Teil von CleanMusic.',
  links: [{ label: 'yt-dlp installieren', url: 'https://github.com/yt-dlp/yt-dlp/wiki/Installation' }],
  actions: [
    { id: 'refresh', label: 'Erneut suchen' },
    { id: 'pick', label: 'yt-dlp-Datei wählen …' },
    { id: 'reset', label: 'Eigenen Pfad entfernen', when: 'custom' },
    { id: 'pickCookies', label: 'cookies.txt wählen …' },
    { id: 'cookiesReset', label: 'cookies.txt entfernen', when: 'cookiesFile' },
  ],

  async setup(ctx) {
    context = ctx;
    if (typeof ctx.userAgent === 'string') userAgent = ctx.userAgent;
    if (typeof ctx.fetch === 'function') fetchImpl = ctx.fetch;
    const config = ctx.config.get();
    setCustomPath(config.customPath || null);
    cookiesFile = typeof config.cookiesFile === 'string' && config.cookiesFile ? config.cookiesFile : null;
    if (ctx.settings && typeof ctx.settings.get === 'function') applySettings(ctx.settings.get());
  },

  async status(refresh) {
    const current = await detect(Boolean(refresh));
    if (current.found) {
      const fast = current.fast && !(pythonFailed && current.path);
      const tip =
        !fast && current.pythonVersion && !current.custom
          ? ' · Tipp: „python -m pip install -U yt-dlp“ macht das Laden etwa doppelt so schnell'
          : '';
      return {
        ready: true,
        text: `yt-dlp ${current.version}${current.custom ? ' · eigener Pfad' : ''}${fast ? ' · schneller Start (Python)' : ''}`,
        detail: `${current.path || 'Python-Modul yt_dlp'}${tip} · ${qualityStatus()}${premiumStatus()}`,
        flags: { custom: current.custom, cookiesFile: Boolean(cookiesFile) },
      };
    }
    return {
      ready: false,
      text: 'yt-dlp nicht gefunden',
      detail: current.error || 'yt-dlp installieren und dann „Erneut suchen“.',
      flags: { custom: Boolean(customPath), cookiesFile: Boolean(cookiesFile) },
    };
  },

  async runAction(action) {
    if (action === 'refresh') {
      lastPremium = null;
      await detect(true);
      return {};
    }

    if (action === 'pick') {
      const file = await context.pickFile({
        title: 'yt-dlp auswählen',
        filters: IS_WIN ? [{ name: 'yt-dlp', extensions: ['exe'] }] : [],
      });
      if (!file) return {};
      const version = await validateBinary(file);
      context.config.set({ customPath: file });
      setCustomPath(file);
      await detect(true);
      return { message: `yt-dlp ${version} übernommen` };
    }

    if (action === 'reset') {
      context.config.set({ customPath: null });
      setCustomPath(null);
      await detect(true);
      return {};
    }

    if (action === 'pickCookies') {
      const file = await context.pickFile({
        title: 'cookies.txt auswählen (Netscape-Format)',
        filters: [{ name: 'cookies.txt', extensions: ['txt'] }],
      });
      if (!file) return {};
      const fd = fs.openSync(file, 'r');
      const buffer = Buffer.alloc(65536);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      fs.closeSync(fd);
      const head = buffer.subarray(0, read).toString('utf8');
      if (!/^(# (Netscape )?HTTP Cookie File|\.?[a-z0-9.-]+\t(TRUE|FALSE)\t)/im.test(head) || !/youtube\.com\t/i.test(head)) {
        throw new Error('Das ist keine cookies.txt mit YouTube-Cookies (Netscape-Format, exportiert bei music.youtube.com).');
      }
      context.config.set({ cookiesFile: file });
      cookiesFile = file;
      lastPremium = null;
      streamCache.clear();
      return { message: 'cookies.txt übernommen – unter „YouTube Premium“ jetzt „cookies.txt“ wählen.' };
    }

    if (action === 'cookiesReset') {
      context.config.set({ cookiesFile: null });
      cookiesFile = null;
      streamCache.clear();
      return {};
    }

    return {};
  },

  search: (query, options) => search(query, (options && options.limit) || 15, options || {}),
  lookup: (url) => lookup(url),
  download: (refId, options) => download(refId, options),
  resolve: async (refId, force) => withRef(await resolve(refId, force)),
  match: async (track, force) => withRef(await match(track, force)),
  related: (refId, limit) => mix(refId, limit),
  // Startseite (CleanMusic 0.9+): YouTube-Music-Charts, global.
  chartsLabel: 'YouTube Top 100',
  charts: (limit) => charts(limit),
  playlist: (url) => playlist(url),
};
