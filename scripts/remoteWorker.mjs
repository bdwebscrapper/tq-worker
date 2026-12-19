#!/usr/bin/env node
// TuqTaq Torrent remote worker. Runs on a FREE machine that allows BitTorrent (Oracle Cloud Always Free VM, any VPS, a home PC).
// It only makes outbound HTTPS calls to pos.tuqtaq.com, downloads with aria2c, and uploads straight to Google Drive.
//   POS_URL=https://pos.tuqtaq.com POS_WORKER_TOKEN=tqw_... node remoteWorker.mjs
// Needs: Node 22+, aria2c (apt install aria2). No npm packages. Not deployed to the cPanel host (scripts/ is excluded).
// Env: POS_URL, POS_WORKER_TOKEN, WORK_DIR (default ./work), POLL_SECONDS (10), IDLE_EXIT_SECONDS (0 = run forever).

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// .torrent parser from the POS app (same repo checkout); optional so the script still runs alone
let parseTorrentBuffer = null;
try { ({ parseTorrentBuffer } = await import('../lib/torrentBencode.js')); } catch {}

const BASE = String(process.env.POS_URL || '').replace(/\/+$/, '');
const TOKEN = String(process.env.POS_WORKER_TOKEN || '');
const WORK = path.resolve(process.env.WORK_DIR || './work');
const POLL_MS = Math.max(3, Number(process.env.POLL_SECONDS) || 10) * 1000;
const IDLE_EXIT_MS = (Number(process.env.IDLE_EXIT_SECONDS) || 0) * 1000;
const CHUNK = 128 * 1024 * 1024; // multiple of 256 KiB, as Drive requires; big chunks = fewer round trips = faster
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
// QUIET=1 (public worker repo): logs never show torrent or file names; the details stay on pos.tuqtaq.com
const QUIET = process.env.QUIET === '1';
const priv = (s) => (QUIET ? '(hidden, see pos.tuqtaq.com)' : s);

