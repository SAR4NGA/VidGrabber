// Small helpers for HLS tag parsing.

/** Resolve a possibly-relative URI against the playlist URL. */
export function absoluteUrl(uri, baseUrl) {
  if (!uri) return null;
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

/**
 * Parse an HLS attribute list, e.g.
 *   BANDWIDTH=5000000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080
 * Commas inside double quotes are preserved.
 */
export function parseAttributes(source) {
  const attributes = {};
  if (!source) return attributes;
  const pattern = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    let value = match[2];
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    attributes[match[1]] = value;
  }
  return attributes;
}

/** `1920x1080` -> { width: 1920, height: 1080 } */
export function parseResolution(value) {
  if (!value) return null;
  const match = /^(\d+)\s*x\s*(\d+)$/i.exec(value.trim());
  return match
    ? { width: Number(match[1]), height: Number(match[2]) }
    : null;
}

/** `length` or `length@offset` -> { length, offset|null } */
export function parseByteRange(value) {
  if (!value) return null;
  const match = /^(\d+)(?:@(\d+))?$/.exec(value.trim());
  if (!match) return null;
  return {
    length: Number(match[1]),
    offset: match[2] != null ? Number(match[2]) : null,
  };
}

export function numberOrNull(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function isYes(value) {
  return String(value ?? '').toUpperCase() === 'YES';
}
