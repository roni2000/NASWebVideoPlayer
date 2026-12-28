# Video player for Synology NAS

Browse the video folders on your NAS and play them in any browser, on a computer, phone or tablet.

## Install

You need Container Manager (DSM 7.2 or later) and an Intel/AMD or 64-bit ARM NAS.

1. Copy this folder to the NAS, for example to `/volume1/docker/videoplayer`.
2. Copy `.env.example` to `.env` and set `VIDEO_HOME` to your video folder, for example `/volume1/video`.
3. Start it, either way:
   - **Container Manager:** Project > Create, pick the folder, use the existing `docker-compose.yml`, and build.
   - **SSH:** `cd /volume1/docker/videoplayer && sudo docker compose up -d --build`
4. Open `http://<nas-address>:8090`.

After changing `.env`, run `sudo docker compose up -d` again. After updating the code, add `--build`.

Set `PASSWORD` in `.env` to ask for a password before anything is shown, then restart the container
(`sudo docker compose restart`). Each browser stays signed in until it is closed or the app restarts.
After 3 wrong passwords, nobody can sign in for 10 minutes; restarting the container ends the wait.
Without `PASSWORD`, anyone who can reach the port can watch.

The app uses plain HTTP, so the password is not encrypted on its way to the NAS. Keep it on your home
network or VPN, or put it behind an HTTPS reverse proxy. The app changes nothing
in the video folder unless deleting and moving are turned on.

## Deleting and moving videos

Set both `ALLOW_DELETE=true` and `PASSWORD` in `.env`, then restart the container. Each video gets a
delete and a move button, also while it is playing. Without `PASSWORD`, `ALLOW_DELETE` is ignored.

Move lists all folders in `VIDEO_HOME`; pick one and the video goes there. If that folder already has a file
with exactly the same name, you choose: Stop changes nothing, Delete removes the video you are moving, and
Overwrite replaces the one already there. The folder list is loaded once; reload the page to see folders
added since.

Deleted and overwritten videos go to the `#recycle` folder in `VIDEO_HOME`, in the same subfolder as before. To restore
one, move it back with File Station. Disk space is freed when you empty `#recycle`. If `VIDEO_HOME` is the
top of a shared folder with Recycle Bin turned on, this is Synology's own recycle bin.

`VIDEO_HOME` must be inside one shared folder: videos cannot be moved between shared folders. In
`docker-compose.yml` it must be mounted with `read_only: false`. To rule out any changes, set it to `true`.

## Run without Docker

You need Node.js 20.12 or later and ffmpeg (on a Mac: `brew install ffmpeg`). Set `VIDEO_HOME` in `.env`, then:

```
npm ci
npm start
```

Thumbnails and temporary files go in `~/.cache/videoplayer`; set `CACHE_DIR` to change that.

## Settings (`.env`)

| Name | Default | Meaning |
| --- | --- | --- |
| `VIDEO_HOME` | required | Video home directory on the NAS |
| `PORT` | `8090` | Port to open in the browser |
| `PASSWORD` | none | Password asked for before the videos are shown |
| `ALLOW_DELETE` | off | `true` shows delete and move buttons on each video; needs `PASSWORD` |
| `PUID` / `PGID` | root | Run as this NAS user, who must be able to read `VIDEO_HOME`, and write to it to delete or move |
| `THUMB_CONCURRENCY` | `2` | Thumbnails made at once |
| `MAX_CONVERSIONS` | `3` | Files converted for playback at once; the oldest stops when a new one starts |
| `MAX_HEIGHT` | `1080` | Converted video is scaled down to this height |

## Keyboard

| Keys | Action |
| --- | --- |
| ⌘ ← / ⌘ → | Back / forward 1 minute |
| ⌥ ← / ⌥ → | Back / forward 15 seconds |
| ← / → | Back / forward 5 seconds |
| ⇧ ← / ⇧ → | Previous / next video (in Play all) |
| Space | Play or pause |
| M, F, Esc | Mute, full screen, stop |

## How files are played

- **MP4 (H.264) and WebM** are sent as they are.
- **H.264 in MKV, TS and similar** is repackaged while playing, which is light work for the NAS.
- **Everything else** (AVI, WMV, HEVC in browsers without HEVC support) is converted to H.264 while
  playing. This is done on the CPU: a small NAS may not keep up with 1080p or 4K sources.
  Lowering `MAX_HEIGHT` to `720` helps.

Conversion files are temporary and stay a few minutes' worth in size. Thumbnails are made once and
kept in the `cache` volume. Subtitles are not shown, and only the first audio track is played.
