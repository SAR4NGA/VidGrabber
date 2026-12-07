// Media playlist parser: turns #EXTINF / #EXT-X-BYTERANGE / #EXT-X-MAP /
// #EXT-X-KEY state into an ordered list of segments. Key and init-segment
// state carry forward until replaced, matching the HLS spec and 1DM's parser.

import { absoluteUrl, parseAttributes, parseByteRange } from './util.js';

/**
 * @param {string} text
 * @param {string} baseUrl absolute playlist URL (used for relative URIs)
 */
export function parseMediaPlaylist(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

  const segments = [];
  let targetDuration = null;
  let mediaSequence = 0;
  let discontinuitySequence = 0;
  let playlistType = null;
  let endList = false;
  let sequence = 0;

  let pendingDuration = null;
  let pendingTitle = null;
  let pendingByteRange = null;
  let pendingDiscontinuity = false;
  let pendingGap = false;

  let currentKey = null;
  let currentMap = null;

  // Byte-range continuations (`length` without `@offset`) resume after the
  // previous range for the same URI.
  const endByUri = new Map();

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (line.startsWith('#EXTINF:')) {
        const value = line.slice('#EXTINF:'.length);
        const comma = value.indexOf(',');
        pendingDuration = Number(
          comma >= 0 ? value.slice(0, comma) : value,
        );
        pendingTitle = comma >= 0 ? value.slice(comma + 1) : '';
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingByteRange = parseByteRange(
          line.slice('#EXT-X-BYTERANGE:'.length),
        );
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attributes = parseAttributes(
          line.slice('#EXT-X-KEY:'.length),
        );
        const method = String(attributes.METHOD ?? 'NONE').toUpperCase();
        currentKey =
          method === 'NONE'
            ? null
            : {
                method,
                uri: absoluteUrl(attributes.URI, baseUrl),
                iv: attributes.IV ?? null,
                keyFormat: attributes.KEYFORMAT ?? null,
                keyFormatVersions: attributes.KEYFORMATVERSIONS ?? null,
              };
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attributes = parseAttributes(
          line.slice('#EXT-X-MAP:'.length),
        );
        currentMap = {
          uri: absoluteUrl(attributes.URI, baseUrl),
          byteRange: attributes.BYTERANGE
            ? parseByteRange(attributes.BYTERANGE)
            : null,
        };
      } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        targetDuration = Number(
          line.slice('#EXT-X-TARGETDURATION:'.length),
        );
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length));
        sequence = mediaSequence;
      } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
        discontinuitySequence = Number(
          line.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length),
        );
      } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
        playlistType = line
          .slice('#EXT-X-PLAYLIST-TYPE:'.length)
          .trim();
      } else if (line === '#EXT-X-ENDLIST') {
        endList = true;
      } else if (line === '#EXT-X-DISCONTINUITY') {
        pendingDiscontinuity = true;
      } else if (line === '#EXT-X-GAP') {
        pendingGap = true;
      }
      continue;
    }

    // A bare URI line is a media segment.
    let byteRange = null;
    if (pendingByteRange) {
      const offset =
        pendingByteRange.offset ?? (endByUri.get(line) ?? 0);
      byteRange = { length: pendingByteRange.length, offset };
      endByUri.set(line, offset + pendingByteRange.length);
    }

    segments.push({
      uri: absoluteUrl(line, baseUrl),
      rawUri: line,
      duration: Number.isFinite(pendingDuration) ? pendingDuration : null,
      title: pendingTitle || null,
      sequence,
      discontinuity: pendingDiscontinuity,
      gap: pendingGap,
      byteRange,
      key: currentKey ? { ...currentKey } : null,
      map: currentMap ? { ...currentMap } : null,
    });

    sequence += 1;
    pendingDuration = null;
    pendingTitle = null;
    pendingByteRange = null;
    pendingDiscontinuity = false;
    pendingGap = false;
  }

  const duration = segments.reduce(
    (sum, segment) => sum + (segment.duration ?? 0),
    0,
  );

  return {
    targetDuration,
    mediaSequence,
    discontinuitySequence,
    playlistType,
    endList,
    duration,
    segments,
  };
}
