import { Innertube } from 'youtubei.js/cf-worker';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

function createClient(): Promise<Innertube> {
  const memCache: Record<string, ArrayBuffer> = {};
  return Innertube.create({
    generate_session_locally: true,
    cache: {
      cache_dir: 'yt-cache',
      get: async (key: string) => memCache[key],
      set: async (key: string, value: ArrayBuffer) => {
        memCache[key] = value;
      },
      remove: async (key: string) => {
        delete memCache[key];
      },
    },
  });
}

function json(data: unknown, status = 200, maxAge = 0): Response {
  const headers: Record<string, string> = { ...CORS_HEADERS };
  if (maxAge > 0) {
    headers['Cache-Control'] = `public, max-age=${maxAge}`;
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function upgradeThumb(url: string): string {
  if (!url) return '';
  return url.replace(/=w\d+-h\d+/i, '=w544-h544');
}

function mapSong(item: any) {
  const id = item?.id || item?.video_id || '';
  const thumbs = item?.thumbnails || item?.thumbnail?.contents || [];
  const rawThumb =
    Array.isArray(thumbs) && thumbs.length > 0
      ? thumbs[thumbs.length - 1]?.url || ''
      : '';
  const artist =
    Array.isArray(item?.artists) && item.artists.length > 0
      ? item.artists.map((a: any) => a?.name).filter(Boolean).join(', ')
      : item?.author?.name || 'Unknown Artist';

  return {
    id,
    title: item?.title?.text || item?.title || 'Unknown Title',
    artist,
    album: item?.album?.name || '',
    duration: item?.duration?.seconds ?? 0,
    thumbnail: upgradeThumb(rawThumb),
    source: 'ytmusic',
  };
}

async function resolveAudioUrl(yt: Innertube, id: string) {
  const clients: Array<'IOS' | 'ANDROID' | 'TV' | 'WEB'> = ['IOS', 'ANDROID', 'TV', 'WEB'];
  const debug: any[] = [];

  for (const client of clients) {
    try {
      const info = await yt.getBasicInfo(id, { client });
      const status = info.playability_status?.status || 'UNKNOWN';
      const adaptive = info.streaming_data?.adaptive_formats || [];
      const regular = info.streaming_data?.formats || [];
      const all = [...adaptive, ...regular];

      const audioFormats = all
        .filter((f: any) => f.has_audio)
        .sort((a: any, b: any) => {
          const aAudioOnly = !a.has_video ? 1 : 0;
          const bAudioOnly = !b.has_video ? 1 : 0;
          if (aAudioOnly !== bAudioOnly) return bAudioOnly - aAudioOnly;
          const aM4a = String(a.mime_type || '').includes('mp4') ? 1 : 0;
          const bM4a = String(b.mime_type || '').includes('mp4') ? 1 : 0;
          if (aM4a !== bM4a) return bM4a - aM4a;
          return (b.bitrate || 0) - (a.bitrate || 0);
        });

      const best = audioFormats[0];
      let streamUrl = '';
      if (best) {
        if (best.url) {
          streamUrl = best.url;
        } else if (typeof best.decipher === 'function') {
          const deciphered = best.decipher(yt.session.player);
          streamUrl = deciphered instanceof Promise ? await deciphered : deciphered;
        }
      }

      debug.push({
        client,
        status,
        reason: info.playability_status?.reason || '',
        adaptiveCount: adaptive.length,
        audioCount: audioFormats.length,
        hasDirectUrl: Boolean(best?.url),
      });

      if (streamUrl) {
        return { info, best, streamUrl, client, debug };
      }
    } catch (e: any) {
      debug.push({ client, error: e?.message || String(e) });
    }
  }

  return { info: null, best: null, streamUrl: '', client: '', debug };
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/' || path === '/health') {
        return json({ ok: true, service: 'altum-ytmusic-api2' });
      }

      const yt = await createClient();

      if (path === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        const limit = Math.min(Number(url.searchParams.get('limit') || 20), 40);
        if (!q) return json({ success: false, error: 'Missing q parameter' }, 400);

        const res = await yt.music.search(q, { type: 'song' });
        const shelf = res.songs || res.contents?.find((s: any) => s?.contents?.length);
        const items = (shelf?.contents || [])
          .slice(0, limit)
          .map(mapSong)
          .filter((s: any) => s.id);
        return json({ success: true, results: items }, 200, 600);
      }

      if (path === '/api/stream') {
        const id = (url.searchParams.get('id') || '').trim();
        if (!id) return json({ success: false, error: 'Missing id parameter' }, 400);

        const resolved = await resolveAudioUrl(yt, id);
        if (!resolved.streamUrl || !resolved.info || !resolved.best) {
          return json(
            {
              success: false,
              error: 'No playable audio stream found',
              debug: resolved.debug,
            },
            404
          );
        }

        const rawThumb = resolved.info.basic_info?.thumbnail?.slice(-1)?.[0]?.url || '';
        return json({
          success: true,
          id,
          client: resolved.client,
          url: resolved.streamUrl,
          mimeType: resolved.best.mime_type || 'audio/mp4',
          bitrate: resolved.best.bitrate || 0,
          duration: resolved.info.basic_info?.duration || 0,
          title: resolved.info.basic_info?.title || 'Unknown Title',
          artist: resolved.info.basic_info?.author || 'Unknown Artist',
          thumbnail: upgradeThumb(rawThumb),
        });
      }

      if (path === '/api/suggestions') {
        const id = (url.searchParams.get('id') || '').trim();
        const limit = Math.min(Number(url.searchParams.get('limit') || 20), 40);
        if (!id) return json({ success: false, error: 'Missing id parameter' }, 400);

        const upNext = await yt.music.getUpNext(id, true);
        const raw = upNext?.contents || [];
        const items = raw
          .filter((item: any) => item?.video_id && item.video_id !== id)
          .slice(0, limit)
          .map(mapSong);

        return json({ success: true, results: items }, 200, 600);
      }

      return json({ success: false, error: 'Not found' }, 404);
    } catch (err: any) {
      return json({ success: false, error: err?.message || 'Internal error' }, 500);
    }
  },
};