export async function api(route, body = {}, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${BASE}/torrent/api/remote/${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${route}: HTTP ${res.status} ${j.error || ''}`.trim());
  return j;
}

// ---- Google Drive (plain REST with the short-lived token the server hands out) ----
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export class Drive {
  constructor(jobId) { this.jobId = jobId; this.token = ''; this.rootId = ''; this.rootName = ''; this.cache = new Map(); }
  async refresh(force = false) {
    // a Drive token lasts an hour: only ask the server again after 40 minutes (or after a 401)
    if (!force && this.token && Date.now() - (this.tokenAt || 0) < 40 * 60 * 1000) return;
    this.tokenAt = Date.now();
    const r = await api('drive-token', { job_id: this.jobId, force });
    this.token = r.access_token; this.rootId = r.root_folder_id || this.rootId; this.rootName = r.root_folder_name || this.rootName;
  }
  async req(url, opts = {}, tries = 6) {
    for (let i = 1; ; i++) {
      try {
        const res = await fetch(url, { ...opts, headers: { authorization: `Bearer ${this.token}`, ...(opts.headers || {}) }, signal: AbortSignal.timeout(120000) });
        if (res.status === 401 && i < tries) { await this.refresh(true); continue; }
        if ((res.status === 429 || res.status >= 500) && i < tries) { await sleep(Math.min(15000, 500 * 2 ** i)); continue; }
        return res;
      } catch (e) { if (i >= tries) throw e; await sleep(Math.min(15000, 500 * 2 ** i)); }
    }
  }
  async folder(name, parent) {
    const key = parent + '/' + name;
    if (this.cache.has(key)) return this.cache.get(key);
    const qs = `name='${q(name)}' and mimeType='application/vnd.google-apps.folder' and '${q(parent)}' in parents and trashed=false`;
    let r = await this.req(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qs)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`);
    let j = await r.json();
    let id = j.files?.[0]?.id;
    if (!id) {
      r = await this.req('https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }),
      });
      j = await r.json();
      id = j.id;
      if (!id) throw new Error('Drive folder create failed: ' + JSON.stringify(j).slice(0, 200));
    }
    this.cache.set(key, id);
    return id;
  }
  async rename(id, name) {
    const r = await this.req('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?supportsAllDrives=true&fields=id', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    if (!r.ok) throw new Error('rename HTTP ' + r.status);
  }
  async root() { if (!this.rootId) this.rootId = await this.folder(this.rootName, 'root'); return this.rootId; }
  async path(segs) { let id = await this.root(); for (const s of segs) id = await this.folder(s, id); return id; }
  async startSession(name, parentId, size) {
    const init = await this.req('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id', {
      method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size) },
      body: JSON.stringify({ name, parents: [parentId] }),
    });
    const session = init.headers.get('location');
    if (!init.ok || !session) {
      const txt = await init.text().catch(() => '');
      const err = new Error(/storageQuotaExceeded/i.test(txt) ? 'Google Drive is full (storage quota exceeded). Free space or buy more, then press Resume.' : 'Drive upload start failed: HTTP ' + init.status);
      err.fatal = /storageQuotaExceeded/i.test(txt);
      throw err;
    }
    return session;
  }
  // where a resumable session stands: {offset} or {id} when finished, null when the session is gone
  async sessionStatus(session, size) {
    const r = await fetch(session, { method: 'PUT', headers: { 'content-length': '0', 'content-range': 'bytes */' + size }, signal: AbortSignal.timeout(60000) });
    if (r.status === 308) { const m = /bytes=0-(\d+)/.exec(r.headers.get('range') || ''); return { offset: m ? Number(m[1]) + 1 : 0 }; }
    if (r.ok) return { id: (await r.json()).id };
    return null;
  }
  // one chunk of a resumable session; returns the file id on the last chunk
  async putChunk(session, buf, start, size) {
    for (let i = 1; ; i++) {
      let res;
      try {
        res = await fetch(session, { method: 'PUT', headers: { 'content-length': String(buf.length), 'content-range': `bytes ${start}-${start + buf.length - 1}/${size}` }, body: buf, signal: AbortSignal.timeout(600000) });
        if (res.status === 308) return null;
        if (res.ok) return (await res.json()).id;
        const txt = await res.text().catch(() => '');
        if (/storageQuotaExceeded/i.test(txt)) { const e = new Error('Google Drive is full (storage quota exceeded). Free space or buy more, then press Resume.'); e.fatal = true; throw e; }
        if (i >= 8) throw new Error('Drive chunk failed: HTTP ' + res.status);
      } catch (e) { if (e.fatal || i >= 8) throw e; }
      await sleep(Math.min(30000, 1000 * 2 ** i));
    }
  }
  async upload(file, name, parentId, onSent) {
    const size = fs.statSync(file).size;
    const session = await this.startSession(name, parentId, size);
    if (size === 0) { const r = await fetch(session, { method: 'PUT', headers: { 'content-length': '0' } }); return (await r.json()).id; }
    const fh = await fs.promises.open(file, 'r');
    try {
      let sent = 0;
      while (sent < size) {
        const len = Math.min(CHUNK, size - sent);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, sent);
        let res;
        for (let i = 1; ; i++) {
          try {
            res = await fetch(session, { method: 'PUT', headers: { 'content-length': String(len), 'content-range': `bytes ${sent}-${sent + len - 1}/${size}` }, body: buf, signal: AbortSignal.timeout(300000) });
            if (res.status === 308 || res.ok) break;
            if (res.status < 500 && res.status !== 429) {
              const txt = await res.text().catch(() => '');
              const quota = /storageQuotaExceeded/i.test(txt);
              const err = new Error(quota ? 'Google Drive is full (storage quota exceeded). Free space or buy more, then press Resume.' : 'Drive chunk failed: HTTP ' + res.status);
              err.fatal = quota;
              if (!quota) { await sleep(Math.min(15000, 1000 * 2 ** i)); if (i >= 6) throw err; continue; }
              throw err;
            }
          } catch (e) { if (e.fatal || i >= 6) throw e; }
          await sleep(Math.min(15000, 1000 * 2 ** i));
        }
        sent += len;
        onSent?.(sent, size);
        if (res.ok) return (await res.json()).id;
      }
      throw new Error('Drive upload ended without a file id');
    } finally { await fh.close(); }
  }
}

// ---- aria2 ----
export function parseReadout(text) {
  // aria2c --human-readable=false prints: [#abc123 4096/10000(40%) CN:3 SD:1 DL:2048]
  const all = [...String(text).matchAll(/\[#\w+ (\d+)\/(\d+)\((\d+)%\)(?: CN:(\d+))?(?: SD:(\d+))?(?: DL:(\d+))?/g)];
  const m = all[all.length - 1];
  return m ? { done: +m[1], total: +m[2], pct: +m[3], peers: +(m[4] || 0), rate: +(m[6] || 0) } : null;
}

export function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p, base);
    if (e.name.endsWith('.aria2') || e.name === '.job.torrent' || (dir === base && /^[0-9a-f]{40}\.torrent$/i.test(e.name))) return [];
    return [{ abs: p, rel: path.relative(base, p).split(path.sep).join('/'), size: fs.statSync(p).size }];
  });
}

// Dhaka local time for folder names and the info file
export function bdTime(iso) {
  return new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Dhaka', hour12: false }).slice(0, 16);
}
export function folderLabel(name, startIso, endIso) {
  const a = bdTime(startIso), b = bdTime(endIso);
  const end = a.slice(0, 10) === b.slice(0, 10) ? b.slice(11) : b;
  return String(name).replace(/[\/\\]/g, '_') + ' [DL ' + a + ' to ' + end + ' BD]';
}
const fmtB = (n) => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n) || 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? 1 : 0) + ' ' + u[i]; };

