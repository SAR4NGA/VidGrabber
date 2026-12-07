// Ranged multi-part downloader for plain files (MP4 first).
//
// Mirrors 1DM's behaviour:
//   - split the file into byte ranges and fetch them concurrently,
//   - validate 206 + Content-Range instead of trusting the server,
//   - fall back to a single stream when the server ignores Range,
//   - persist progress so a killed download resumes.
//
// No Electron / DOM imports.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const OPEN_FLAGS = fs.constants.O_RDWR | fs.constants.O_CREAT;
const MIN_CHUNK = 128 * 1024; // don't split files smaller than this per worker

export const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Encoding': 'identity',
};

export class RangeNotSupportedError extends Error {
  constructor(message = 'Server does not support byte ranges') {
    super(message);
    this.name = 'RangeNotSupportedError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('Download aborted', 'AbortError');
  }
  const error = new Error('Download aborted');
  error.name = 'AbortError';
  return error;
}

function httpError(response) {
  return new Error(`HTTP ${response.status} ${response.statusText}`.trim());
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

/** Split a known total size into inclusive byte ranges. */
export function planSegments(total, connections = 4) {
  if (!Number.isFinite(total) || total <= 0) return [];
  const maxParts = Math.max(1, Math.ceil(total / MIN_CHUNK));
  const count = Math.max(1, Math.min(connections, maxParts));
  const chunk = Math.ceil(total / count);
  const segments = [];
  for (let start = 0; start < total; start += chunk) {
    segments.push({
      start,
      end: Math.min(start + chunk - 1, total - 1),
      downloaded: 0,
      length: 0,
    });
  }
  for (const segment of segments) {
    segment.length = segment.end - segment.start + 1;
  }
  return segments;
}

async function writeAt(fileHandle, chunk, position) {
  let written = 0;
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  while (written < buffer.length) {
    const { bytesWritten } = await fileHandle.write(
      buffer,
      written,
      buffer.length - written,
      position + written,
    );
    if (bytesWritten <= 0) throw new Error('write made no progress');
    written += bytesWritten;
  }
}

/** fetch with retries for transient network / 5xx / 429 failures. */
async function request(url, headers, options = {}) {
  const {
    signal,
    timeoutMs = 30000,
    retries = 3,
    fetch: fetchImpl = fetch,
  } = options;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) throw abortError();

    // The timeout guards connection + response headers only. Once headers have
    // arrived, a large body can legitimately take much longer than timeoutMs,
    // so the timer is cleared instead of aborting the whole download.
    const headerTimeout = new AbortController();
    const timer =
      timeoutMs > 0 ? setTimeout(() => headerTimeout.abort(), timeoutMs) : null;
    const signals = [signal, headerTimeout.signal].filter(Boolean);
    const combined =
      signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response;
    try {
      response = await fetchImpl(url, {
        headers,
        redirect: 'follow',
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      lastError = error;
      if (attempt < retries) await sleep(250 * 2 ** attempt);
      continue;
    } finally {
      if (timer) clearTimeout(timer);
    }

    const retryableStatus =
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429 ||
      response.status >= 500;

    if (!retryableStatus) return response;
    lastError = httpError(response);
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }

    if (attempt < retries) await sleep(250 * 2 ** attempt);
  }
  throw lastError ?? new Error(`request failed: ${url}`);
}

async function preflight(url, headers, options) {
  const response = await request(
    url,
    { ...headers, Range: 'bytes=0-0' },
    options,
  );

  const status = response.status;
  const contentRange = parseContentRange(response.headers.get('content-range'));
  const contentLength = Number(response.headers.get('content-length'));
  const etag = response.headers.get('etag');
  const lastModified = response.headers.get('last-modified');

  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }

  if (status === 206 && contentRange) {
    return {
      acceptRanges: true,
      total: contentRange.total ?? (Number.isFinite(contentLength) ? contentLength : null),
      etag,
      lastModified,
    };
  }
  if (status === 200) {
    return {
      acceptRanges: false,
      total: Number.isFinite(contentLength) ? contentLength : null,
      etag,
      lastModified,
    };
  }
  if (status === 416 && contentRange) {
    return { acceptRanges: true, total: contentRange.total, etag, lastModified };
  }
  if (!response.ok) throw httpError(response);

  return {
    acceptRanges: false,
    total: Number.isFinite(contentLength) ? contentLength : null,
    etag,
    lastModified,
  };
}

