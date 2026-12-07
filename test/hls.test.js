import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parsePlaylist,
  isMasterPlaylist,
  listVariants,
  detectHlsType,
} from '../src/core/hls/parser.js';
import { parseAttributes, parseByteRange, parseResolution } from '../src/core/hls/util.js';

const BASE = 'https://example.com/hls/master.m3u8';

test('parses attribute lists, including quoted commas', () => {
  const attrs = parseAttributes(
    'BANDWIDTH=5000000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080',
  );
  assert.equal(attrs.BANDWIDTH, '5000000');
  assert.equal(attrs.CODECS, 'avc1.640028,mp4a.40.2');
  assert.equal(attrs.RESOLUTION, '1920x1080');
});

test('parses resolution and byte ranges', () => {
  assert.deepEqual(parseResolution('1280x720'), { width: 1280, height: 720 });
  assert.equal(parseResolution('nope'), null);
  assert.deepEqual(parseByteRange('500000@1000'), {
    length: 500000,
    offset: 1000,
  });
  assert.deepEqual(parseByteRange('400000'), { length: 400000, offset: null });
});

const MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
video/1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"
https://cdn.example.com/video/720p.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,URI="iframes/720p.m3u8"
`;

test('detects master vs media playlists', () => {
  assert.equal(isMasterPlaylist(MASTER), true);
  assert.equal(
    isMasterPlaylist('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\na.ts\n'),
    false,
  );

  assert.equal(detectHlsType(MASTER), 'master');
  assert.equal(
    detectHlsType('#EXTM3U\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST\n'),
    'media',
  );
  assert.equal(detectHlsType('#EXTM3U\n'), null);
  assert.equal(detectHlsType(''), null);
});

test('parses variants, renditions and I-frame playlists', () => {
  const parsed = parsePlaylist(MASTER, BASE);

  assert.equal(parsed.type, 'master');
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.renditions.length, 2);
  assert.equal(parsed.iframeVariants.length, 1);

  const [first, second] = parsed.variants;
  assert.equal(first.uri, 'https://example.com/hls/video/1080p.m3u8');
  assert.equal(first.bandwidth, 5000000);
  assert.equal(first.averageBandwidth, 4500000);
  assert.deepEqual(first.resolution, { width: 1920, height: 1080 });
  assert.equal(first.codecs, 'avc1.640028,mp4a.40.2');
  assert.equal(first.audioGroup, 'aud');
  assert.equal(first.subtitlesGroup, 'subs');

  // Already-absolute URIs are left alone.
  assert.equal(second.uri, 'https://cdn.example.com/video/720p.m3u8');

  const audio = parsed.renditions.find((r) => r.type === 'AUDIO');
  assert.equal(audio.default, true);
  assert.equal(audio.uri, 'https://example.com/hls/audio/en.m3u8');
  assert.equal(audio.language, 'en');

  assert.equal(
    parsed.iframeVariants[0].uri,
    'https://example.com/hls/iframes/720p.m3u8',
  );
});

test('listVariants returns indexed, UI-shaped variants', () => {
  const list = listVariants(MASTER, BASE);

  assert.equal(list.type, 'master');
  assert.equal(list.variants.length, 2);
  assert.equal(list.variants[0].index, 0);
  assert.equal(list.variants[1].index, 1);
  assert.deepEqual(list.variants[0].resolution, { width: 1920, height: 1080 });
  assert.equal(list.variants[0].bandwidth, 5000000);
  assert.equal(list.variants[0].audioGroup, 'aud');

  // Media playlists expose no variants; the caller keeps its single stream.
  const media = listVariants('#EXTM3U\n#EXTINF:4,\na.ts\n', BASE);
  assert.equal(media.type, 'media');
  assert.deepEqual(media.variants, []);
});

const MEDIA = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0123456789abcdef0123456789abcdef
#EXTINF:6.006,
seg0.m4s
#EXTINF:5.989,
#EXT-X-BYTERANGE:500000@1000
seg1.m4s
#EXTINF:6.0,
#EXT-X-BYTERANGE:400000
seg1.m4s
#EXT-X-KEY:METHOD=NONE
#EXTINF:4.0,
seg2.m4s
#EXT-X-ENDLIST
`;

test('parses media segments with key, map, byterange and sequence state', () => {
  const parsed = parsePlaylist(MEDIA, 'https://example.com/hls/index.m3u8');

  assert.equal(parsed.type, 'media');
  assert.equal(parsed.targetDuration, 6);
  assert.equal(parsed.mediaSequence, 10);
  assert.equal(parsed.endList, true);
  assert.equal(parsed.segments.length, 4);
  assert.ok(Math.abs(parsed.duration - 21.995) < 1e-9);

  const [s0, s1, s2, s3] = parsed.segments;
  assert.deepEqual(
    parsed.segments.map((s) => s.sequence),
    [10, 11, 12, 13],
  );
  assert.equal(s0.uri, 'https://example.com/hls/seg0.m4s');

  // Init segment and key inherit across segments.
  assert.deepEqual(s0.map, {
    uri: 'https://example.com/hls/init.mp4',
    byteRange: { length: 720, offset: 0 },
  });
  assert.equal(s0.key.method, 'AES-128');
  assert.equal(s0.key.uri, 'https://example.com/hls/key.bin');
  assert.equal(s0.key.iv, '0x0123456789abcdef0123456789abcdef');
  assert.equal(s2.key.method, 'AES-128');

  // Explicit and continued byte ranges.
  assert.deepEqual(s1.byteRange, { length: 500000, offset: 1000 });
  assert.deepEqual(s2.byteRange, { length: 400000, offset: 501000 });

  // METHOD=NONE clears the key for later segments.
  assert.equal(s3.key, null);
  assert.equal(s3.uri, 'https://example.com/hls/seg2.m4s');
});
