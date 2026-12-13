# TV Drop

Watch the videos on your Mac on an LG webOS TV, over the local network. No cloud, no publishing:
the TV app is sideloaded in LG developer mode, and the Mac streams the files.

- `pc-server.js`: runs on the Mac. Collects videos from **sources** (a folder, your own API…)
  and streams them to the TV.
- `app/`: the TV app (webOS 5+, tested on a 2020 LG NanoCell).

What it does:

- Rows of films with posters, summaries, genres and ratings (TMDB), resume where you stopped.
- Audio tracks and subtitles, switched from the remote's colour keys.
- Subtitles embedded in the file, next to it, or downloaded from OpenSubtitles, checked against the
  film's dialogue and re-timed automatically. Manual shift and full style settings on the TV.
- Files the TV cannot read (AVI, Xvid, 10-bit H.264, DTS audio…) are converted on the fly by the Mac.
- Warns before the LG developer mode session expires (it would remove the app).

## Requirements

- macOS with [Node.js](https://nodejs.org) 22+ and [ffmpeg](https://ffmpeg.org): `brew install node ffmpeg`
- An LG webOS TV in developer mode, registered with the
  [ares CLI](https://webostv.developer.lge.com/develop/tools/cli-installation) as `tv`
  (`npm install -g @webos-tools/cli`, then `ares-setup-device`).

## Setup

```bash
npm install
cp .env.example .env
```

Put your keys in `.env` (it is in `.gitignore`, never commit it). `tvdrop.config.json` refers to
them as `"${NAME}"`. It is created from `tvdrop.config.example.json` on first run.

| `.env` | Used for | Where to get it |
|---|---|---|
| `TMDB_API_KEY` | posters, summaries | themoviedb.org › Settings › API |
| `OPENSUBTITLES_API_KEY` | online subtitles | opensubtitles.com › profile › API consumers |
| `OPENSUBTITLES_USERNAME`, `OPENSUBTITLES_PASSWORD` | optional, more downloads per day | your opensubtitles.com account |
| `MY_API_TOKEN` | optional, the `json-api` source | your own API |

Every key is optional: without one, that feature is simply off.

## Run the Mac server

Double-click **`TV Drop.command`**. A Terminal window opens with the server's log;
close it (or press Ctrl+C) to stop the server. The launcher:

- says so and does nothing if TV Drop is already running,
- installs the npm dependencies the first time,
- warns if ffmpeg is missing.

From a terminal, `npm start` does the same.

On the TV, open TV Drop: it finds the Mac on its own (it scans the local network).
On the home screen, **Red** reloads the list.

## Install the TV app

```bash
ares-package app -o out && ares-install -d tv out/com.local.tvdrop_*_all.ipk && ares-launch -d tv com.local.tvdrop
```

`app/config.js` can hold the Mac's address to skip the network scan.

## Sources

Each entry of `sources` in `tvdrop.config.json` is one row on the TV.

| Field | Meaning |
|---|---|
| `id` | Short unique name (letters, digits, dashes). Used in resume positions on the TV. |
| `name` | Row title on the TV. |
| `module` | File in `sources/` without `.js`. |
| `options` | Passed to the module. `~` means your home folder, `${NAME}` a value from `.env`. |
| `enabled` | `false` to turn a source off without deleting it. |
| `tmdb` | `false` to skip TMDB for this source. |

### `local`: a folder on the Mac

```json
{ "id": "films", "name": "Mes films", "module": "local", "options": { "folder": "~/Movies" } }
```

Read-only: never writes, moves or deletes anything. Titles and years are read from file names
(`The.Movie.2019.1080p.BluRay.x264` gives "The Movie", 2019). Without TMDB, thumbnails come from
macOS Quick Look (cached in `~/Library/Caches/tvdrop-thumbs`).

### `json-api`: your own API, no code

Your API returns a JSON list of videos. Map its field names with `fields`:

```json
{
  "id": "mon-api",
  "name": "Mon API",
  "module": "json-api",
  "options": {
    "listUrl": "https://my-api.example/videos",
    "token": "${MY_API_TOKEN}",
    "itemsPath": "data.videos",
    "fields": { "id": "uid", "title": "name", "stream": "file", "poster": "image", "overview": "summary" }
  }
}
```

Default field names: `id`, `title`, `stream` (required), `year`, `overview`, `duration` (seconds),
`size` (bytes), `added` (date), `genres` (array), `poster`, `backdrop`,
`subtitles` (array of `{ "lang", "label", "url" }`).
Relative URLs are resolved against `listUrl`. Other options: `headers` (extra request headers), `baseUrl`.

The token and headers are sent only to the API's own host, never to the TV:
the Mac relays the video. Seeking works if your API answers HTTP `Range` requests.

### Your own module, in code

Copy `sources/example-custom.js`, fill in `list()` and `resolve()`, and add it to the config.
`resolve()` returns `{ file: '/path/on/mac' }` or `{ url, headers }`.

## Posters and summaries (TMDB)

With `TMDB_API_KEY` set, the Mac looks up each film (title + year from the file name) on
The Movie Database and fills in the French title, summary, genres, runtime, rating, poster and
backdrop (`"tmdb": { "language": "fr-FR" }` in the config). Lookups run in the background and are
cached in `~/Library/Caches/tvdrop-tmdb.json`; the TV updates as they arrive. Episodes (`S01E02`)
are skipped. Data from a source (e.g. your API's own summary) always wins.

## Playback

| Key | Home | While playing |
|---|---|---|
| OK | Play / resume | Pause |
| ◀ ▶ | Move | −10 s / +10 s (presses add up) |
| ▲ | Move | Settings menu (audio, subtitles, style) |
| ▼ | Move | Settings menu |
| Red | Reload the list | Next audio track |
| Green | | Next subtitles (after the last one: off) |
| Yellow | Play from the start | Subtitles on / off |
| Blue | | Settings menu |
| ⏩ ⏪ | | +1 min / −1 min |
| ↩ | Quit | Back to the list; in the settings menu, closes it (the only key that does) |

### Files the TV cannot read

The Mac probes each file with ffprobe and picks how to send it:

- **direct**: the file as is (MP4, MKV, MOV, WebM, TS with H.264, HEVC, VP9, AV1, MPEG-2),
- **rewrapped**: other containers (AVI, WMV, FLV…) with a supported codec are rewrapped as MPEG-TS,
  no quality loss,
- **converted**: other video codecs (Xvid/DivX, 10-bit H.264, VC-1, WMV…) are converted to H.264 with
  Apple's hardware encoder, in real time.

If the TV still refuses a file, the app asks the Mac to convert it automatically.
In the last two modes, seeking restarts the stream at the new time.

### Audio tracks

webOS does not let a web app switch audio tracks, so for any track other than the default the
Mac rewraps the video with the chosen track (video copied). DTS, TrueHD and FLAC, which LG TVs
cannot decode, are converted to AC-3 (5.1 kept). The chosen tracks are remembered per video,
and the languages carry over to the next one.

### Subtitles

Listed in the tracks menu (Blue):

- embedded in the file (SRT, ASS, WebVTT; extracted by ffmpeg, cached in `~/Library/Caches/tvdrop-subs`).
  Picture subtitles (PGS, VobSub) are listed but cannot be shown;
- files next to the video: `Movie.srt`, `Movie.fr.srt`, `Movie.French.forced.srt`, or a `Subs/` folder.
  Windows-1252 files are decoded;
- from your API (`subtitles` field);
- from OpenSubtitles (below).

`"subtitleLanguages": ["fr", "en"]` limits the list to those languages (untagged ones are kept).

**Settings**, at the bottom of the tracks menu, with ◀ ▶ (a sample line shows while you adjust):

| Setting | Values |
|---|---|
| Shift | by 0.25 s, saved per film and subtitle, on top of the automatic fix |
| Size | small, medium, large, extra large |
| Colour | white, yellow, cyan, green |
| Background | none, light, band, solid |
| Outline | none, thin, thick, drop shadow |
| Weight | normal, semi-bold, bold |
| Font | sans-serif, serif, typewriter |
| Position | bottom, low, higher |

The style is saved on the TV for every film. "Style par défaut" resets it.

### Subtitles from OpenSubtitles

With `OPENSUBTITLES_API_KEY` set, **Chercher en ligne…** in the tracks menu searches
OpenSubtitles.com from the Mac. It identifies the film by the file's hash, then lists that film's
subtitles in your languages (`"opensubtitles": { "languages": "fr,en" }`). Subtitles made for the same
release as your file (e.g. "1080p BluRay x264") come first, marked "même version". Pick one:
the Mac downloads it to `~/Library/Caches/tvdrop-subs/online/` (never next to your videos) and turns it on.

### Subtitle check (sync with the film)

When a subtitle is turned on, the Mac checks it against the film's dialogue (`subsync.js`):

- It builds a "voice map" of the film once (about 15 s for a 2 h film, cached in
  `~/Library/Caches/tvdrop-subs/voice/`): every 100 ms, how much the speech band rises above
  the surrounding 4 s. For 5.1 audio it listens to the centre channel only.
- It slides the subtitle over that map (±2 min shift, and 23.976 / 24 / 25 fps conversions)
  and keeps the timing where the lines sit on speech.
- Verdict, shown on the TV and next to the subtitle in the menu:
  - **✓ synchro OK**,
  - **⟳ corrigé**: shifted and/or sped up, fixed automatically,
  - **⚠** a warning: no clear match (probably another version of the film), the subtitle
    stops early or runs past the end, or the shift changes during the film (different cut).

Tested on a real film: the right subtitle is recognised, shifts of +7 s or −42 s and
a 25 fps version are corrected, and random timings are rejected.

**Timing map.** Subtitles often jump inside a film (a reel change in the original release, a scene
cut or added in your version), so one global shift is not enough. Right after the global check, the
Mac measures the shift every minute along the whole film (5-minute windows, ±15 s), cuts the film
into parts of constant shift (parts closer than 0.4 s are merged), and places each jump at the pause
between two lines that fits the dialogue best. The TV applies each part's shift to its lines before
they show. A subtitle with a big jump is still recognised as the right one when most windows line up.
Tested on a real film: a real 1 s jump at 53 min was found, simulated cuts at 20, 25 and 70 min were
placed within 20 s, and none of 20 random subtitles was accepted.

**Automatic re-sync**, as a safety net: every 10 minutes of playback (stalls do not reset the count,
seeking does), the last 10 minutes are checked again and a new part is added from there if they
drifted by 0.5 s or more (the whole window and its last 5 minutes must agree). "Resynchroniser
maintenant" in the tracks menu runs it at once; "Resynchro auto" turns it off.

## LG developer mode

A developer-mode TV removes sideloaded apps when its session (1000 h) runs out. The Mac checks the
time left every 6 hours (over SSH with your ares device key, then with LG; the session token goes
only to developer.lge.com), and the TV shows a warning when less than two weeks remain.

```bash
npm run devmode          # time left
npm run devmode-extend   # extend the session, same as "Extend" in the TV's Developer Mode app
```

`"devmode": false` in the config turns this off.

## Files

| File | Role |
|---|---|
| `pc-server.js` | HTTP server: list, streaming, routes |
| `sources/` | `local`, `json-api`, and a template for your own |
| `tracks.js` | ffprobe / ffmpeg: tracks, subtitles, rewrap and conversion |
| `subsync.js` | subtitle check against the film's dialogue |
| `opensubs.js` | OpenSubtitles.com search and download |
| `tmdb.js` | TMDB posters and summaries |
| `devmode.js` | LG developer mode session |
| `app/` | TV app (HTML/JS for Chromium 68: ES2017, no optional chaining) |
| `TV Drop.command` | double-click launcher |
