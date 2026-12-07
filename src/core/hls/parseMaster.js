// Multivariant (master) playlist parser.

import {
  absoluteUrl,
  isYes,
  numberOrNull,
  parseAttributes,
  parseResolution,
} from './util.js';

function buildVariant(attributes, uri, baseUrl) {
  return {
    uri: absoluteUrl(uri, baseUrl),
    bandwidth: numberOrNull(attributes.BANDWIDTH),
    averageBandwidth: numberOrNull(attributes['AVERAGE-BANDWIDTH']),
    resolution: parseResolution(attributes.RESOLUTION),
    codecs: attributes.CODECS ?? null,
    frameRate: numberOrNull(attributes['FRAME-RATE']),
    audioGroup: attributes.AUDIO ?? null,
    subtitlesGroup: attributes.SUBTITLES ?? null,
    hdcpLevel: attributes['HDCP-LEVEL'] ?? null,
  };
}

/**
 * @param {string} text
 * @param {string} baseUrl absolute playlist URL (used for relative URIs)
 */
export function parseMasterPlaylist(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const variants = [];
  const renditions = [];
  const iframeVariants = [];
  let pendingVariant = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingVariant = parseAttributes(
        line.slice('#EXT-X-STREAM-INF:'.length),
      );
      continue;
    }

    if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const attributes = parseAttributes(
        line.slice('#EXT-X-I-FRAME-STREAM-INF:'.length),
      );
      iframeVariants.push(buildVariant(attributes, attributes.URI, baseUrl));
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attributes = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      renditions.push({
        type: attributes.TYPE ?? null,
        groupId: attributes['GROUP-ID'] ?? null,
        name: attributes.NAME ?? null,
        language: attributes.LANGUAGE ?? null,
        assocLanguage: attributes['ASSOC-LANGUAGE'] ?? null,
        default: isYes(attributes.DEFAULT),
        autoselect: isYes(attributes.AUTOSELECT),
        forced: isYes(attributes.FORCED),
        uri: absoluteUrl(attributes.URI, baseUrl),
        channels: attributes.CHANNELS ?? null,
        instreamId: attributes['INSTREAM-ID'] ?? null,
        characteristics: attributes.CHARACTERISTICS ?? null,
      });
      continue;
    }

    if (line.startsWith('#')) continue;

    // A bare URI following #EXT-X-STREAM-INF is the variant playlist.
    if (pendingVariant) {
      variants.push(buildVariant(pendingVariant, line, baseUrl));
      pendingVariant = null;
    }
  }

  return { variants, renditions, iframeVariants };
}
