// Pure-Node Bencode, Magnet URI, and .torrent metadata parser for pos.tuqtaq.com/torrent.
// Zero external dependencies (Node built-ins only).

import crypto from 'node:crypto';

export const DEFAULT_FALLBACK_TRACKERS = Object.freeze([
  'https://tracker.tamersunion.org:443/announce',
  'https://tracker.gbitt.info:443/announce',
  'https://tracker.foreverpirates.co:443/announce',
  'https://tracker.bt4g.com:443/announce',
  'https://tracker.lilithraws.org:443/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
]);

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function decodeBase32(input) {
  const clean = String(input || '')
    .trim()
    .toUpperCase()
    .replace(/=+$/, '');
  if (!clean) {
    throw new Error('Empty base32 string');
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) {
      throw new Error(`Invalid base32 character at index ${i}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function bencodeDecode(input, startOffset = 0) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let infoSpan = null;

  function parseAt(pos, depth) {
    if (pos >= buf.length) {
      throw new Error(`Unexpected end of bencode at offset ${pos}`);
    }
    const ch = buf[pos];

    // Integer: i<num>e
    if (ch === 0x69) {
      const end = buf.indexOf(0x65, pos + 1);
      if (end === -1) {
        throw new Error(`Unterminated bencode integer at offset ${pos}`);
      }
      const numStr = buf.subarray(pos + 1, end).toString('ascii');
      if (!/^-?(?:0|[1-9]\d*)$/.test(numStr) || numStr === '-0') {
        throw new Error(`Invalid bencode integer "${numStr}" at offset ${pos}`);
      }
      const asNum = Number(numStr);
      const value = Number.isSafeInteger(asNum) ? asNum : BigInt(numStr);
      return { value, nextOffset: end + 1 };
    }

    // List: l...e
    if (ch === 0x6c) {
      const arr = [];
      let cur = pos + 1;
      while (cur < buf.length && buf[cur] !== 0x65) {
        const item = parseAt(cur, depth + 1);
        arr.push(item.value);
        cur = item.nextOffset;
      }
      if (cur >= buf.length || buf[cur] !== 0x65) {
        throw new Error(`Unterminated bencode list at offset ${pos}`);
      }
      return { value: arr, nextOffset: cur + 1 };
    }

    // Dict: d...e
    if (ch === 0x64) {
      const obj = Object.create(null);
      let cur = pos + 1;
      while (cur < buf.length && buf[cur] !== 0x65) {
        const keyNode = parseAt(cur, depth + 1);
        if (!Buffer.isBuffer(keyNode.value)) {
          throw new Error(`Bencode dictionary key must be bytes at offset ${cur}`);
        }
        const key = keyNode.value.toString('utf8');
        const valStart = keyNode.nextOffset;
        const valNode = parseAt(valStart, depth + 1);
        const valEnd = valNode.nextOffset;
        if (depth === 0 && key === 'info' && !infoSpan) {
          infoSpan = { start: valStart, end: valEnd };
        }
        if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
          obj[key] = valNode.value;
        }
        cur = valEnd;
      }
      if (cur >= buf.length || buf[cur] !== 0x65) {
        throw new Error(`Unterminated bencode dictionary at offset ${pos}`);
      }
      return { value: obj, nextOffset: cur + 1 };
    }

    // Byte string: <len>:<bytes>
    if (ch >= 0x30 && ch <= 0x39) {
      const colon = buf.indexOf(0x3a, pos);
      if (colon === -1) {
        throw new Error(`Malformed bencode byte string at offset ${pos}`);
      }
      const lenStr = buf.subarray(pos, colon).toString('ascii');
      if (!/^(?:0|[1-9]\d*)$/.test(lenStr)) {
        throw new Error(`Invalid bencode length "${lenStr}" at offset ${pos}`);
      }
      const len = Number(lenStr);
      const dataStart = colon + 1;
      const dataEnd = dataStart + len;
      if (dataEnd > buf.length) {
        throw new Error(`Truncated bencode byte string at offset ${pos} (need ${len} bytes)`);
      }
      return { value: buf.subarray(dataStart, dataEnd), nextOffset: dataEnd };
    }

    throw new Error(`Unexpected bencode token 0x${ch.toString(16)} at offset ${pos}`);
  }

  const root = parseAt(startOffset, 0);
  return {
    value: root.value,
    nextOffset: root.nextOffset,
    infoSpan,
  };
}

export function bencodeDecodeAll(input, startOffset = 0) {
  return bencodeDecode(input, startOffset);
}

export function bencodeEncode(value) {
  const chunks = [];

  function write(v) {
    if (Buffer.isBuffer(v)) {
      chunks.push(Buffer.from(`${v.length}:`), v);
      return;
    }
    if (v instanceof Uint8Array) {
      const b = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      chunks.push(Buffer.from(`${b.length}:`), b);
      return;
    }
    if (typeof v === 'string') {
      const b = Buffer.from(v, 'utf8');
      chunks.push(Buffer.from(`${b.length}:`), b);
      return;
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        throw new Error(`Cannot bencode non-finite number: ${v}`);
      }
      chunks.push(Buffer.from(`i${Math.trunc(v)}e`));
      return;
    }
    if (typeof v === 'bigint') {
      chunks.push(Buffer.from(`i${v.toString()}e`));
      return;
    }
    if (typeof v === 'boolean') {
      chunks.push(Buffer.from(`i${v ? 1 : 0}e`));
      return;
    }
    if (Array.isArray(v)) {
      chunks.push(Buffer.from('l'));
      for (const item of v) {
        if (item === undefined || item === null) continue;
        write(item);
      }
      chunks.push(Buffer.from('e'));
      return;
    }
    if (v && typeof v === 'object') {
      const entries = Object.keys(v)
        .filter((k) => v[k] !== undefined && v[k] !== null)
        .map((k) => ({ key: k, keyBuf: Buffer.from(k, 'utf8'), val: v[k] }))
        .sort((a, b) => Buffer.compare(a.keyBuf, b.keyBuf));
      chunks.push(Buffer.from('d'));
      for (const entry of entries) {
        chunks.push(Buffer.from(`${entry.keyBuf.length}:`), entry.keyBuf);
        write(entry.val);
      }
      chunks.push(Buffer.from('e'));
      return;
    }
    throw new Error(`Unsupported bencode type: ${typeof v}`);
  }

  write(value);
  return Buffer.concat(chunks);
}

function cleanSingleSegment(raw) {
  let s = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  // Strip control characters including NUL
  s = s.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!s || s === '.') return '';
  if (s === '..') {
    throw new Error('Unsafe path traversal segment ".." in torrent metadata');
  }
  // Strip Windows drive letter prefix like C:
  s = s.replace(/^[A-Za-z]:/, '').trim();
  if (!s || s === '.') return '';
  if (s === '..') {
    throw new Error('Unsafe path traversal segment ".." in torrent metadata');
  }
  // Replace remaining unsafe filename characters
  s = s.replace(/[<>:"|?*]/g, '_').trim();
  if (!s || s === '.') return '';
  if (s === '..') {
    throw new Error('Unsafe path segment in torrent metadata');
  }
  return s;
}

export function sanitizeRelSegments(segments) {
  const rawList = Array.isArray(segments)
    ? segments
    : String(segments || '').split(/[\\/]+/);

  const out = [];
  for (const part of rawList) {
    const str = Buffer.isBuffer(part) ? part.toString('utf8') : String(part || '');
    const subParts = str.split(/[\\/]+/);
    for (const sub of subParts) {
      const cleaned = cleanSingleSegment(sub);
      if (cleaned) out.push(cleaned);
    }
  }
  if (!out.length) {
    throw new Error('Torrent entry resolved to an empty path');
  }
  return out;
}

export function sanitizeDisplayName(rawName, fallback = 'torrent-download') {
  const raw = Buffer.isBuffer(rawName) ? rawName.toString('utf8') : String(rawName || '');
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\\/:"<>|?*]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 200);
}

export function parseMagnetUri(uri) {
  const raw = String(uri || '').trim();
  if (!/^magnet:\?/i.test(raw)) {
    throw new Error('Invalid magnet link (must start with magnet:?)');
  }

  const query = raw.slice(raw.indexOf('?') + 1);
  const params = new URLSearchParams(query);

  const xtList = params.getAll('xt');
  let infoHashBuf = null;
  let hasBtmh = false;

  for (const xt of xtList) {
    const mBtih = String(xt).trim().match(/^urn:btih:([A-Za-z0-9=]+)$/i);
    if (mBtih) {
      const token = mBtih[1];
      if (/^[0-9a-fA-F]{40}$/.test(token)) {
        infoHashBuf = Buffer.from(token, 'hex');
        break;
      }
      if (/^[A-Za-z2-7=]{32,}$/i.test(token)) {
        const decoded = decodeBase32(token);
        if (decoded.length === 20) {
          infoHashBuf = decoded;
          break;
        }
      }
      throw new Error('Invalid magnet btih hash length');
    }
    if (/^urn:btmh:/i.test(String(xt).trim())) {
      hasBtmh = true;
    }
  }

  if (!infoHashBuf) {
    if (hasBtmh) {
      throw new Error('BitTorrent v2-only magnets (btmh) without v1 btih hash are not supported');
    }
    throw new Error('Magnet link is missing a valid urn:btih info hash');
  }

  const infoHash = infoHashBuf.toString('hex');
  const dnRaw = params.get('dn');
  const name = dnRaw ? sanitizeDisplayName(dnRaw, infoHash) : infoHash;

  const trackers = [];
  const seenTr = new Set();
  for (const tr of params.getAll('tr')) {
    const clean = String(tr || '').trim();
    if (/^(https?|udp):\/\//i.test(clean) && !seenTr.has(clean)) {
      seenTr.add(clean);
      trackers.push(clean);
    }
  }

  const webSeeds = [];
  const seenWs = new Set();
  for (const ws of [...params.getAll('ws'), ...params.getAll('as')]) {
    const clean = String(ws || '').trim();
    if (/^https?:\/\//i.test(clean) && !seenWs.has(clean)) {
      seenWs.add(clean);
      webSeeds.push(clean);
    }
  }

  const xlRaw = params.get('xl');
  const exactLength = xlRaw && /^\d+$/.test(xlRaw) ? Number(xlRaw) : null;

  return {
    magnetUri: raw,
    infoHash,
    infoHashBuf,
    name,
    trackers,
    webSeeds,
    exactLength,
  };
}

export function parseInfoDict(infoBuf) {
  const rawBuf = Buffer.isBuffer(infoBuf) ? infoBuf : Buffer.from(infoBuf);
  const { value: info } = bencodeDecode(rawBuf, 0);
  if (!info || typeof info !== 'object' || Array.isArray(info) || Buffer.isBuffer(info)) {
    throw new Error('Torrent info section must be a bencoded dictionary');
  }

  const infoHashBuf = crypto.createHash('sha1').update(rawBuf).digest();
  const infoHash = infoHashBuf.toString('hex');

  const rawName = info['name.utf-8'] || info.name;
  const name = sanitizeDisplayName(rawName, infoHash);

  const pieceLength = Number(info['piece length']);
  if (!Number.isSafeInteger(pieceLength) || pieceLength <= 0) {
    throw new Error('Invalid or missing piece length in torrent info');
  }

  const piecesBuf = info.pieces;
  if (!Buffer.isBuffer(piecesBuf) || piecesBuf.length === 0 || piecesBuf.length % 20 !== 0) {
    throw new Error('Invalid pieces hashes buffer in torrent info');
  }
  const pieceCount = piecesBuf.length / 20;

  const files = [];
  let offset = 0;

  if (Array.isArray(info.files)) {
    for (let i = 0; i < info.files.length; i++) {
      const f = info.files[i];
      if (!f || typeof f !== 'object') {
        throw new Error(`Invalid file entry at index ${i}`);
      }
      const len = Number(f.length);
      if (!Number.isSafeInteger(len) || len < 0) {
        throw new Error(`Invalid file length at index ${i}`);
      }
      const rawSegs = Array.isArray(f['path.utf-8'])
        ? f['path.utf-8']
        : Array.isArray(f.path)
          ? f.path
          : null;
      if (!rawSegs || !rawSegs.length) {
        throw new Error(`Missing path segments for file index ${i}`);
      }
      const segments = sanitizeRelSegments([name, ...rawSegs]);
      files.push({
        index: i,
        path: segments.join('/'),
        segments,
        length: len,
        offset,
      });
      offset += len;
    }
  } else if (info.length !== undefined) {
    const len = Number(info.length);
    if (!Number.isSafeInteger(len) || len < 0) {
      throw new Error('Invalid file length in single-file torrent info');
    }
    const segments = sanitizeRelSegments([name]);
    files.push({
      index: 0,
      path: segments.join('/'),
      segments,
      length: len,
      offset: 0,
    });
    offset = len;
  } else {
    throw new Error('Torrent info has neither length nor files');
  }

  return {
    infoHash,
    infoHashBuf,
    infoBuf: rawBuf,
    name,
    pieceLength,
    piecesBuf,
    pieceCount,
    totalLength: offset,
    isPrivate: Boolean(info.private),
    isMultiFile: Array.isArray(info.files),
    files,
  };
}

export function parseTorrentBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const { value: root, infoSpan } = bencodeDecode(buf, 0);
  if (!root || typeof root !== 'object' || Array.isArray(root) || Buffer.isBuffer(root)) {
    throw new Error('Torrent file root must be a bencoded dictionary');
  }
  if (!infoSpan) {
    throw new Error('Torrent file is missing required info dictionary');
  }

  const infoBuf = buf.subarray(infoSpan.start, infoSpan.end);
  const meta = parseInfoDict(infoBuf);

  const trackers = [];
  const seenTr = new Set();
  const pushTracker = (raw) => {
    const s = Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : String(raw || '').trim();
    if (/^(https?|udp):\/\//i.test(s) && !seenTr.has(s)) {
      seenTr.add(s);
      trackers.push(s);
    }
  };

  if (root.announce) pushTracker(root.announce);
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) {
        for (const u of tier) pushTracker(u);
      } else {
        pushTracker(tier);
      }
    }
  }

  const webSeeds = [];
  const seenWs = new Set();
  const pushSeed = (raw) => {
    const s = Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : String(raw || '').trim();
    if (/^https?:\/\//i.test(s) && !seenWs.has(s)) {
      seenWs.add(s);
      webSeeds.push(s);
    }
  };
  if (Array.isArray(root['url-list'])) {
    for (const u of root['url-list']) pushSeed(u);
  } else if (root['url-list']) {
    pushSeed(root['url-list']);
  }

  return {
    ...meta,
    trackers,
    webSeeds,
    comment: Buffer.isBuffer(root.comment) ? root.comment.toString('utf8') : '',
  };
}
