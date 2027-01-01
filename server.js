import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createLibrary, HttpError } from './lib/library.js';
import { probe, playbackMode, createThumbnailer } from './lib/media.js';
import { createHls } from './lib/hls.js';
import { createTrimmer } from './lib/trim.js';
import { createAuth } from './lib/auth.js';

const number = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

const here = path.dirname(fileURLToPath(import.meta.url));

// Docker sets VIDEO_DIR and CACHE_DIR itself. When run directly, settings come from .env
// (variables that are already set win) and the cache goes in the user's home folder.
const envFile = path.join(here, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const VIDEO_DIR = process.env.VIDEO_DIR || process.env.VIDEO_HOME || '/videos';
const CACHE_DIR = process.env.CACHE_DIR || path.join(os.homedir(), '.cache', 'videoplayer');
const PORT = number(process.env.PORT, 8080);

const auth = createAuth(process.env.PASSWORD);
// Deleting and moving need a password too; without one, anyone who can reach the port could do it.
const changesWanted = /^(true|yes|on|1)$/i.test((process.env.ALLOW_DELETE || '').trim());
const canChange = changesWanted && Boolean(process.env.PASSWORD);
if (changesWanted && !canChange) console.warn('ALLOW_DELETE is ignored because PASSWORD is not set');
const library = createLibrary(VIDEO_DIR);
const thumbnail = createThumbnailer({
  cacheDir: CACHE_DIR, concurrency: number(process.env.THUMB_CONCURRENCY, 2),
});
const hls = createHls({
  cacheDir: CACHE_DIR,
  maxSessions: number(process.env.MAX_CONVERSIONS, 3),
  maxHeight: number(process.env.MAX_HEIGHT, 1080),
});

const trimmer = createTrimmer({ cacheDir: CACHE_DIR, library });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.webm': 'video/webm', '.m4s': 'video/iso.segment',
};

// Only these files are reachable outside /api.
const STATIC = new Map([
  ['/', 'public/index.html'],
  ...['style.css', 'app.js', 'player.js', 'thumbs.js', 'icon.svg'].map((f) => [`/${f}`, `public/${f}`]),
  ['/vendor/hls.js', 'node_modules/hls.js/dist/hls.light.min.js'],
  ...['latin', 'latin-ext', 'hebrew', 'cyrillic', 'arabic'].map((s) => [
    `/vendor/rubik-${s}.woff2`, `node_modules/@fontsource-variable/rubik/files/rubik-${s}-wght-normal.woff2`,
  ]),
]);

// The password screen and what it needs; everything else waits for the password.
const LOGIN_PAGE = 'public/login.html';
STATIC.set('/login.js', 'public/login.js');
const isOpenToAll = (pathname) => ['/login.js', '/style.css', '/icon.svg'].includes(pathname)
  || (pathname.startsWith('/vendor/rubik-') && STATIC.has(pathname));

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Send a file with byte-range support; browsers need ranges to seek.
async function sendFile(req, res, file, cacheControl) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch (err) {
    throw err.code === 'ENOENT' ? new HttpError(404, 'Not found') : err;
  }
  const etag = `"${stat.size.toString(36)}-${Math.round(stat.mtimeMs).toString(36)}"`;
  const headers = {
    'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Accept-Ranges': 'bytes', 'Cache-Control': cacheControl, ETag: etag,
  };
  const finish = (status, extra) => {
    res.writeHead(status, { ...headers, ...extra });
    res.end();
  };

  if (req.headers['if-none-match'] === etag) return finish(304);

  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const rangeIsCurrent = !req.headers['if-range'] || req.headers['if-range'] === etag;
  if (range && (range[1] || range[2]) && rangeIsCurrent) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, stat.size - Number(range[2]));
    }
    if (start > end) return finish(416, { 'Content-Range': `bytes */${stat.size}` });
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  if (req.method === 'HEAD' || stat.size === 0) return finish(status);

  // The viewer may already have left while the file was being looked up. Piping to a closed
  // response throws and would leave the file open.
  if (res.destroyed) return;

  res.writeHead(status, headers);
  // The viewer seeking or leaving closes the connection early; that is not an error.
  pipeline(fs.createReadStream(file, { start, end, highWaterMark: 256 * 1024 }), res, () => {});
}