async function loadState(statePath) {
  try {
    return JSON.parse(await fsp.readFile(statePath, 'utf8'));
  } catch {
    return null;
  }
}

async function saveState(statePath, data) {
  try {
    await fsp.writeFile(statePath, JSON.stringify(data));
  } catch {
    // resume state is best-effort
  }
}

async function downloadSegment(ctx, segment) {
  let stall = 0;

  while (segment.downloaded < segment.length) {
    if (ctx.jobSignal.aborted) throw abortError();

    const position = segment.start + segment.downloaded;
    const before = segment.downloaded;

    const response = await request(
      ctx.url,
      { ...ctx.headers, Range: `bytes=${position}-${segment.end}` },
      {
        signal: ctx.jobSignal,
        timeoutMs: ctx.timeoutMs,
        retries: ctx.retries,
        fetch: ctx.fetchImpl,
      },
    );

    if (response.status === 200) {
      // Server ignored Range and is sending the whole file.
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      throw new RangeNotSupportedError();
    }

    if (response.status === 416) {
      const range = parseContentRange(response.headers.get('content-range'));
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      if (range?.total != null && position >= range.total) return;
      throw new Error(`HTTP 416 for range ${position}-${segment.end}`);
    }

    if (response.status !== 206) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      throw httpError(response);
    }

    const range = parseContentRange(response.headers.get('content-range'));
    if (!range) {
      throw new Error('missing or malformed Content-Range in 206 response');
    }
    if (range.start !== position) {
      throw new Error(
        `Content-Range mismatch: asked ${position}, got ${range.start}`,
      );
    }
    if (range.total != null && range.total !== ctx.total) {
      throw new Error(
        `file size changed during download (${ctx.total} -> ${range.total})`,
      );
    }
    if (!response.body) throw new Error('206 response had no body');

    const reader = response.body.getReader();
    let offset = position;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length - 1 > segment.end) {
          throw new Error('server sent bytes beyond the requested range');
        }
        await writeAt(ctx.fileHandle, value, offset);
        offset += value.length;
        segment.downloaded = offset - segment.start;
        ctx.downloaded += value.length;
        ctx.report();
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (segment.downloaded === before) {
      stall += 1;
      if (stall > ctx.retries + 1) {
        throw new Error(
          `no progress for range ${position}-${segment.end}`,
        );
      }
    } else {
      stall = 0;
    }
  }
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

async function singleStream(url, destPath, headers, options) {
  const {
    timeoutMs = 30000,
    retries = 3,
    signal,
    onProgress,
    statePath,
    fetch: fetchImpl = fetch,
  } = options;

  await fsp.rm(statePath, { force: true }).catch(() => {});
  const fileHandle = await fsp.open(destPath, 'w');

  try {
    const response = await request(url, headers, {
      signal,
      timeoutMs,
      retries,
      fetch: fetchImpl,
    });
    if (!response.ok) throw httpError(response);
    if (!response.body) throw new Error('response had no body');

    const total = Number(response.headers.get('content-length')) || null;
    const startedAt = Date.now();
    let position = 0;
    const reader = response.body.getReader();

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writeAt(fileHandle, value, position);
        position += value.length;

        if (onProgress) {
          const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.001);
          const speed = position / elapsed;
          onProgress({
            downloaded: position,
            total,
            percent: total ? Math.min(1, position / total) : null,
            bytesPerSecond: speed,
            etaSeconds:
              total && speed > 0 ? Math.max(0, (total - position) / speed) : null,
          });
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    return {
      path: destPath,
      bytes: position,
      segments: 1,
      singleStream: true,
      resumed: false,
    };
  } finally {
    await fileHandle.close();
  }
}

/**
 * Download a file to `destPath`.
 *
 * @param {string} url
 * @param {string} destPath
 * @param {{
 *   headers?: Record<string,string>,
 *   connections?: number,
 *   retries?: number,
 *   timeoutMs?: number,
 *   resume?: boolean,
 *   signal?: AbortSignal,
 *   onProgress?: (p: object) => void,
 *   expectedSize?: number|null,
 * }} [options]
 */
