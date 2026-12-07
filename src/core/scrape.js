// Extract candidate media URLs from page HTML (the clone's equivalent of
// GrabberActivity.processDocument). Deliberately conservative: only URLs with
// a known media extension survive.

const MEDIA_EXT =
  /\.(m3u8|mpd|mp4|m4v|mov|webm|ts|m2ts|m4s|mp3|m4a|aac|flac|ogg|opus|wav|vtt|ass|srt)(?:[?#]|$)/i;

function normalizeCandidate(raw, baseUrl) {
  if (!raw) return null;
  let value = String(raw).trim();
  if (!value) return null;
  value = value
    .replace(/&amp;/g, '&')
    .replace(/\\\//g, '/')
    .replace(/[)\],;]+$/, '');
  if (/^(data|blob|javascript|mailto|tel):/i.test(value)) return null;
  try {
    const url = new URL(value, baseUrl);
    if (!/^https?:$/i.test(url.protocol)) return null;
    if (!MEDIA_EXT.test(url.href)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * @param {string} html page source
 * @param {string} baseUrl page URL, used to resolve relative links
 * @returns {string[]} absolute, de-duplicated media URLs
 */
export function extractMediaUrls(html, baseUrl) {
  if (!html) return [];
  const found = new Set();
  const add = (raw) => {
    const url = normalizeCandidate(raw, baseUrl);
    if (url) found.add(url);
  };

  const attributes =
    /(?:src|href|data-src|data-url|data-video)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = attributes.exec(html)) !== null) add(match[1]);

  // Bare (possibly JSON-escaped) URLs in inline scripts.
  const bare = /https?:\\?\/\\?\/[^\s"'<>]+/gi;
  while ((match = bare.exec(html)) !== null) add(match[0]);

  return [...found];
}
