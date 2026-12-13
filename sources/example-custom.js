// Template for a source written in code, when "json-api" is not enough
// (several requests, signed URLs, pagination...).
// 1. Copy this file, e.g. to sources/my-videos.js
// 2. Add it to tvdrop.config.json: { "id": "mine", "name": "Mes vidéos", "module": "my-videos", "options": {...} }
// 3. Restart pc-server.js
'use strict';

exports.create = function (options) {
  // options = the "options" object from tvdrop.config.json ("~" is expanded to your home folder).

  return {
    // Return every video of this source. Called at most once per minute
    // (listCacheSeconds), and when you press Red on the TV.
    async list() {
      // const r = await fetch('https://my-api.example/videos', { headers: { Authorization: 'Bearer ' + options.token } });
      // const videos = await r.json();
      const videos = [];
      return videos.map((v) => ({
        id: v.id,                 // required, unique in this source
        title: v.name,            // required
        year: v.year,             // optional
        overview: v.description,  // optional, shown on the TV
        duration: v.seconds,      // optional, seconds
        added: Date.parse(v.createdAt), // optional, for "Ajoutés récemment"
        genres: v.tags,           // optional, array of strings
        poster: v.imageUrl,       // optional: URL string, or { url, headers }
        // Any extra field you need later in resolve():
        streamId: v.streamId,
      }));
    },

    // Called when the TV plays a video. Return one of:
    //   { file: '/absolute/path/on/the/mac.mp4' }
    //   { url: 'https://...', headers: { Authorization: '...' } }
    // The Mac relays the stream to the TV, so tokens never reach the TV.
    async resolve(item) {
      return { url: 'https://my-api.example/stream/' + item.streamId, headers: { Authorization: 'Bearer ' + options.token } };
    },

    // Optional: thumbnail when the item has no poster. Same return format as resolve().
    // async thumb(item) { return { url: '...' }; },
  };
};