export async function downloadRanged(url, destPath, options = {}) {
  const {
    headers = {},
    connections = 4,
    retries = 3,
    timeoutMs = 30000,
    resume = true,
    signal,
    onProgress,
    expectedSize = null,
    fetch: fetchImpl = fetch,
  } = options;

  const mergedHeaders = { ...DEFAULT_HEADERS, ...headers };
  const dest = path.resolve(destPath);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const statePath = `${dest}.part.json`;

  if (signal?.aborted) throw abortError();

  const info = await preflight(url, mergedHeaders, {
    signal,
    timeoutMs,
    retries,
    fetch: fetchImpl,
  });
  const total = info.total ?? expectedSize ?? null;

  if (total == null || total <= 0 || !info.acceptRanges) {
    return singleStream(url, dest, mergedHeaders, {
      timeoutMs,
      retries,
      signal,
      onProgress,
      statePath,
      fetch: fetchImpl,
    });
  }

  const segments = planSegments(total, connections);
  let resumed = false;

  if (resume) {
    const saved = await loadState(statePath);
    if (
      saved &&
      saved.url === url &&
      saved.total === total &&
      saved.etag === (info.etag ?? null) &&
      saved.lastModified === (info.lastModified ?? null) &&
      Array.isArray(saved.segments) &&
      saved.segments.length === segments.length
    ) {
      for (let i = 0; i < segments.length; i += 1) {
        const previous = Number(saved.segments[i]?.downloaded) || 0;
        segments[i].downloaded = Math.max(
          0,
          Math.min(previous, segments[i].length),
        );
      }
      resumed = segments.some((segment) => segment.downloaded > 0);
    }
  }

  const fileHandle = await fsp.open(dest, OPEN_FLAGS);
  if (!resumed) await fileHandle.truncate(0);

  const job = new AbortController();
  const onUserAbort = () => job.abort(signal.reason ?? abortError());
  if (signal) signal.addEventListener('abort', onUserAbort, { once: true });

  const ctx = {
    url,
    headers: mergedHeaders,
    total,
    fileHandle,
    jobSignal: job.signal,
    timeoutMs,
    retries,
    fetchImpl,
    downloaded: segments.reduce((sum, s) => sum + s.downloaded, 0),
    startedAt: Date.now(),
    lastReport: 0,
    report: () => {},
  };

  ctx.report = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - ctx.lastReport < 100) return;
    ctx.lastReport = now;
    const elapsed = Math.max((now - ctx.startedAt) / 1000, 0.001);
    const speed = ctx.downloaded / elapsed;
    onProgress({
      downloaded: ctx.downloaded,
      total,
      percent: Math.min(1, ctx.downloaded / total),
      bytesPerSecond: speed,
      etaSeconds: speed > 0 ? Math.max(0, (total - ctx.downloaded) / speed) : null,
    });
  };

  let rangeUnsupported = false;
  let firstError = null;

  const persist = () =>
    saveState(statePath, {
      url,
      total,
      etag: info.etag ?? null,
      lastModified: info.lastModified ?? null,
      updatedAt: new Date().toISOString(),
      segments: segments.map((segment) => ({
        start: segment.start,
        end: segment.end,
        downloaded: segment.downloaded,
      })),
    });

  const timer = setInterval(persist, 1000);
  timer.unref?.();

  try {
    ctx.report(true);

    await runPool(
      segments.map((segment) => async () => {
        try {
          await downloadSegment(ctx, segment);
        } catch (error) {
          if (error instanceof RangeNotSupportedError) {
            rangeUnsupported = true;
            job.abort(error);
          }
          if (!firstError && error?.name !== 'AbortError') firstError = error;
          throw error;
        }
      }),
      Math.min(connections, segments.length),
    );
  } finally {
    clearInterval(timer);
    await persist();
    await fileHandle.close();
    if (signal) signal.removeEventListener('abort', onUserAbort);
  }

  if (signal?.aborted) throw abortError();

  if (rangeUnsupported) {
    await fsp.rm(statePath, { force: true }).catch(() => {});
    return singleStream(url, dest, mergedHeaders, {
      timeoutMs,
      retries,
      signal,
      onProgress,
      statePath,
      fetch: fetchImpl,
    });
  }

  if (firstError) throw firstError;

  await fsp.rm(statePath, { force: true }).catch(() => {});
  ctx.report(true);

  return {
    path: dest,
    bytes: segments.reduce((sum, s) => sum + s.length, 0),
    segments: segments.length,
    singleStream: false,
    resumed,
  };
}