// Torrent details from the .torrent (uploaded file, or the metadata aria2 saved for a magnet)
export function torrentDetails(dir, job) {
  let buf = null;
  try {
    const own = path.join(dir, '.job.torrent');
    if (fs.existsSync(own)) buf = fs.readFileSync(own);
    else {
      const meta = fs.readdirSync(dir).find((n) => /^[0-9a-f]{40}\.torrent$/i.test(n));
      if (meta) buf = fs.readFileSync(path.join(dir, meta));
    }
  } catch {}
  const d = { source_type: job.source_type };
  if (job.source_type === 'magnet') {
    const m = /xt=urn:btih:([0-9a-z]+)/i.exec(job.source_uri || '');
    if (m) d.info_hash = m[1].toLowerCase();
  }
  if (!buf || !parseTorrentBuffer) return d;
  try {
    const t = parseTorrentBuffer(buf);
    Object.assign(d, {
      name: t.name, info_hash: t.infoHash, total_bytes: t.totalLength, piece_length: t.pieceLength, piece_count: t.pieceCount,
      file_count: (t.files || []).length, private: t.isPrivate, trackers: (t.trackers || []).slice(0, 15),
      web_seeds: (t.webSeeds || []).length, comment: String(t.comment || '').slice(0, 500),
    });
  } catch {}
  return d;
}

export function infoText(d) {
  const L = [
    'TuqTaq Torrent Hub - download record', '',
    'Name:           ' + (d.name || ''),
    'Info hash:      ' + (d.info_hash || ''),
    'Source:         ' + (d.source_type || ''),
    'Size:           ' + fmtB(d.total_bytes) + ' (' + (d.total_bytes || 0) + ' bytes)',
    'Files:          ' + (d.file_count || 0),
    'Pieces:         ' + (d.piece_count || 0) + ' x ' + fmtB(d.piece_length),
    'Private:        ' + (d.private ? 'yes' : 'no'),
    'Started (BD):   ' + bdTime(d.started_at) + '   (' + d.started_at + ')',
    'Finished (BD):  ' + bdTime(d.finished_at) + '   (' + d.finished_at + ')',
    'Duration:       ' + Math.round((d.duration_s || 0) / 60) + ' min',
    'Average speed:  ' + fmtB(d.avg_bytes_per_s) + '/s',
    'Peak peers:     ' + (d.peak_peers || 0),
    'Seeding:        none - the torrent was closed as soon as the download finished',
    'Worker run:     ' + (d.run_url || ''),
  ];
  if (d.comment) L.push('Comment:        ' + d.comment);
  if (d.trackers && d.trackers.length) L.push('', 'Trackers:', ...d.trackers.map((t) => '  ' + t));
  return L.join('\n') + '\n';
}

// ---- big torrents (200-300 GB) ----
// The runner disk is small (tens of GB) and a run lasts at most ~6 h, so a big torrent is done in BATCHES of files: download a batch with
// aria2 --select-file, upload each file to Drive, delete it, next batch. When the run's time is nearly used up the job goes back to the queue
// ("partial") and the next run continues with the files that are not yet in Drive. A file bigger than the disk is streamed (streamBig).
const GB = 1024 ** 3;
const SOFT_STOP_MS = 285 * 60 * 1000; // do not start a new batch after this
const HARD_STOP_MS = 330 * 60 * 1000; // kill aria2 here (the workflow limit is 350 min)
const RUN_START = Date.now();
const SMALL_FILE = 5 * 1024 * 1024;   // files under 5 MB count as "small"
const ZIP_MIN_FILES = 200;            // a batch with this many small files packs them into one zip
const UPLOAD_PARALLEL = 6;            // other files upload 6 at a time

