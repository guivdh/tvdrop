// Source "json-api": any HTTP API that returns a JSON list of videos.
// No code needed: point it at your API in tvdrop.config.json.
//
// Options:
//   listUrl     URL that returns the list (required)
//   token       sent as "Authorization: Bearer <token>" (optional)
//   headers     extra headers for every request, e.g. { "X-Api-Key": "..." }
//   itemsPath   where the array is in the response, e.g. "data.videos"
//               (default: the response itself, or .items / .videos / .results / .data)
//   fields      field names in your API, if they differ from the defaults below
//   baseUrl     prefix for relative stream / image URLs (default: listUrl's origin)
//
// Default field names, all optional except id, title and stream:
//   id, title, year, overview, duration (seconds), size (bytes),
//   added (date or ms), genres (array), poster, backdrop, stream (video URL),
//   subtitles (array of { lang, label, url }: .srt / .vtt / .ass files)
'use strict';

const DEFAULT_FIELDS = {
  id: 'id', title: 'title', year: 'year', overview: 'overview', duration: 'duration',
  size: 'size', added: 'added', genres: 'genres', poster: 'poster', backdrop: 'backdrop', stream: 'stream', subtitles: 'subtitles',
};

function get(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

exports.create = function (options) {
  if (!options.listUrl) throw new Error('json-api: "listUrl" is required');
  const fields = Object.assign({}, DEFAULT_FIELDS, options.fields || {});
  const base = options.baseUrl || new URL(options.listUrl).origin;
  const headers = Object.assign({ Accept: 'application/json' }, options.headers || {});
  if (options.token) headers.Authorization = 'Bearer ' + options.token;
  const abs = (u) => (u ? new URL(u, base).toString() : null);
  // Send the API headers only to the API's own host, never to third-party CDNs.
  const apiHost = new URL(base).host;
  const target = (u) => {
    const url = abs(u);
    if (!url) return null;
    return new URL(url).host === apiHost ? { url, headers } : { url };
  };

  return {
    async list() {
      const r = await fetch(options.listUrl, { headers });
      if (!r.ok) throw new Error(`HTTP ${r.status} on ${options.listUrl}`);
      const body = await r.json();
      let arr = options.itemsPath ? get(body, options.itemsPath)
        : Array.isArray(body) ? body : body.items || body.videos || body.results || body.data;
      if (!Array.isArray(arr)) throw new Error('json-api: no array found in the response (set "itemsPath")');
      return arr.map((v) => {
        const added = get(v, fields.added);
        return {
          id: get(v, fields.id),
          title: get(v, fields.title),
          year: get(v, fields.year) || null,
          overview: get(v, fields.overview) || null,
          duration: Number(get(v, fields.duration)) || null,
          size: Number(get(v, fields.size)) || null,
          added: added ? new Date(added).getTime() || Number(added) : null,
          genres: get(v, fields.genres) || null,
          poster: target(get(v, fields.poster)),
          backdrop: target(get(v, fields.backdrop)),
          stream: get(v, fields.stream),
          subtitles: (get(v, fields.subtitles) || []).filter((sub) => sub && sub.url).map((sub) => {
            const t = target(sub.url);
            return { lang: sub.lang || null, label: sub.label || null, forced: Boolean(sub.forced), url: t.url, headers: t.headers };
          }),
        };
      }).filter((v) => v.id != null && v.title && v.stream);
    },
    async resolve(item) { return target(item.stream); },
  };
};
