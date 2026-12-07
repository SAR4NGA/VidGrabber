// Playlist entry point: detect master vs media, then parse.

import { parseMasterPlaylist } from './parseMaster.js';
import { parseMediaPlaylist } from './parseMedia.js';

export function isMasterPlaylist(text) {
  // #EXT-X-MEDIA-SEQUENCE must not match #EXT-X-MEDIA, hence the colon.
  return /^#EXT-X-(?:STREAM-INF|MEDIA|I-FRAME-STREAM-INF):/m.test(text);
}

/**
 * Classify a playlist body without a full parse. Returns 'master', 'media', or
 * null. Used by the probe to decide whether the UI should fetch variants.
 */
export function detectHlsType(text) {
  if (!text) return null;
  if (isMasterPlaylist(text)) return 'master';
  if (/^#EXTINF:/m.test(text)) return 'media';
  return null;
}

/**
 * @param {string} text playlist body
 * @param {string} baseUrl absolute URL used to resolve relative URIs
 */
export function parsePlaylist(text, baseUrl) {
  if (isMasterPlaylist(text)) {
    return { type: 'master', ...parseMasterPlaylist(text, baseUrl) };
  }
  return { type: 'media', ...parseMediaPlaylist(text, baseUrl) };
}

/**
 * Compact, UI-friendly variant list for a playlist. Media playlists return an
 * empty list; the caller keeps its single implicit stream.
 *
 * @param {string} text playlist body
 * @param {string} baseUrl absolute URL used to resolve relative URIs
 */
export function listVariants(text, baseUrl) {
  const parsed = parsePlaylist(text, baseUrl);
  if (parsed.type !== 'master') {
    return { type: parsed.type, variants: [], renditions: [] };
  }
  return {
    type: 'master',
    variants: parsed.variants.map((variant, index) => ({
      index,
      uri: variant.uri,
      bandwidth: variant.bandwidth,
      averageBandwidth: variant.averageBandwidth,
      resolution: variant.resolution,
      codecs: variant.codecs,
      audioGroup: variant.audioGroup,
    })),
    renditions: parsed.renditions,
  };
}

export { parseMasterPlaylist, parseMediaPlaylist };
