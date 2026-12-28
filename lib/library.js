// Safe access to the video home directory: path checks and folder listing.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const VIDEO_EXT = new Set([
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.wmv', '.flv', '.mpg', '.mpeg',
  '.ts', '.m2ts', '.mts', '.3gp', '.ogv', '.vob', '.divx', '.asf',
]);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isHidden = (name) => name.startsWith('.') || name.startsWith('@') || name.startsWith('#');

export function createLibrary(home) {
  let realHome;

  // Turn a client-supplied relative path into a real one, refusing anything
  // (including symlinks) that leads outside the video home.
  async function resolve(relative) {
    if (relative.includes('\0')) throw new HttpError(400, 'Bad path');
    const segments = relative.split('/').filter(Boolean);
    if (segments.some((s) => s === '..' || isHidden(s))) throw new HttpError(404, 'Not found');
    try {
      realHome ??= await fs.realpath(home);
      const real = await fs.realpath(path.join(realHome, ...segments));
      const inside = path.relative(realHome, real);
      if (inside === '..' || inside.startsWith('../') || path.isAbsolute(inside)) {
        throw new HttpError(404, 'Not found');
      }
      return real;
    } catch (err) {
      throw toHttpError(err);
    }
  }

  async function list(relative) {
    const dir = await resolve(relative);
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      throw toHttpError(err);
    }

    const base = relative.split('/').filter(Boolean).join('/');
    const folders = [];
    const videos = [];
    const queue = entries.filter((e) => !isHidden(e.name));

    // Big folders: stat in parallel, but not thousands at a time.
    await Promise.all(Array.from({ length: 32 }, async () => {
      for (let entry; (entry = queue.pop());) {
        const itemPath = base ? `${base}/${entry.name}` : entry.name;
        const looksLikeVideo = VIDEO_EXT.has(path.extname(entry.name).toLowerCase());
        if (entry.isDirectory()) {
          folders.push({ name: entry.name, path: itemPath });
        } else if (looksLikeVideo || entry.isSymbolicLink()) {
          try {
            const stat = await fs.stat(await resolve(itemPath));
            if (stat.isDirectory()) folders.push({ name: entry.name, path: itemPath });
            else if (looksLikeVideo && stat.isFile()) {
              videos.push({
                name: entry.name, path: itemPath, size: stat.size, mtime: Math.round(stat.mtimeMs),
              });
            }
          } catch { /* unreadable, or removed while listing */ }
        }
      }
    }));
    return { path: base, folders, videos };
  }

  // A video file plus a key that changes whenever the file does.
  async function video(relative) {
    if (!VIDEO_EXT.has(path.extname(relative).toLowerCase())) throw new HttpError(404, 'Not a video');
    const file = await resolve(relative);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new HttpError(404, 'Not a video');
    const key = createHash('sha1').update(`${file}\0${stat.size}\0${stat.mtimeMs}`).digest('hex');
    return { file, stat, key };
  }

  return { list, video };
}

function toHttpError(err) {
  if (err instanceof HttpError) return err;
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return new HttpError(403, 'The app has no permission to read this folder');
  }
  if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP'].includes(err.code)) return new HttpError(404, 'Not found');
  return err;
}