export function planBatches(files, budget) {
  const batches = [];
  let cur = [], sum = 0;
  for (const f of files) {
    if (cur.length && sum + f.length > budget) { batches.push(cur); cur = []; sum = 0; }
    cur.push(f); sum += f.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// Free speed-ups: well-known open trackers find more peers, more connections per torrent, bigger disk cache.
export const EXTRA_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce', 'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce', 'udp://open.demonii.com:1337/announce', 'udp://tracker.dler.org:6969/announce',
  'udp://explodie.org:6969/announce', 'udp://tracker.openbittorrent.com:6969/announce', 'udp://tracker.tiny-vps.com:6969/announce',
  'udp://opentracker.io:6969/announce', 'udp://tracker.qu.ax:6969/announce', 'https://tracker.tamersunion.org:443/announce',
  'http://tracker.opentrackr.org:1337/announce', 'udp://tracker.moeking.me:6969/announce', 'udp://p4p.arenabg.com:1337/announce',
];
const ARIA_SPEED = ['--bt-tracker=' + EXTRA_TRACKERS.join(','), '--bt-max-peers=0', '--bt-request-peer-speed-limit=100M', '--disk-cache=256M',
  '--bt-tracker-connect-timeout=10', '--bt-tracker-timeout=10'];
const ARIA_BASE = [...ARIA_SPEED, '--seed-time=0', '--seed-ratio=0.0', '--max-upload-limit=1K', '--max-overall-upload-limit=1K', '--file-allocation=none',
  '--summary-interval=3', '--human-readable=false', '--console-log-level=warn', '--bt-stop-timeout=1800', '--enable-dht=true', '--bt-enable-lpd=true',
  '--auto-file-renaming=false', '--allow-overwrite=true'];

// If this aria2 build rejects one of the speed options, run again without them instead of failing the job
async function runAria(args, opts) {
  const r = await runAria1(args, opts);
  if (r.code !== 0 && /unrecognized option/i.test(r.tail)) {
    log('aria2 rejected an option, retrying without the speed options:', r.tail.replace(/\s+/g, ' ').slice(0, 120));
    return runAria1(args.filter((a) => !ARIA_SPEED.includes(a)), opts);
  }
  return r;
}
function runAria1(args, { onData, shouldKill }) {
  return new Promise((resolve) => {
    const child = spawn('aria2c', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const feed = (d) => { const t = String(d); tail = (tail + t).slice(-4000); onData?.(t); };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    const timer = setInterval(() => { if (shouldKill?.()) child.kill('SIGTERM'); }, 3000);
    child.on('close', (code) => { clearInterval(timer); resolve({ code, tail }); });
  });
}

async function getTorrentFile(job, dir) {
  const tp = path.join(dir, '.job.torrent');
  if (fs.existsSync(tp)) return tp;
  if (job.source_type === 'torrent_file') { fs.writeFileSync(tp, Buffer.from(job.torrent_b64, 'base64')); return tp; }
  if (job.source_type === 'torrent_url') {
    const r = await fetch(job.source_uri, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error('Could not fetch the .torrent URL (HTTP ' + r.status + ')');
    fs.writeFileSync(tp, Buffer.from(await r.arrayBuffer()));
    return tp;
  }
  // magnet: fetch only the metadata first
  const r = await runAria(['--dir=' + dir, '--bt-metadata-only=true', '--bt-save-metadata=true', '--bt-stop-timeout=600', ...ARIA_SPEED, '--enable-dht=true', '--bt-enable-lpd=true', '--seed-time=0', '--console-log-level=warn', job.source_uri], {});
  const meta = fs.existsSync(dir) && fs.readdirSync(dir).find((n) => /^[0-9a-f]{40}\.torrent$/i.test(n));
  if (!meta) throw new Error('Could not get the torrent metadata from peers (' + r.tail.replace(/\s+/g, ' ').slice(-200) + ')');
  fs.renameSync(path.join(dir, meta), tp);
  return tp;
}

function cleanDir(dir) {
  for (const n of fs.readdirSync(dir)) if (n !== '.job.torrent') fs.rmSync(path.join(dir, n), { recursive: true, force: true });
}

async function runJob(job) {
  const dir = path.join(WORK, job.id);
  fs.mkdirSync(dir, { recursive: true });
  let aborted = false, last = { done: 0, total: 0, pct: 0, peers: 0, rate: 0 }, peakPeers = 0;
  const startedAt = job.started_at || new Date().toISOString();
  let result = 'ok';
  try {
    if (!parseTorrentBuffer) throw new Error('Worker needs pos/lib/torrentBencode.js next to it');
    const tp = await getTorrentFile(job, dir);
    const t = parseTorrentBuffer(fs.readFileSync(tp));
    const all = (t.files || []).filter((f) => !/(^|\/)_____padding_file/.test(f.path) && !/(^|\/)\.pad\//.test(f.path));
    const total = all.reduce((s, f) => s + f.length, 0);
    const done = new Set(job.done_paths || []);
    const todo = all.filter((f) => !done.has(f.path));
    const doneBytes0 = all.filter((f) => done.has(f.path)).reduce((s, f) => s + f.length, 0);
    const top = all.length ? all[0].path.split('/')[0] : t.name;
    const st = fs.statfsSync(dir);
    const free = st.bavail * st.bsize;
    const smallShare = all.filter((f) => f.length < SMALL_FILE).length >= ZIP_MIN_FILES
      ? all.filter((f) => f.length < SMALL_FILE).reduce((x, f) => x + f.length, 0) / Math.max(1, total) : 0;
    const budget = Number(process.env.BATCH_BUDGET_BYTES) || Math.max(1 * GB, Math.floor(free * (smallShare > 0.1 ? 0.45 : 0.8)) - 1 * GB);
    const biggest = todo.reduce((m, f) => (f.length > m.length ? f : m), { length: 0, path: '' });
    log('job', job.id, all.length, 'files,', fmtB(total), 'total,', todo.length, 'to do, batch budget', fmtB(budget), 'of', fmtB(free), 'free');
    // files bigger than the disk budget are STREAMED (in order, uploaded and freed as they arrive) after the normal batches
    const huge = todo.filter((f) => f.length > budget);
    if (huge.length) log('job', job.id, huge.length, 'file(s) bigger than the disk, largest', fmtB(biggest.length), ': streaming mode');
    const rep = async (extra = {}) => {
      const r = await api('progress', { job_id: job.id, phase: 'downloading', started_at: startedAt, name: t.name, total_bytes: total, downloaded_bytes: extra.downloaded_bytes ?? 0, rate: last.rate, peers: last.peers, pct: extra.pct ?? 0, ...extra });
      if (r.abort) aborted = true;
    };
    await api('files', { job_id: job.id, name: t.name, started_at: startedAt, finished_at: '', details: {}, files: all.map((f) => ({ path: f.path, size: f.length })) });

    const drive = new Drive(job.id);
    await drive.refresh();
    const label = job.folder_label || (String(top).replace(/[\/\\]/g, '_') + ' [DL ' + bdTime(startedAt) + ' BD]');
    const folderId = job.folder_id && job.folder_label ? job.folder_id : await drive.path([label]);
    if (!job.folder_label) await api('folder', { job_id: job.id, folder_id: folderId, label });
    drive.cache.set((await drive.root()) + '/' + label, folderId);

    // PIPELINE: batch N uploads to Drive while batch N+1 downloads. Each batch has its own folder and half the disk budget.
    let doneBytes = doneBytes0, dlDone = doneBytes0, dlSeconds = 0, dlBytes = 0, failed = 0;
    // batches of at most ~4 GB (and half the disk budget): the next batch downloads while this one uploads
    const BATCH_CAP = Number(process.env.BATCH_CAP_BYTES) || 4 * GB;
    const half = Math.min(BATCH_CAP, process.env.BATCH_BUDGET_BYTES ? Math.floor(budget / 2) : Math.max(1 * GB, Math.floor(budget / 2)));
    const batches = planBatches(todo.filter((f) => f.length <= budget), half);
    const innerOf = (f) => (f.path.startsWith(top + '/') ? f.path.slice(top.length + 1) : f.path);
    const sentBy = new Map();
    const upTotal = () => doneBytes + [...sentBy.values()].reduce((x, y) => x + y, 0);
    let upRate = 0, upPrevAt = Date.now(), upPrevTotal = doneBytes, downloading = false, uploading = 0;
    const upTick = setInterval(() => {
      const cur = upTotal(), nowMs = Date.now();
      upRate = Math.max(0, Math.round((cur - upPrevTotal) / Math.max(0.5, (nowMs - upPrevAt) / 1000)));
      upPrevTotal = cur; upPrevAt = nowMs;
      if (downloading || !uploading) return; // while downloading, the download tick reports both
      api('progress', { job_id: job.id, phase: 'uploading', name: t.name, total_bytes: total, downloaded_bytes: Math.min(total, dlDone), pct: total ? Math.floor(Math.min(total, dlDone) / total * 100) : 100, uploaded_bytes: Math.min(total, cur), upload_rate: upRate })
        .then((r) => { if (r.abort) aborted = true; }).catch(() => {});
    }, 2000);

    const uploadBatch = async (batch, bdir, bi) => {
      uploading++;
      try {
        const small = batch.filter((f) => f.length < SMALL_FILE);
        const zipSmall = small.length >= ZIP_MIN_FILES;
        const singles = zipSmall ? batch.filter((f) => f.length >= SMALL_FILE) : batch;
        await drive.refresh();
        const tasks = [];
        if (zipSmall) tasks.push(async () => {
          const smallBytes = small.reduce((x, f) => x + f.length, 0);
          const zipName = '_small-files' + (batches.length > 1 || (job.done_paths || []).length ? '-part' + String(bi + 1).padStart(2, '0') + '-' + Date.now().toString(36) : '') + '.zip';
          const zipPath = path.join(WORK, job.id + '-' + bi + '.zip');
          const base = all.every((f) => f.path.startsWith(top + '/')) ? path.join(bdir, top) : bdir;
          log('job', job.id, 'zipping', small.length, 'small files', fmtB(smallBytes));
          await new Promise((resolve, reject) => {
            const z = spawn('zip', ['-0', '-q', '-X', zipPath, '-@'], { cwd: base, stdio: ['pipe', 'ignore', 'pipe'] });
            let err = '';
            z.stderr.on('data', (d) => { err += d; });
            z.on('close', (c) => (c === 0 ? resolve() : reject(new Error('zip failed (' + c + '): ' + err.slice(-200)))));
            z.stdin.end(small.map((f) => (base === bdir ? f.path : innerOf(f))).join('\n') + '\n');
          });
          for (const f of small) fs.rmSync(path.join(bdir, ...f.path.split('/')), { force: true });
          const key = 'zip' + bi;
          try {
            const zid = await drive.upload(zipPath, zipName, folderId, (sent) => sentBy.set(key, sent));
            sentBy.delete(key);
            doneBytes += smallBytes;
            const r = await api('file-done', { job_id: job.id, paths: small.map((f) => f.path), drive_file_id: zid, note: zipName });
            if (r.abort) aborted = true;
          } catch (e) {
            sentBy.delete(key);
            failed += small.length;
            log('upload failed', priv(zipName + ' ' + e.message));
            await api('file-done', { job_id: job.id, paths: small.map((f) => f.path), error: e.message }).catch(() => {});
            if (e.fatal) throw e;
          } finally { fs.rmSync(zipPath, { force: true }); }
        });
        // folders first, one by one (parallel uploads must not create the same folder twice)
        for (const f of singles) await drive.path([label, ...innerOf(f).split('/').slice(0, -1)]);
        for (const f of singles) tasks.push(async () => {
          const abs = path.join(bdir, ...f.path.split('/'));
          const segs = innerOf(f).split('/');
          try {
            if (!fs.existsSync(abs)) throw new Error('file missing after download');
            await drive.refresh();
            const parent = await drive.path([label, ...segs.slice(0, -1)]);
            const id = await drive.upload(abs, segs[segs.length - 1], parent, (sent) => sentBy.set(f.path, sent));
            sentBy.delete(f.path);
            doneBytes += f.length;
            fs.rmSync(abs, { force: true });
            const r = await api('file-done', { job_id: job.id, path: f.path, drive_file_id: id });
            if (r.abort) aborted = true;
          } catch (e) {
            sentBy.delete(f.path);
            failed++;
            log('upload failed', priv(f.path + ' ' + e.message));
            await api('file-done', { job_id: job.id, path: f.path, error: e.message }).catch(() => {});
            if (e.fatal) throw e;
          }
        });
        let next = 0;
        const lane = async () => { while (next < tasks.length && !aborted) await tasks[next++](); };
        await Promise.all(Array.from({ length: Math.min(UPLOAD_PARALLEL, tasks.length) }, lane));
      } finally {
        uploading--;
        fs.rmSync(bdir, { recursive: true, force: true });
      }
    };

    let pending = null; // the previous batch's upload
    try {
      for (let bi = 0; bi < batches.length; bi++) {
        const batch = batches[bi];
        const bytes = batch.reduce((s, f) => s + f.length, 0);
        const elapsed = Date.now() - RUN_START;
        const rate = dlBytes > 0 ? dlBytes / dlSeconds : 0;
        const estMs = rate ? (bytes / rate) * 1000 : 0;
        if (elapsed > SOFT_STOP_MS || (estMs && elapsed + estMs * 1.3 > HARD_STOP_MS)) { result = 'partial'; break; }
        log('job', job.id, 'batch', bi + 1 + '/' + batches.length, batch.length, 'files', fmtB(bytes));
        await rep({ downloaded_bytes: dlDone, pct: total ? Math.floor((dlDone / total) * 100) : 0, message: 'Batch ' + (bi + 1) + '/' + batches.length + ': downloading ' + batch.length + ' file(s), ' + fmtB(bytes) + (pending ? ' (previous batch uploading at the same time)' : '') }).catch(() => {});
        const bdir = path.join(dir, 'b' + bi);
        fs.mkdirSync(bdir, { recursive: true });
        const t0 = Date.now();
        last = { done: 0, total: bytes, pct: 0, peers: 0, rate: 0 };
        const args = ['--dir=' + bdir, ...ARIA_BASE, '--bt-save-metadata=false', '--select-file=' + batch.map((f) => f.index + 1).join(','), tp];
        let prevDisk = 0, prevAt = Date.now(), readoutAt = 0;
        downloading = true;
        const tick = setInterval(() => {
          const disk = dirBytes(bdir);
          const nowMs = Date.now();
          const diskRate = Math.max(0, Math.round((disk - prevDisk) / Math.max(0.5, (nowMs - prevAt) / 1000)));
          prevDisk = disk; prevAt = nowMs;
          if (disk > last.done) last = { ...last, done: Math.min(bytes, disk) };
          if (Date.now() - readoutAt > 8000) last = { ...last, rate: diskRate }; // aria2 prints nothing while stalled: show the real rate
          const up = uploading ? { uploaded_bytes: Math.min(total, upTotal()), upload_rate: upRate } : {};
          rep({ downloaded_bytes: Math.min(total, dlDone + last.done), pct: total ? Math.min(99, Math.floor(((dlDone + last.done) / total) * 100)) : 0, ...up }).catch((e) => log('progress error', e.message));
        }, 2000);
        let ar;
        try {
          ar = await runAria(args, {
            onData: (x) => { const p = parseReadout(x); if (p) { readoutAt = Date.now(); last = { ...p, total: bytes }; peakPeers = Math.max(peakPeers, p.peers); } },
            shouldKill: () => aborted || Date.now() - RUN_START > HARD_STOP_MS,
          });
        } finally { clearInterval(tick); downloading = false; }
        if (aborted) { log('job', job.id, 'aborted by server'); if (pending) await pending.catch(() => {}); return 'aborted'; }
        if (ar.code !== 0) {
          if (Date.now() - RUN_START > HARD_STOP_MS) { result = 'partial'; fs.rmSync(bdir, { recursive: true, force: true }); break; }
          throw new Error('aria2 exited with code ' + ar.code + ': ' + ar.tail.replace(/\s+/g, ' ').slice(-300));
        }
        dlSeconds += (Date.now() - t0) / 1000; dlBytes += bytes; dlDone += bytes;
        log('job', job.id, 'batch downloaded, torrent closed for this batch');
        // wait for the previous upload (disk holds at most two batches), then upload this one in the background
        if (pending) await pending;
        pending = uploadBatch(batch, bdir, bi);
        pending.catch(() => {});
      }
      if (pending) await pending;
    } finally { clearInterval(upTick); }
    if (aborted) { log('job', job.id, 'aborted during upload'); return 'aborted'; }
    for (const f of huge) {
      if (result === 'partial') break;
      if (Date.now() - RUN_START > SOFT_STOP_MS) { result = 'partial'; break; }
      const innerOf = (x) => (x.path.startsWith(top + '/') ? x.path.slice(top.length + 1) : x.path);
      const segs = innerOf(f).split('/');
      const parent = await drive.path([label, ...segs.slice(0, -1)]);
      const out = await streamBig({ job, dir, tp, f, name: segs[segs.length - 1], parent, drive, budget, total, doneBytes, tName: t.name, isAborted: () => aborted, setAborted: () => { aborted = true; }, onPeers: (n) => { peakPeers = Math.max(peakPeers, n); } });
      if (out === 'aborted') { log('job', job.id, 'aborted during stream'); return 'aborted'; }
      if (out === 'partial') { result = 'partial'; break; }
      doneBytes += f.length;
      cleanDir(dir);
    }

    if (result === 'partial') {
      await api('partial', { job_id: job.id, message: 'Run time/disk budget used up at ' + fmtB(doneBytes) + ' of ' + fmtB(total) + '; the next run continues' });
      log('job', job.id, 'partial: continues in the next run');
      return 'partial';
    }
    const finishedAt = new Date().toISOString();
    const durS = Math.max(1, (Date.parse(finishedAt) - Date.parse(startedAt)) / 1000);
    const runUrl = process.env.GITHUB_RUN_ID ? (process.env.GITHUB_SERVER_URL + '/' + process.env.GITHUB_REPOSITORY + '/actions/runs/' + process.env.GITHUB_RUN_ID) : '';
    const details = {
      ...torrentDetails(dir, job), name: t.name, info_hash: t.infoHash, total_bytes: total, file_count: all.length, piece_length: t.pieceLength, piece_count: t.pieceCount,
      private: t.isPrivate, trackers: (t.trackers || []).slice(0, 15), comment: String(t.comment || '').slice(0, 500),
      started_at: startedAt, finished_at: finishedAt, duration_s: Math.round(durS), avg_bytes_per_s: Math.round(total / durS),
      peak_peers: peakPeers, seeding: 'none', run_url: runUrl, drive_folder_name: folderLabel(top, startedAt, finishedAt),
    };
    await api('files', { job_id: job.id, name: t.name, started_at: startedAt, finished_at: finishedAt, details, files: all.map((f) => ({ path: f.path, size: f.length })) });
    if (!failed) {
      const infoFile = path.join(WORK, job.id + '-info.txt');
      fs.writeFileSync(infoFile, infoText(details));
      await drive.upload(infoFile, '_download-info.txt', folderId).catch((e) => log('info file upload failed', e.message));
      fs.rmSync(infoFile, { force: true });
      await drive.rename(folderId, details.drive_folder_name).catch((e) => log('folder rename failed', e.message));
    }
    await api('complete', failed ? { job_id: job.id, ok: false, error: failed + ' file(s) failed to upload to Drive (press Resume to retry them)' } : { job_id: job.id, ok: true, drive_folder_id: folderId });
    log('job', job.id, failed ? 'finished with errors' : 'done');
    return 'ok';
  } catch (e) {
    log('job', job.id, 'failed:', priv(e.message));
    await api('complete', { job_id: job.id, ok: false, error: e.message }).catch(() => {});
    return 'failed';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// ---- one file bigger than the runner disk: libtorrent fetches it IN ORDER inside a moving window (bigStream.py), the finished front is
// uploaded to one Drive resumable session and its disk blocks are freed (fallocate --punch-hole), so disk use stays at about one window.
// The Drive session and offset are kept on the server (stream-state), so the next run continues where this one stopped.
const STREAM_CHUNK = 256 * 1024 * 1024; // multiple of 256 KiB
function ensureLibtorrent() {
  const ok = () => spawnSyncOk('python3', ['-c', 'import libtorrent']);
  if (ok()) return;
  log('installing libtorrent');
  spawnSyncOk('sudo', ['-n', 'apt-get', 'install', '-y', '-q', 'python3-libtorrent']);
  if (ok()) return;
  spawnSyncOk('python3', ['-m', 'pip', 'install', '-q', '--user', '--break-system-packages', 'libtorrent']);
  if (!ok()) throw new Error('libtorrent (python3) is needed for files bigger than the disk and could not be installed');
}
function spawnSyncOk(cmd, args) {
  try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 600000 }).status === 0; } catch { return false; }
}

export async function streamBig({ job, dir, tp, f, name, parent, drive, budget, total, doneBytes, tName, isAborted, setAborted, onPeers }) {
  ensureLibtorrent();
  await drive.refresh();
  let st = (job.streams || {})[f.path] || null;
  let session = st && st.session, offset = 0;
  if (session) {
    const s = await drive.sessionStatus(session, f.length).catch(() => null);
    if (s && s.id) { await api('file-done', { job_id: job.id, path: f.path, drive_file_id: s.id }); await api('stream-state', { job_id: job.id, path: f.path, clear: true }); return 'ok'; }
    if (s) offset = s.offset; else session = '';
  }
  if (!session) { session = await drive.startSession(name, parent, f.length); offset = 0; }
  const save = () => api('stream-state', { job_id: job.id, path: f.path, session, offset, size: f.length }).then((r) => { if (r.abort) setAborted(); });
  await save();
  log('job', job.id, 'streaming big file from', fmtB(offset), 'of', fmtB(f.length));
  const windowBytes = Math.max(512 * 1024 * 1024, Math.min(Math.floor(budget * 0.5), 12 * GB));
  const py = spawn('python3', [fileURLToPath(new URL('./bigStream.py', import.meta.url)), tp, dir, String(f.index), String(offset), String(windowBytes)], { stdio: ['pipe', 'pipe', 'pipe'] });
  let frontier = offset, rate = 0, peers = 0, exited = false, errTail = '', buf = '';
  py.stdout.on('data', (d) => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { try { const j = JSON.parse(l); frontier = Math.max(frontier, j.frontier); rate = j.rate; peers = j.peers; onPeers(peers); } catch {} }
  });
  py.stderr.on('data', (d) => { errTail = (errTail + d).slice(-1000); });
  py.on('close', () => { exited = true; });
  const abs = path.join(dir, ...f.path.split('/'));
  let upRate = 0, lastSave = offset;
  const tick = setInterval(() => {
    api('progress', { job_id: job.id, phase: 'downloading', name: tName, total_bytes: total, downloaded_bytes: Math.min(total, doneBytes + frontier), rate, peers,
      pct: total ? Math.min(99, Math.floor(((doneBytes + frontier) / total) * 100)) : 0, uploaded_bytes: Math.min(total, doneBytes + offset), upload_rate: upRate })
      .then((r) => { if (r.abort) setAborted(); }).catch(() => {});
  }, 2000);
  const stop = () => { try { py.stdin.write('Q\n'); } catch {} setTimeout(() => py.kill('SIGKILL'), 5000); };
  try {
    await api('progress', { job_id: job.id, phase: 'downloading', name: tName, total_bytes: total, downloaded_bytes: doneBytes + offset, pct: 0, message: 'Streaming ' + fmtB(f.length) + ' file in order to Drive (bigger than the runner disk), from ' + fmtB(offset) }).catch(() => {});
    while (offset < f.length) {
      if (isAborted()) { stop(); return 'aborted'; }
      if (Date.now() - RUN_START > HARD_STOP_MS - 10 * 60 * 1000) { stop(); await save().catch(() => {}); return 'partial'; }
      if (exited) throw new Error('stream helper stopped: ' + errTail.replace(/\s+/g, ' ').slice(-300));
      const ready = frontier - offset;
      if (ready < STREAM_CHUNK && frontier < f.length) { await sleep(1000); continue; }
      const len = Math.min(STREAM_CHUNK, f.length - offset);
      const chunk = Buffer.alloc(len);
      const fh = await fs.promises.open(abs, 'r');
      try { await fh.read(chunk, 0, len, offset); } finally { await fh.close(); }
      const t0 = Date.now();
      await drive.refresh();
      const id = await drive.putChunk(session, chunk, offset, f.length);
      upRate = Math.round(len / Math.max(0.2, (Date.now() - t0) / 1000));
      spawnSyncOk('fallocate', ['--punch-hole', '--keep-size', '--offset', String(offset), '--length', String(len), abs]);
      offset += len;
      try { py.stdin.write('U ' + offset + '\n'); } catch {}
      if (id) {
        await api('file-done', { job_id: job.id, path: f.path, drive_file_id: id });
        await api('stream-state', { job_id: job.id, path: f.path, clear: true }).catch(() => {});
        return 'ok';
      }
      if (offset - lastSave >= GB) { lastSave = offset; await save().catch(() => {}); }
    }
    return 'ok';
  } finally { clearInterval(tick); stop(); }
}

export function dirBytes(dir) {
  try { return walk(dir).reduce((s, f) => s + f.size, 0); } catch { return 0; }
}

async function main() {
  if (!BASE) { console.error('Set POS_URL'); process.exit(2); }
  if (!TOKEN) { console.error('Set POS_WORKER_TOKEN (generate it on pos.tuqtaq.com/torrent > Remote worker).'); process.exit(2); }
  fs.mkdirSync(WORK, { recursive: true });
  log('remote worker up, polling', BASE);
  try { const st = fs.statfsSync(WORK); log('disk free in work folder:', fmtB(st.bavail * st.bsize), 'of', fmtB(st.blocks * st.bsize)); } catch {}
  let idleSince = Date.now();
  while (true) {
    try {
      const r = await api('claim');
      if (r.job) { idleSince = Date.now(); const out = await runJob(r.job); if (out === 'partial') { log('run budget used up, exiting so the next run continues'); return; } continue; }
    } catch (e) { log('claim error:', priv(e.message)); }
    if (IDLE_EXIT_MS && Date.now() - idleSince > IDLE_EXIT_MS) { log('idle, exiting'); return; }
    await sleep(POLL_MS);
  }
}

if (import.meta.url === 'file://' + process.argv[1]) main();
