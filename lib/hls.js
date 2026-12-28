// On-the-fly HLS for files the browser cannot open itself.
// A session is one ffmpeg process writing segments from a given point onward.
// Seeking beyond what has been produced starts a new session.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './library.js';
import { run } from './media.js';

const SEGMENT_SECONDS = 4;
const AHEAD = 20; // pause ffmpeg once this many segments are waiting
const BEHIND = 45; // delete segments this far behind the viewer
const IDLE_MS = 10 * 60_000;

export function createHls({ cacheDir, maxSessions, maxHeight }) {
  const root = path.join(cacheDir, 'hls');
  const sessions = new Map();

  async function init() {
    await fs.rm(root, { recursive: true, force: true }); // leftovers from a previous run
    await fs.mkdir(root, { recursive: true });
  }

  // When the picture is copied, playback can only begin on a keyframe. Find the
  // one at or before `at`, so the clock shown to the viewer stays exact.
  async function keyframeBefore(video, info, at) {
    if (at <= 0) return 0;
    try {
      const out = await run('ffprobe', ['-v', 'error', '-select_streams', String(info.video.index),
        '-read_intervals', `${at + info.startTime}%+#1`, '-show_entries', 'packet=pts_time',
        '-of', 'csv=p=0', `file:${video.file}`], { timeout: 20_000 });
      const pts = parseFloat(out);
      if (Number.isFinite(pts)) return Math.min(at, Math.max(0, pts - info.startTime));
    } catch { /* fall through */ }
    return at;
  }

  async function start(video, info, mode, requested) {
    const at = Math.max(0, Math.min(requested, Math.max(0, info.duration - 1)));
    const copy = mode === 'remux';
    const offset = copy ? await keyframeBefore(video, info, at) : at;

    while (sessions.size >= maxSessions) {
      const oldest = [...sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0];
      await stop(oldest.id);
    }

    const id = randomUUID();
    const dir = path.join(root, id);
    const session = {
      id, dir, offset, startAt: at - offset, lastUsed: Date.now(),
      wanted: 0, removed: 0, paused: false, exited: false, error: '',
    };
    sessions.set(id, session);
    await fs.mkdir(dir, { recursive: true });

    const picture = copy
      ? ['-c:v', 'copy', ...(info.video.codec === 'hevc' ? ['-tag:v', 'hvc1'] : [])]
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-maxrate', '8M', '-bufsize', '16M',
        '-pix_fmt', 'yuv420p', '-profile:v', 'high',
        '-vf', `${info.video.interlaced ? 'yadif,' : ''}scale=-2:'trunc(min(${maxHeight},ih)/2)*2'`,
        '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`];

    const child = spawn('ffmpeg', ['-v', 'error', '-nostdin',
      // a hair past the keyframe, so rounding never lands on the previous one
      ...(offset > 0 ? ['-ss', (offset + (copy ? 0.002 : 0)).toFixed(3)] : []),
      '-i', `file:${video.file}`,
      '-map', `0:${info.video.index}`, ...(info.audio ? ['-map', `0:${info.audio.index}`] : []),
      '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
      ...picture,
      '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000', '-af', 'aresample=async=1',
      '-max_muxing_queue_size', '2048',
      '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_list_size', '0',
      '-hls_playlist_type', 'event', '-hls_segment_type', 'fmp4',
      '-hls_flags', 'independent_segments+temp_file',
      '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', path.join(dir, '%d.m4s'),
      path.join(dir, 'index.m3u8'),
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    session.child = child;
    child.stderr.on('data', (d) => { session.error = (session.error + d).slice(-2000); });
    child.on('error', (err) => { session.exited = true; session.error = err.message; });
    child.on('close', (code) => {
      session.exited = true;
      if (code) console.warn(`ffmpeg stopped (${code}) on ${video.file}: ${session.error.trim()}`);
    });
    session.timer = setInterval(() => tend(session).catch(() => {}), 1000);

    try {
      await firstSegments(session);
    } catch (err) {
      await stop(id);
      throw err;
    }
    return { id, offset, startAt: session.startAt };
  }

  // Ready with a few segments, or with a single one if this file converts slowly.
  // Too short a first playlist makes players run dry before they ask for more.
  async function firstSegments(session) {
    const deadline = Date.now() + 45_000;
    let firstSeen = 0;
    while (Date.now() < deadline) {
      if (!sessions.has(session.id)) throw new HttpError(410, 'Playback was stopped');
      const text = await fs.readFile(path.join(session.dir, 'index.m3u8'), 'utf8').catch(() => '');
      const count = text.split('.m4s').length - 1;
      if (count) firstSeen ||= Date.now();
      if (count >= 4 || (count && (session.exited || Date.now() - firstSeen > 1500))) return;
      if (session.exited) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new HttpError(500, 'This file could not be converted for playback');
  }

  // Keep ffmpeg only a little ahead of the viewer and disk use small.
  async function tend(session) {
    if (Date.now() - session.lastUsed > IDLE_MS) return stop(session.id);
    const produced = (await fs.readdir(session.dir))
      .reduce((max, name) => Math.max(max, name.endsWith('.m4s') ? parseInt(name, 10) : -1), -1);
    if (!session.exited) {
      const farAhead = produced - session.wanted > AHEAD;
      if (farAhead !== session.paused) {
        session.child.kill(farAhead ? 'SIGSTOP' : 'SIGCONT');
        session.paused = farAhead;
      }
    }
    while (session.removed < session.wanted - BEHIND) {
      await fs.rm(path.join(session.dir, `${session.removed++}.m4s`), { force: true });
    }
  }

  async function stop(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearInterval(session.timer);
    if (session.child && !session.exited) {
      const closed = new Promise((r) => session.child.once('close', r));
      session.child.kill('SIGKILL');
      await closed;
    }
    await fs.rm(session.dir, { recursive: true, force: true });
  }

  function get(id) {
    const session = sessions.get(id);
    if (!session) throw new HttpError(404, 'This playback session has ended');
    session.lastUsed = Date.now();
    return session;
  }

  async function playlist(id) {
    const session = get(id);
    const text = await fs.readFile(path.join(session.dir, 'index.m3u8'), 'utf8');
    // Without this, Safari treats a growing playlist as live and starts near its end.
    return text.replace('#EXTM3U\n',
      `#EXTM3U\n#EXT-X-START:TIME-OFFSET=${session.startAt.toFixed(3)},PRECISE=YES\n`);
  }

  function segment(id, name) {
    const session = get(id);
    if (!/^(init\.mp4|\d+\.m4s)$/.test(name)) throw new HttpError(404, 'Not found');
    if (name !== 'init.mp4') session.wanted = parseInt(name, 10);
    return path.join(session.dir, name);
  }

  const stopAll = () => Promise.all([...sessions.keys()].map(stop));

  return { init, start, stop, stopAll, playlist, segment };
}
