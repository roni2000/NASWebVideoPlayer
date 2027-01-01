// Cuts a part out of a video without converting anything: ffmpeg copies the packets that stay, so
// picture and sound keep their exact format and the work is mostly reading and writing the disk.
//
// A copied picture can only begin on a keyframe. So where the video goes on after a cut, it goes on
// from the last keyframe before the chosen point: a little too much stays, never too little.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './library.js';
import { probe, run } from './media.js';

const MIN_CUT = 0.2; // seconds; anything shorter is a slip of the finger
const MIN_LEFT = 1;
// Some tracks, DTS in TS files for one, only show their details after more data than ffmpeg reads by default
const PROBE_MORE = ['-probesize', '50M', '-analyzeduration', '30M'];

export function createTrimmer({ cacheDir, library }) {
  const dir = path.join(cacheDir, 'trim');
  const stateFile = path.join(dir, 'state.json');
  // trimmed: files this app made, whose original is already in the recycle folder
  // unfinished: the file being written, to clean up after a crash
  let state = { trimmed: [], unfinished: null };
  let job = null; // the current or last one; one at a time, as the disk is the limit
  let child = null;

  async function init() {
    await fs.mkdir(dir, { recursive: true });
    try {
      state = { ...state, ...JSON.parse(await fs.readFile(stateFile, 'utf8')) };
    } catch { /* first run */ }
    if (state.unfinished) {
      await fs.rm(state.unfinished, { force: true }).catch(() => {});
      await save({ unfinished: null });
    }
  }

  async function save(changes) {
    state = { ...state, ...changes };
    await fs.writeFile(`${stateFile}.tmp`, JSON.stringify(state));
    await fs.rename(`${stateFile}.tmp`, stateFile);
  }

  // Recognises a file also after it was moved to another folder.
  const identity = (stat) => `${stat.ino}-${stat.size}-${Math.round(stat.mtimeMs)}`;

  // Removes everything between `from` and `to` (seconds; null for the start or the end of the video).
  // `duration` is the length the viewer saw, to refuse a cut in a video that has changed since.
  async function start(relative, { from, to, duration }) {
    if (job && !job.finished) throw new HttpError(409, 'Another video is still being trimmed');
    const mine = { id: randomUUID(), progress: 0, finished: false };
    const before = job;
    job = mine; // taken from here on, so a second request cannot slip in
    try {
      const video = await library.editable(relative);
      const info = await probe(video);
      if (!info.duration) throw new HttpError(422, 'The length of this video is unknown, so it cannot be trimmed');
      if (Math.abs(info.duration - duration) > 0.1) {
        throw new HttpError(409, 'This video has changed. Open it again before trimming');
      }
      const plan = await makePlan(video, info, from, to);
      finish(mine, work(mine, relative, video, info, plan));
      return { id: mine.id };
    } catch (err) {
      job = before;
      throw err;
    }
  }

  function finish(mine, working) {
    working.then(
      (result) => Object.assign(mine, { finished: true, result }),
      (err) => {
        if (!(err instanceof HttpError)) console.error(err);
        const error = err instanceof HttpError ? err.message : 'This video could not be trimmed. It was not changed';
        Object.assign(mine, { finished: true, error });
      },
    );
  }

  function status(id) {
    if (job?.id !== id) throw new HttpError(404, 'The server restarted while trimming. Open the video again');
    return job;
  }

  // Which parts stay, in seconds from the start of the video.
  async function makePlan(video, info, from, to) {
    const start = Math.max(0, from ?? 0);
    const wanted = to === null ? null : Math.min(to, info.duration);
    if ((wanted ?? info.duration) - start < MIN_CUT) throw new HttpError(400, 'There is nothing to cut here');
    if (start + (wanted === null ? 0 : info.duration - wanted) < MIN_LEFT) {
      throw new HttpError(400, 'Nothing would be left of this video');
    }
    if (wanted === null) return { from: start, to: info.duration, key: null };
    const key = await keyframeBefore(video, info, wanted);
    if (!key || key.at - start < MIN_CUT) {
      throw new HttpError(400, 'This part is too short to cut: the picture can only continue at certain points, '
        + 'and there is none in it. Try a longer part');
    }
    return { from: start, to: key.at, key };
  }

  async function keyframeBefore({ file }, info, at) {
    for (const back of [15, 120]) {
      const begin = Math.max(0, at - back) + info.startTime;
      const out = await run('ffprobe', ['-v', 'error', '-select_streams', String(info.video.index),
        '-read_intervals', `${begin}%${at + info.startTime + 1}`,
        '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'json', `file:${file}`]);
      const found = JSON.parse(out).packets
        .filter((p) => p.flags.includes('K'))
        .map((p) => {
          const time = Number(p.pts_time ?? p.dts_time);
          return { time, at: time - info.startTime, delay: Math.max(0, time - Number(p.dts_time ?? time)) };
        })
        .filter((k) => k.at <= at + 0.001)
        .sort((a, b) => b.at - a.at)[0];
      if (found) return found;
    }
    return null;
  }

  async function work(mine, relative, video, info, plan) {
    const ext = path.extname(video.file).toLowerCase();
    const format = outputFormat(info.container, ext);
    const left = info.duration - (plan.to - plan.from);
    const needed = video.stat.size * (left / info.duration) * 1.02 + 50e6;
    const folder = path.dirname(video.file);
    const disk = await fs.statfs(folder);
    if (disk.bavail * disk.bsize < needed) {
      throw new HttpError(507, 'There is not enough free space on the NAS to trim this video');
    }

    // Starts with a dot, so it is never listed
    const temp = path.join(folder, `.trim-${mine.id}${ext}`);
    const list = path.join(dir, 'parts.txt');
    const chapters = path.join(dir, 'chapters.txt');
    await save({ unfinished: temp });
    try {
      await fs.writeFile(temp, '', { flag: 'wx' }).catch((err) => { throw library.changeError(err, 'trim'); });
      const source = await describe(video.file);
      const streams = source.streams.filter((s) => ['video', 'audio', 'subtitle'].includes(s.codec_type) && !isCover(s));
      await fs.writeFile(list, partList(video.file, info, plan, format[1]));
      await fs.writeFile(chapters, chapterList(source, info, plan));
      const covers = await saveCovers(video.file, source, format[1]);
      const fonts = format[1] === 'matroska' ? source.streams.filter((s) => s.codec_type === 'attachment') : [];
      await copy([
        // The list starts at 0. Without copyts a cover picture, which has no real time, can shift it
        '-copyts', ...PROBE_MORE, '-f', 'concat', '-safe', '0', '-auto_convert', '0', '-i', list,
        '-i', `file:${video.file}`, // for what belongs to the file as a whole
        '-f', 'ffmetadata', '-i', chapters,
        ...(format[1] === 'matroska' ? [] : covers.flatMap((c) => ['-f', 'image2', '-i', c.file])),
        ...streams.flatMap((s) => ['-map', `0:${s.index}`]),
        ...fonts.flatMap((s) => ['-map', `1:${s.index}`]),
        ...addCovers(covers, format[1], streams, fonts.length),
        '-map_metadata', '1', '-map_chapters', '2', '-c', 'copy', '-strict', '-2',
        // A subtitle from before the new beginning would push that beginning back
        ...(streams.some((s) => s.codec_type === 'subtitle') ? ['-bsf:s', 'noise=drop=lt(pts*tb\\,-0.1)'] : []),
        ...streams.flatMap((s, i) => [`-disposition:${i}`, flagsOf(s)]),
        '-max_muxing_queue_size', '4096', ...format, `file:${temp}`,
      ], (seconds) => { mine.progress = Math.min(0.99, seconds / left); });
      await check(temp, streams, left);

      // Same owner, rights and date as the original, so it keeps its place in the list
      const { uid, gid, mode, atime, mtime } = video.stat;
      await fs.chown(temp, uid, gid).catch(() => {}); // only root may do this
      await fs.chmod(temp, mode).catch(() => {});
      await fs.utimes(temp, atime, mtime).catch(() => {});
      const handle = await fs.open(temp, 'r');
      await handle.sync().finally(() => handle.close()); // on the disk before anything is replaced

      // Only the untouched original goes to the recycle folder, not the steps in between.
      const old = identity(video.stat);
      const keep = !state.trimmed.includes(old);
      const stat = await fs.stat(temp);
      // Noted first: if the app stops right now, the next cut still knows this file
      await save({ trimmed: [...state.trimmed.slice(-5000), identity(stat)] });
      await library.replace(relative, video.key, temp, keep);
      await save({ unfinished: null, trimmed: state.trimmed.filter((id) => id !== old) });
      const { duration } = await probe(await library.video(relative)).catch(() => ({ duration: left }));
      console.log(`Trimmed${keep ? ', original moved to the recycle folder' : ' again'}: ${relative}`);
      return { from: plan.from, to: plan.to, duration, size: stat.size, mtime: Math.round(stat.mtimeMs) };
    } catch (err) {
      await fs.rm(temp, { force: true }).catch(() => {});
      await save({ unfinished: null }).catch(() => {});
      throw err;
    }
  }

  // Cover pictures have no place in time, so they cannot be cut along: take them out first.
  async function saveCovers(file, source, format) {
    const types = { mjpeg: ['jpg', 'image/jpeg'], png: ['png', 'image/png'] };
    if (!['matroska', 'mp4', 'mov'].includes(format)) return [];
    const covers = [];
    for (const stream of source.streams.filter((s) => isCover(s) && types[s.codec_name])) {
      const [ext, type] = types[stream.codec_name];
      const target = path.join(dir, `cover${covers.length}.${ext}`);
      await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', `file:${file}`, '-map', `0:${stream.index}`,
        '-c', 'copy', '-frames:v', '1', '-f', 'image2', '-update', '1', target]);
      covers.push({ file: target, type, name: stream.tags?.filename || `cover.${ext}` });
    }
    return covers;
  }

  function copy(args, onProgress) {
    return new Promise((resolve, reject) => {
      // nice: playback goes first
      child = spawn('nice', ['-n', '19', 'ffmpeg', '-v', 'error', '-nostdin', '-y', '-nostats',
        '-progress', 'pipe:1', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = '';
      child.stdout.on('data', (d) => {
        const time = /out_time_us=(\d+)/.exec(d);
        if (time) onProgress(Number(time[1]) / 1e6);
      });
      child.stderr.on('data', (d) => { errors = (errors + d).slice(-2000); });
      child.on('error', reject);
      child.on('close', (code) => {
        child = null;
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with ${code} while trimming: ${errors.trim()}`));
      });
    });
  }

  // For shutting down. The unfinished file is removed here or, failing that, at the next start.
  async function stop() {
    if (!child) return;
    const closed = new Promise((r) => child.once('close', r));
    child.kill('SIGKILL');
    await closed;
    if (state.unfinished) await fs.rm(state.unfinished, { force: true }).catch(() => {});
  }

  return { init, start, status, stop };
}

const isCover = (stream) => Boolean(stream.disposition?.attached_pic);

const flagsOf = (stream) => Object.entries(stream.disposition || {})
  .filter(([, on]) => on).map(([name]) => name).join('+') || '0';

async function describe(file) {
  return JSON.parse(await run('ffprobe', ['-v', 'error', ...PROBE_MORE,
    '-show_format', '-show_streams', '-show_chapters', '-of', 'json', `file:${file}`]));
}

// The file goes back under its own name, so it must stay the same kind of file, whatever it is called.
function outputFormat(container, ext) {
  const has = (name) => container.split(',').includes(name);
  if (has('mp4')) return ['-f', ext === '.mov' ? 'mov' : ext === '.3gp' ? '3gp' : 'mp4'];
  if (has('matroska')) return ['-f', ext === '.webm' ? 'webm' : 'matroska'];
  if (has('mpegts')) return ['-f', 'mpegts', '-mpegts_m2ts_mode', ['.m2ts', '.mts'].includes(ext) ? '1' : '0'];
  if (has('mpeg')) return ['-f', 'vob'];
  if (has('ogg')) return ['-f', 'ogv'];
  for (const name of ['avi', 'asf', 'flv']) if (has(name)) return ['-f', name];
  throw new HttpError(422, 'This kind of video file cannot be trimmed');
}

// The parts that stay, for ffmpeg to read one after the other.
function partList(file, info, { from, key }, format) {
  const name = `file '${`file:${file}`.replaceAll("'", "'\\''")}'`;
  const lines = ['ffconcat version 1.0'];
  if (from > 0) {
    lines.push(name, `outpoint ${(from + info.startTime).toFixed(6)}`);
    // Frames are stored a little before they are shown. Without room for that, the first ones
    // after the cut would collide with the last ones before it. AVI has no times, only a count of
    // frames, so there a pause would put the sound out of step.
    if (key && format !== 'avi') lines.push(`duration ${(from + key.delay + 0.05).toFixed(6)}`);
  }
  if (key) lines.push(name, `inpoint ${key.time.toFixed(6)}`);
  return `${lines.join('\n')}\n`;
}

// Chapters move along with what was cut before them; those inside the cut go.
function chapterList({ chapters = [] }, info, { from, to }) {
  const place = (time) => (time <= from ? time : Math.max(from, time - (to - from)));
  const lines = [';FFMETADATA1'];
  for (const chapter of chapters) {
    const [start, end] = [chapter.start_time, chapter.end_time].map((t) => place(Number(t) - info.startTime));
    if (end - start < 0.5) continue;
    lines.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${Math.round(start * 1000)}`, `END=${Math.round(end * 1000)}`);
    const title = chapter.tags?.title;
    if (title) lines.push(`title=${title.replace(/[=;#\\\n]/g, '\\$&')}`);
  }
  return `${lines.join('\n')}\n`;
}

// How a cover picture goes back in differs: MKV has it as an attachment, MP4 as a track of one frame.
function addCovers(covers, format, streams, attachments) {
  if (format === 'matroska') {
    return covers.flatMap(({ file, name, type }, i) => ['-attach', file,
      `-metadata:s:t:${attachments + i}`, `mimetype=${type}`, `-metadata:s:t:${attachments + i}`, `filename=${name}`]);
  }
  const videos = streams.filter((s) => s.codec_type === 'video').length;
  return covers.flatMap((_, i) => ['-map', `${3 + i}:0`, `-disposition:v:${videos + i}`, 'attached_pic']);
}

// Nothing is replaced before the new file has proved to be complete.
async function check(file, streams, expected) {
  const made = await describe(file);
  // Sorted: in MPG files the order is only that of the first packets
  const list = (all) => all.map((s) => `${s.codec_type} ${s.codec_name}`).sort().join(', ');
  const kept = made.streams.filter((s) => ['video', 'audio', 'subtitle'].includes(s.codec_type) && !isCover(s));
  if (list(kept) !== list(streams)) throw new Error(`Tracks got lost while trimming: ${list(streams)} became ${list(kept)}`);
  const starts = kept.filter((s) => s.codec_type !== 'subtitle').map((s) => Number(s.start_time) || 0);
  if (Math.max(...starts) - Math.min(...starts, Number(made.format.start_time) || 0) > 2) {
    throw new Error(`The tracks of the trimmed video start at different times: ${starts.join(', ')}`);
  }
  const duration = Number(made.format.duration);
  if (!(Math.abs(duration - expected) <= Math.max(3, expected * 0.01))) {
    throw new Error(`The trimmed video is ${duration} seconds long instead of ${expected}`);
  }
}
