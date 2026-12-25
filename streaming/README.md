# MovieZone 4K (own HLS/DASH server)

Streams titles **you own or are licensed to distribute** in 4K HEVC HDR10 (with an
H.264 SDR fallback), Dolby Digital Plus 5.1 / Atmos passthrough (with an AAC
fallback), and Hindi as the default audio.

On the site it shows up as the **MovieZone 4K** card in *Playback Servers*, but
only on titles that are in the library. The other servers are not changed.

## How it fits together

| Piece | What it does |
| --- | --- |
| `server.js` (main) | mounts this server at `/stream` (same origin as the site) |
| `streaming/server.js` | library API, HLS/DASH files with Range support, player pages |
| `streaming/public/player.*` | dash.js (Chrome/Edge/Firefox/TV), hls.js, or native HLS on Safari/iOS |
| `moviezone-player.js` | the `MovieZone 4K` source, its card and badges, failover + Continue Watching |
| `sw.js` | never caches `/stream/` (segments are large and use Range requests) |

## Add a title

Install ffmpeg 6 or newer with libx265, libx264 and zscale (`winget install Gyan.FFmpeg`).
You can also point `FFMPEG` / `FFPROBE` at the executables.

```sh
# movie, Hindi dub in a separate file
npm run stream:package -- --input movie.mkv --hindi hindi.mka --id fight-club --tmdb 550 --title "Fight Club" --year 1999

# Hindi is audio track 1 of the same file
npm run stream:package -- --input movie.mkv --hindi-track 1 --id my-movie --tmdb 12345

# one episode (one folder per episode)
npm run stream:package -- --input s01e02.mkv --hindi-track 1 --id got-s01e02 --tmdb 1399 --type tv --season 1 --episode 2
```

Useful flags: `--dry-run` (print the ffmpeg command), `--max 1080`, `--no-dolby`,
`--no-avc`, `--preset slow` (smaller files, slower encode), `--force` (replace).

The output goes to `streaming/media/<id>/`, or to `STREAM_MEDIA_DIR`. It is
gitignored and excluded from Vercel / Cloudflare deploys. The site picks up a
new title within a minute.

## Run

- `npm start`: the site, with the stream server at `http://localhost:3001/stream/`.
- `npm run stream`: the stream server on its own at `http://localhost:8090`.
- If it runs on a different host than the site, set
  `STREAM_FRAME_ANCESTORS="https://moviezone.dev"` on the stream server. Then add
  `<meta name="mz-stream-base" content="https://stream.example.com">` to `index.html`.

Serve it from a Node host with disk, or put a CDN in front of `/stream/media/`.
Serverless and Workers deploys cannot serve it. There the card stays hidden.

## Limits

- **Dolby Vision**: ffmpeg cannot create it. A DV source is packaged as HDR10, which DV TVs also play.
- **HEVC** needs hardware support in Chrome/Edge. Without it the player uses the H.264 1080p SDR ladder.
- **Dolby audio** plays where the platform has the decoder (Safari, Edge on Windows, most TVs).
  Elsewhere the AAC track is used.
- No DRM. Do not package content you are not allowed to distribute.

## Tests

`npm run test:stream` covers the server and the packager, offline.
