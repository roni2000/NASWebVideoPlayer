// ffprobe / ffmpeg helpers: file info, playback decision, thumbnails.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export function run(command, args, { timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited with ${code}: ${stderr.trim()}`));
    });
  });
}

const infoCache = new Map();

export function probe({ file, key }) {
  if (!infoCache.has(key)) {
    if (infoCache.size > 5000) infoCache.clear();
    const job = readInfo(file);
    job.catch(() => infoCache.delete(key));
    infoCache.set(key, job);
  }
  return infoCache.get(key);
}

// Marks errors that mean the file itself is bad, unlike a timeout or a missing permission.
const damaged = (err) => Object.assign(err, { damaged: true });

async function readInfo(file) {
  const data = JSON.parse(await run('ffprobe', [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', `file:${file}`,
  ]).catch((err) => {
    throw err.message.includes('Invalid data found') ? damaged(err) : err;
  }));
  const video = data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = data.streams.find((s) => s.codec_type === 'audio');
  if (!video) throw damaged(new Error('No video stream'));
  return {
    duration: Number(data.format.duration) || Number(video.duration) || 0,
    startTime: Number(data.format.start_time) || 0,
    container: data.format.format_name,
    video: {
      index: video.index,
      codec: video.codec_name,
      tag: video.codec_tag_string,
      pixFmt: video.pix_fmt || '',
      interlaced: !['progressive', 'unknown', undefined].includes(video.field_order),
    },
    audio: audio && { index: audio.index, codec: audio.codec_name },
  };
}

// How can this browser play this file?
//   direct:    send the file as it is
//   remux:     keep the picture untouched, repackage as HLS (very cheap)
//   transcode: convert the picture to H.264 (heavy on the CPU)
// `caps` holds the optional formats the browser says it can decode.
export function playbackMode(info, caps, ext) {
  const { video, audio } = info;
  const eightBit = ['yuv420p', 'yuvj420p'].includes(video.pixFmt);
  const h264 = video.codec === 'h264' && eightBit;
  const hevc = video.codec === 'hevc' && caps.has('hevc') && video.pixFmt.startsWith('yuv420p');

  if (['.mp4', '.m4v', '.mov'].includes(ext) && info.container.includes('mp4')) {
    const audioOk = !audio || ['aac', 'mp3'].includes(audio.codec);
    const videoOk = h264 || (hevc && video.tag === 'hvc1') || (video.codec === 'av1' && caps.has('av1'));
    if (audioOk && videoOk) return 'direct';
  }
  if (ext === '.webm') {
    const audioOk = !audio || ['opus', 'vorbis'].includes(audio.codec);
    const videoOk = (['vp8', 'vp9'].includes(video.codec) && caps.has('webm'))
      || (video.codec === 'av1' && caps.has('webm') && caps.has('av1'));
    if (audioOk && videoOk) return 'direct';
  }
  if ((h264 && !video.interlaced) || hevc) return 'remux';
  return 'transcode';
}

export function createThumbnailer({ cacheDir, concurrency }) {
  const dir = path.join(cacheDir, 'thumbs');
  const jobs = new Map(); // key -> promise, so one file is never processed twice at once
  const failed = new Map(); // key -> error
  const waiting = [];
  let active = 0;

  async function slot(fn) {
    if (active >= concurrency) await new Promise((go) => waiting.push(go));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next(); // hand the slot over
      else active--;
    }
  }

  async function grab(video, out, at) {
    // nice: playback always gets the CPU before thumbnails do
    await run('nice', ['-n', '19', 'ffmpeg', '-v', 'error', '-nostdin', '-y', '-threads', '1',
      '-ss', String(at), '-i', `file:${video.file}`, '-map', '0:V:0', '-frames:v', '1', '-an', '-sn',
      '-vf', "scale='min(480,iw)':-2", '-q:v', '4', '-f', 'mjpeg', out]);
    return (await fs.stat(out)).size > 0;
  }

  async function generate(video, target) {
    const { duration } = await probe(video);
    const temp = `${target}.${process.pid}.tmp`;
    await fs.mkdir(dir, { recursive: true });
    try {
      // 10% in skips black intros and logos; damaged files may only give up the first frame
      const at = Math.min(duration * 0.1, 300);
      const ok = await grab(video, temp, at).catch(() => false) || await grab(video, temp, 0);
      if (!ok) throw new Error('No picture found');
      await fs.rename(temp, target);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  // Returns the JPEG path. `isWanted` lets a queued job be dropped once nobody is waiting for it.
  return async function thumbnail(video, isWanted) {
    const target = path.join(dir, `${video.key}.jpg`);
    if (await fs.access(target).then(() => true, () => false)) return target;
    if (failed.has(video.key)) throw failed.get(video.key);
    if (!jobs.has(video.key)) {
      const job = slot(async () => {
        if (!isWanted()) return false;
        try {
          await generate(video, target);
          return true;
        } catch (err) {
          failed.set(video.key, err);
          console.warn(`No thumbnail for ${video.file}: ${err.message}`);
          throw err;
        }
      }).finally(() => jobs.delete(video.key));
      jobs.set(video.key, job);
    }
    // A dropped job may have been shared with a newer request: run it again for that one
    if (await jobs.get(video.key)) return target;
    if (isWanted()) return thumbnail(video, isWanted);
    throw new Error('Cancelled');
  };
}
