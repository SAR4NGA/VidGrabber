// Media classification primitives shared by the probe and the parsers.
// No Electron / DOM imports here: this module must stay unit-testable headless.

export const MediaKind = Object.freeze({
  MP4: 'mp4',
  TS: 'ts',
  HLS: 'hls',
  DASH: 'dash',
  SUBTITLE: 'subtitle',
  IMAGE: 'image',
  AUDIO: 'audio',
  PAGE: 'page',
  UNKNOWN: 'unknown',
});

const CONTENT_TYPE_RULES = [
  { test: /mpegurl|x-mpegurl/i, kind: MediaKind.HLS },
  { test: /dash\+xml/i, kind: MediaKind.DASH },
  { test: /^video\/mp2t/i, kind: MediaKind.TS },
  { test: /^video\//i, kind: MediaKind.MP4 },
  { test: /^audio\//i, kind: MediaKind.AUDIO },
  { test: /^image\//i, kind: MediaKind.IMAGE },
  { test: /text\/vtt|application\/x-ass|application\/x-subrip|subrip/i, kind: MediaKind.SUBTITLE },
  { test: /^text\/html|^application\/xhtml/i, kind: MediaKind.PAGE },
];

const EXTENSION_RULES = [
  { test: /\.m3u8$/i, kind: MediaKind.HLS },
  { test: /\.mpd$/i, kind: MediaKind.DASH },
  { test: /\.(mp4|m4v|mov)$/i, kind: MediaKind.MP4 },
  { test: /\.(ts|m2ts)$/i, kind: MediaKind.TS },
  { test: /\.(vtt|ass|srt)$/i, kind: MediaKind.SUBTITLE },
  { test: /\.(png|jpe?g|gif|webp|avif|bmp)$/i, kind: MediaKind.IMAGE },
  { test: /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i, kind: MediaKind.AUDIO },
];

/** Map a Content-Type header to a coarse media kind. */
export function kindFromContentType(contentType) {
  if (!contentType) return null;
  const value = contentType.split(';')[0].trim();
  for (const rule of CONTENT_TYPE_RULES) {
    if (rule.test.test(value)) return rule.kind;
  }
  return null;
}

/** Map a URL path extension to a coarse media kind. */
export function kindFromExtension(url) {
  if (!url) return null;
  const path = url.split('#')[0].split('?')[0];
  for (const rule of EXTENSION_RULES) {
    if (rule.test.test(path)) return rule.kind;
  }
  return null;
}

/**
 * Sniff the first bytes of a response. Returns a MediaKind for strong
 * signatures, otherwise null. Deliberately conservative: ambiguous bytes
 * must not be classified as media.
 */
export function sniffHead(bytes) {
  if (!bytes || bytes.length === 0) return null;
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096)));
  const text = head.toString('latin1');

  if (text.includes('#EXTM3U')) return MediaKind.HLS;
  if (/^\s*<\?xml/i.test(text) && /<MPD[\s>]/i.test(text)) return MediaKind.DASH;
  if (/^\uFEFF?WEBVTT/.test(text) || text.startsWith('WEBVTT')) return MediaKind.SUBTITLE;
  if (text.includes('[Script Info]')) return MediaKind.SUBTITLE;

  // ISO Base Media File Format: 4-byte size, then 'ftyp'.
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') {
    const brand = head.toString('latin1', 8, 12);
    if (brand === 'dasH' || brand === 'dash') return MediaKind.DASH;
    return MediaKind.MP4;
  }

  // MPEG-TS: 0x47 sync byte, repeated 188 bytes later when enough data.
  if (head[0] === 0x47 && (head.length < 189 || head[188] === 0x47)) {
    return MediaKind.TS;
  }

  // HTML is checked last so a media signature always wins.
  if (/^\s*<!doctype html/i.test(text) || /<html[\s>]/i.test(text)) return MediaKind.PAGE;

  return null;
}

/**
 * Combine content type, sniffed bytes, and URL extension into a decision.
 * Precedence: stream/page signatures > content type > extension.
 */
export function classify({ contentType, head, url }) {
  const sniffed = sniffHead(head);
  const fromType = kindFromContentType(contentType);

  if (
    sniffed === MediaKind.HLS ||
    sniffed === MediaKind.DASH ||
    sniffed === MediaKind.SUBTITLE ||
    sniffed === MediaKind.PAGE
  ) {
    return { kind: sniffed, source: 'sniff' };
  }
  if (fromType) return { kind: fromType, source: 'content-type' };
  if (sniffed) return { kind: sniffed, source: 'sniff' };

  const fromExt = kindFromExtension(url);
  if (fromExt) return { kind: fromExt, source: 'extension' };

  return { kind: MediaKind.UNKNOWN, source: 'none' };
}

/** Extract a filename from a Content-Disposition header. */
export function filenameFromDisposition(disposition) {
  if (!disposition) return null;
  // RFC 5987 form: filename*=UTF-8''name
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(disposition);
  if (extended) {
    try {
      return decodeURIComponent(extended[2].trim().replace(/^"|"$/g, ''));
    } catch {
      return extended[2].trim();
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(disposition);
  if (plain) {
    return (plain[2] ?? plain[1]).trim().replace(/^"|"$/g, '');
  }
  return null;
}

/** Last-resort filename derived from the URL path. */
export function guessNameFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    const last = path.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch {
    // fall through
  }
  return 'download';
}

export function isStreamKind(kind) {
  return kind === MediaKind.HLS || kind === MediaKind.DASH;
}
