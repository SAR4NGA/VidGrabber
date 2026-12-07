// HLS downloader: resolve a master playlist, fetch the chosen media playlist,
// download every segment (optionally AES-128 decrypt), and concatenate the
// init segment + segments into one file. MPEG-TS and fragmented-MP4 are both
// byte-concatenable, so no muxing is needed for a single track.
//
// No Electron / DOM imports.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { parsePlaylist } from '../hls/parser.js';
import { DEFAULT_HEADERS } from './ranged.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('Download aborted', 'AbortError');
  }
  const error = new Error('Download aborted');
  error.name = 'AbortError';
  return error;
}

function parseContentRange(value) {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

function isRetryable(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  try {
    await fsp.writeFile(file, JSON.stringify(data));
  } catch {
    // resume metadata is best-effort
  }
}

async function fetchBytes(url, headers, options = {}) {
  const {
    range,
    signal,
    retries = 3,
    timeoutMs = 30000,
    fetch: fetchImpl = fetch,
  } = options;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) throw abortError();

    // Timeout covers connection + headers; body reads are not capped because a
    // large segment can take longer than timeoutMs on a slow link.
    const headerTimeout = new AbortController();
    const timer =
      timeoutMs > 0 ? setTimeout(() => headerTimeout.abort(), timeoutMs) : null;
    const active = [signal, headerTimeout.signal].filter(Boolean);
    const combined = active.length > 1 ? AbortSignal.any(active) : active[0];

    const requestHeaders = { ...DEFAULT_HEADERS, ...headers };
    if (range) {
      requestHeaders.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    }

    try {
      let response;
      try {
        response = await fetchImpl(url, {
          headers: requestHeaders,
          redirect: 'follow',
          signal: combined,
        });
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (range) {
        if (response.status === 200) {
          // Server ignored Range; slice the full body ourselves.
          const full = Buffer.from(await response.arrayBuffer());
          const slice = full.subarray(
            range.offset,
            range.offset + range.length,
          );
          if (slice.length !== range.length) {
            throw new Error(`short byte range ${range.offset}+${range.length}`);
          }
          return slice;
        }
        if (response.status === 206) {
          const contentRange = parseContentRange(
            response.headers.get('content-range'),
          );
          if (contentRange && contentRange.start !== range.offset) {
            throw new Error(
              `Content-Range mismatch: asked ${range.offset}, got ${contentRange.start}`,
            );
          }
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length !== range.length) {
            throw new Error(
              `short byte range ${range.offset}+${range.length} (got ${bytes.length})`,
            );
          }
          return bytes;
        }
        if (isRetryable(response.status) && attempt < retries) {
          try {
            await response.body?.cancel();
          } catch {
            // ignore
          }
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw new Error(`HTTP ${response.status} for ${url}`);
      }

      if (!response.ok) {
        if (isRetryable(response.status) && attempt < retries) {
          try {
            await response.body?.cancel();
          } catch {
            // ignore
          }
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw new Error(`HTTP ${response.status} for ${url}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (signal?.aborted) throw abortError();
      lastError = error;
      if (attempt < retries) await sleep(250 * 2 ** attempt);
    }
  }

  throw lastError ?? new Error(`request failed: ${url}`);
}

async function fetchText(url, headers, options) {
  const bytes = await fetchBytes(url, headers, options);
  return bytes.toString('utf8');
}

function segmentIv(segment) {
  const explicit = segment.key?.iv;
  if (explicit) {
    const hex = String(explicit).replace(/^0x/i, '');
    return Buffer.from(hex.padStart(32, '0').slice(-32), 'hex');
  }
  // No IV attribute: HLS uses the media sequence number as a 128-bit
  // big-endian integer.
  const buffer = Buffer.alloc(16);
  buffer.writeBigUInt64BE(BigInt(segment.sequence), 8);
  return buffer;
}

function decryptSegment(data, key, iv, method) {
  if (method !== 'AES-128') {
    throw new Error(`unsupported HLS encryption method: ${method}`);
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function chooseVariant(master, selector) {
  const { variants } = master;
  if (variants.length === 0) throw new Error('master playlist has no variants');

  if (selector && typeof selector === 'object' && selector.uri) {
    return selector;
  }
  if (typeof selector === 'number') {
    const variant = variants[selector];
    if (!variant) throw new Error(`variant index ${selector} out of range`);
    return variant;
  }
  if (typeof selector === 'function') {
    return selector(variants) ?? variants[0];
  }
  return [...variants].sort(
    (a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  )[0];
}

function findAudioRendition(master, variant) {
  if (!variant.audioGroup) return null;
  const matches = master.renditions.filter(
    (r) => r.type === 'AUDIO' && r.groupId === variant.audioGroup && r.uri,
  );
  return matches.find((r) => r.default) ?? matches[0] ?? null;
}

async function runPool(tasks, limit) {
  const queue = tasks.slice();
  const workers = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const task = queue.shift();
          await task();
        }
      })(),
    );
  }
  return Promise.allSettled(workers);
}

/**
 * Download an HLS stream to a single file.
 *
 * @param {string} playlistUrl
 * @param {string} destPath
 * @param {{
 *   headers?: Record<string,string>,
 *   connections?: number,
 *   retries?: number,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   onProgress?: (p: object) => void,
 *   variant?: number|object|((variants: object[]) => object),
 *   resume?: boolean,
 * }} [options]
 */
export async function downloadHls(playlistUrl, destPath, options = {}) {
  const {
    headers = {},
    connections = 4,
    retries = 3,
    timeoutMs = 30000,
    signal,
    onProgress,
    variant: selector,
    resume = true,
    fetch: fetchImpl = fetch,
  } = options;

  const dest = path.resolve(destPath);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const partsDir = `${dest}.parts`;
  const manifestPath = `${dest}.parts.json`;
  await fsp.mkdir(partsDir, { recursive: true });

  if (signal?.aborted) throw abortError();

  // 1. Load the playlist and resolve down to a media playlist.
  const firstText = await fetchText(playlistUrl, headers, {
    signal,
    retries,
    timeoutMs,
    fetch: fetchImpl,
  });
  let first = parsePlaylist(firstText, playlistUrl);

  let master = null;
  let variant = null;
  let audioUri = null;

  if (first.type === 'master') {
    master = first;
    variant = chooseVariant(master, selector);
    const mediaText = await fetchText(variant.uri, headers, {
      signal,
      retries,
      timeoutMs,
      fetch: fetchImpl,
    });
    const media = parsePlaylist(mediaText, variant.uri);
    if (media.type !== 'media') {
      throw new Error('selected variant is not a media playlist');
    }
    first = media;
    audioUri = findAudioRendition(master, variant)?.uri ?? null;
  }

  const media = first;
  const segments = media.segments ?? [];
  if (segments.length === 0) throw new Error('media playlist has no segments');

  const encrypted = segments.some((segment) => segment.key);
  const initSegment = segments.find((segment) => segment.map)?.map ?? null;

  // Resume identity: the same playlist, variant, init and segment list (URIs,
  // byte ranges, keys) must match before reusing previously downloaded parts.
  const manifest = {
    url: playlistUrl,
    variantUri: variant?.uri ?? null,
    audioUri,
    init: initSegment,
    segments: segments.map((segment) => ({
      uri: segment.uri,
      byteRange: segment.byteRange,
      key: segment.key,
      map: segment.map,
    })),
  };

  let resumed = false;
  if (resume) {
    const saved = await readJson(manifestPath);
    if (saved && JSON.stringify(saved) === JSON.stringify(manifest)) {
      resumed = true;
    }
  }

  if (!resumed) {
    await fsp.rm(partsDir, { recursive: true, force: true });
    await fsp.mkdir(partsDir, { recursive: true });
    await writeJson(manifestPath, manifest);
  }

  // 2. Key cache (fetch each key URI once).
  const keyCache = new Map();
  const getKey = (uri) => {
    if (!uri) throw new Error('encrypted segment has no key URI');
    if (!keyCache.has(uri)) {
      keyCache.set(
        uri,
        fetchBytes(uri, headers, { signal, retries, timeoutMs, fetch: fetchImpl }).then(
          (key) => {
            if (key.length !== 16) {
              throw new Error(`HLS key must be 16 bytes, got ${key.length}`);
            }
            return key;
          },
        ),
      );
    }
    return keyCache.get(uri);
  };

  const ctx = {
    headers,
    key: getKey,
    signal,
    retries,
    timeoutMs,
    downloaded: 0,
    done: 0,
    total: segments.length,
    report: () => {},
  };

  ctx.report = (force = false) => {
    if (!onProgress) return;
    onProgress({
      segmentsDone: ctx.done,
      segmentsTotal: ctx.total,
      downloaded: ctx.downloaded,
      percent: ctx.total ? ctx.done / ctx.total : null,
      encrypted,
    });
    if (force) ctx.done = ctx.total;
  };

  // 3. Download segments concurrently into ordered part files.
  const partFiles = new Array(segments.length);
  let firstError = null;

  const tasks = segments.map((segment, index) => async () => {
    try {
      const file = path.join(
        partsDir,
        `${String(index).padStart(6, '0')}.part`,
      );

      // A previous run may already have this segment. Reuse it.
      if (resumed) {
        try {
          const stat = await fsp.stat(file);
          if (stat.isFile() && stat.size > 0) {
            partFiles[index] = file;
            ctx.downloaded += stat.size;
            ctx.done += 1;
            ctx.report();
            return;
          }
        } catch {
          // missing part: download it below
        }
      }

      const raw = await fetchBytes(segment.uri, headers, {
        signal,
        retries,
        timeoutMs,
        fetch: fetchImpl,
        range: segment.byteRange ?? undefined,
      });

      let data = raw;
      if (segment.key) {
        const keyFormat = segment.key.keyFormat;
        if (keyFormat && keyFormat.toLowerCase() !== 'identity') {
          throw new Error(`unsupported key format: ${keyFormat}`);
        }
        const key = await getKey(segment.key.uri);
        data = decryptSegment(
          raw,
          key,
          segmentIv(segment),
          segment.key.method,
        );
      }

      // Write to a temp file and rename so a crash never leaves a truncated
      // part that resume would trust.
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, file);
      partFiles[index] = file;
      ctx.downloaded += raw.length;
      ctx.done += 1;
      ctx.report();
    } catch (error) {
      if (!firstError && error?.name !== 'AbortError') firstError = error;
      throw error;
    }
  });

  await runPool(tasks, Math.min(connections, segments.length));

  if (signal?.aborted) throw abortError();
  if (firstError) throw firstError;

  // 4. Concatenate init segment + parts in segment order.
  const output = await fsp.open(dest, 'w');
  try {
    if (initSegment) {
      const init = await fetchBytes(initSegment.uri, headers, {
        signal,
        retries,
        timeoutMs,
        range: initSegment.byteRange
          ? {
              offset: initSegment.byteRange.offset ?? 0,
              length: initSegment.byteRange.length,
            }
          : undefined,
      });
      await output.write(init);
    }
    for (const file of partFiles) {
      if (!file) throw new Error('missing downloaded segment part');
      const data = await fsp.readFile(file);
      await output.write(data);
    }
  } finally {
    await output.close();
  }

  // Only discard the resume state once the final file is complete.
  await fsp.rm(partsDir, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(manifestPath, { force: true }).catch(() => {});

  ctx.report(true);

  return {
    path: dest,
    segments: segments.length,
    encrypted,
    bytes: ctx.downloaded,
    variant,
    audioUri,
    resumed,
  };
}