const api = {
  async 'POST /api/login'(req, res) {
    res.setHeader('Set-Cookie', await auth.login(req));
    res.writeHead(204).end();
  },

  async 'GET /api/list'(req, res, query) {
    sendJson(res, 200, { ...await library.list(query.get('path') || ''), canChange });
  },

  // DELETE and PATCH rather than POST: browsers do not let other websites send them here.
  async 'DELETE /api/video'(req, res, query) {
    if (!canChange) throw new HttpError(403, 'Deleting is turned off');
    const relative = query.get('path') || '';
    await library.remove(relative);
    console.log(`Moved to the recycle folder: ${relative}`);
    res.writeHead(204).end();
  },

  // Moves a video to the folder `to`. The page asks what to do when the name is taken.
  async 'PATCH /api/video'(req, res, query) {
    if (!canChange) throw new HttpError(403, 'Moving is turned off');
    const relative = query.get('path') || '';
    const to = query.get('to');
    if (to === null) throw new HttpError(400, 'No folder chosen');
    const existing = await library.move(relative, to, query.get('overwrite') === 'true');
    if (existing) return sendJson(res, 409, { error: 'That folder already has a video with this name', existing });
    console.log(`Moved to ${to || 'the top folder'}: ${relative}`);
    res.writeHead(204).end();
  },

  // Cuts the part between `from` and `to` out of a video. This can take minutes, so the answer comes
  // at once and the page asks for the progress. PUT for the same reason as above.
  async 'PUT /api/trim'(req, res, query) {
    if (!canChange) throw new HttpError(403, 'Trimming is turned off');
    const seconds = (name) => {
      if (!query.has(name)) return null;
      const value = Number(query.get(name) || NaN);
      if (!Number.isFinite(value) || value < 0) throw new HttpError(400, 'Bad position');
      return value;
    };
    const cut = { from: seconds('from'), to: seconds('to'), duration: seconds('duration') };
    sendJson(res, 202, await trimmer.start(query.get('path') || '', cut));
  },

  async 'GET /api/trim'(req, res, query) {
    if (!canChange) throw new HttpError(403, 'Trimming is turned off');
    sendJson(res, 200, trimmer.status(query.get('id')));
  },

  async 'GET /api/folders'(req, res) {
    if (!canChange) throw new HttpError(403, 'Moving is turned off');
    sendJson(res, 200, await library.folders());
  },

  async 'GET /api/thumb'(req, res, query) {
    const video = await library.video(query.get('path') || '');
    let file;
    try {
      file = await thumbnail(video, () => !res.destroyed);
      const { duration } = await probe(video);
      res.setHeader('X-Duration', duration.toFixed(1));
    } catch (err) {
      // 422 lets the page mark the file as damaged before anyone tries to play it
      if (err.damaged) throw new HttpError(422, 'This file is damaged or is not a video');
      throw new HttpError(404, 'No preview for this file');
    }
    if (res.destroyed) return;
    await sendFile(req, res, file, 'private, max-age=31536000, immutable');
  },

  // Tells the player how to play a file; starts a conversion when one is needed.
  async 'POST /api/play'(req, res, query) {
    const relative = query.get('path') || '';
    const video = await library.video(relative);
    let info;
    try {
      info = await probe(video);
    } catch (err) {
      console.warn(`Cannot read ${video.file}: ${err.message}`);
      throw new HttpError(422, 'This file is damaged or is not a video');
    }
    const caps = new Set((query.get('caps') || '').split(','));
    const mode = query.get('force') === 'transcode'
      ? 'transcode' : playbackMode(info, caps, path.extname(relative).toLowerCase());
    if (mode === 'direct') return sendJson(res, 200, { mode, duration: info.duration });

    const session = await hls.start(video, info, mode, Number(query.get('at')) || 0);
    if (res.destroyed) return hls.stop(session.id); // the viewer already left
    sendJson(res, 200, { mode, duration: info.duration, ...session });
  },

  async 'GET /api/file'(req, res, query) {
    const { file } = await library.video(query.get('path') || '');
    await sendFile(req, res, file, 'private, no-cache');
  },

  async 'POST /api/stop'(req, res, query) {
    await hls.stop(query.get('id'));
    res.writeHead(204).end();
  },
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  if (!auth.allowed(req) && !isOpenToAll(url.pathname) && url.pathname !== '/api/login') {
    if (url.pathname === '/' && method === 'GET') return sendFile(req, res, path.join(here, LOGIN_PAGE), 'no-store');
    throw new HttpError(401, 'Password needed');
  }

  const route = api[`${method} ${url.pathname}`];
  if (route) return route(req, res, url.searchParams);

  const part = /^\/api\/hls\/([\w-]+)\/([\w.]+)$/.exec(url.pathname);
  if (part && method === 'GET') {
    if (part[2] !== 'index.m3u8') {
      return sendFile(req, res, hls.segment(part[1], part[2]), 'private, no-store');
    }
    const text = await hls.playlist(part[1]);
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.end(text);
  }

  const file = method === 'GET' && STATIC.get(url.pathname);
  if (!file) throw new HttpError(404, 'Not found');
  return sendFile(req, res, path.join(here, file), 'no-cache');
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  handle(req, res).catch((err) => {
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) res.destroy();
    else sendJson(res, err.status || 500, { error: err.status ? err.message : 'Something went wrong on the server' });
  });
});

await hls.init();
await trimmer.init();
server.listen(PORT, () => console.log(`Video player on port ${PORT}, showing ${VIDEO_DIR}`));

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    await Promise.all([hls.stopAll(), trimmer.stop()]);
    process.exit(0);
  });
}
