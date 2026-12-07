// URL probe: performs a cheap ranged request, sniffs the prefix, and classifies
// the resource. Mirrors 1DM's approach of trusting response bytes over URL
// extensions. No Electron / DOM imports.

import {
  classify,
  filenameFromDisposition,
  guessNameFromUrl,
  isStreamKind,
} from './model.js';
import { detectHlsType } from './hls/parser.js';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const DEFAULT_MAX_SNIFF = 256 * 1024;

/** Parse the total size out of a Content-Range header (`bytes 0-9/1234`). */
function totalFromContentRange(value) {
  if (!value) return null;
  const match = /\/(\d+)\s*$/.exec(value);
  return match ? Number(match[1]) : null;
}

/** Read at most `limit` bytes from a fetch Response body. */
async function readPrefix(response, limit) {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      bytes: buffer.subarray(0, limit),
      truncated: buffer.length > limit,
    };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;

  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const take = Math.min(value.length, limit - total);
      chunks.push(Buffer.from(value.subarray(0, take)));
      total += take;
      if (take < value.length) {
        truncated = true;
        break;
      }
      if (total >= limit) {
        truncated = true;
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancellation errors
    }
  }

  return { bytes: Buffer.concat(chunks), truncated };
}

/**
 * Probe a URL.
 *
 * @param {string} rawUrl
 * @param {{
 *   headers?: Record<string,string>,
 *   timeoutMs?: number,
 *   maxSniffBytes?: number,
 *   followRedirects?: boolean,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function probe(rawUrl, options = {}) {
  const {
    headers = {},
    timeoutMs = 20000,
    maxSniffBytes = DEFAULT_MAX_SNIFF,
    followRedirects = true,
    // Injectable so Electron can route the request through the browser
    // session (Chromium network stack + cookies) instead of Node's fetch.
    fetch: fetchImpl = globalThis.fetch,
  } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const requestHeaders = new Headers({
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    Range: 'bytes=0-',
    ...headers,
  });

  let response;
  try {
    response = await fetchImpl(rawUrl, {
      headers: requestHeaders,
      redirect: followRedirects ? 'follow' : 'manual',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const contentType = response.headers.get('content-type') || '';
  const contentRange = response.headers.get('content-range');
  const disposition = response.headers.get('content-disposition');
  // A 206 already proves the server honoured our Range request; the header is
  // only advisory and is often missing.
  const acceptRanges =
    response.status === 206 ||
    (response.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');

  const { bytes, truncated } = await readPrefix(response, maxSniffBytes);
  const { kind, source } = classify({
    contentType,
    head: bytes,
    url: response.url || rawUrl,
  });

  // For HLS, distinguish a multivariant (master) playlist from a media
  // playlist using the prefix we already fetched. The UI only needs to ask
  // for variants when there is a master.
  let hlsType = null;
  if (kind === 'hls') {
    hlsType = detectHlsType(bytes.toString('utf8'));
  }

  const contentLength = response.headers.get('content-length');
  const sizeBytes =
    totalFromContentRange(contentRange) ??
    (contentLength != null ? Number(contentLength) : null);

  return {
    requestedUrl: rawUrl,
    finalUrl: response.url || rawUrl,
    status: response.status,
    ok: response.ok,
    kind,
    kindSource: source,
    hlsType,
    isStream: isStreamKind(kind),
    contentType: contentType || null,
    sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
    acceptRanges,
    resumed: response.status === 206,
    contentRange: contentRange || null,
    filename: filenameFromDisposition(disposition) || guessNameFromUrl(response.url || rawUrl),
    disposition: disposition || null,
    sniffedBytes: bytes.length,
    truncated,
  };
}
