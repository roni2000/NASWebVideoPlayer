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

// Deleted videos are moved here, in the video home. Synology's own recycle bin has the same name,
// so in the top folder of a share the two are one. Listings skip it, like every name with a #.
const RECYCLE = '#recycle';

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

  // Every folder in the home, as relative paths. Linked folders are left out: a link that may be
  // used points to a folder that is already in here.
  async function folders() {
    const found = [];
    async function walk(relative) {
      const entries = await fs.readdir(path.join(realHome, relative), { withFileTypes: true }).catch(() => []);
      await Promise.all(entries.filter((e) => e.isDirectory() && !isHidden(e.name)).map((e) => {
        const inside = relative ? `${relative}/${e.name}` : e.name;
        found.push(inside);
        return walk(inside);
      }));
    }
    await resolve(''); // sets realHome
    await walk('');
    return found;
  }

  // Changes run one at a time, so none can take a name another has just found to be free.
  let last = Promise.resolve();
  function inTurn(change) {
    const result = last.then(change);
    last = result.catch(() => {});
    return result;
  }

  // The real folder a video is shown in, and its name there. Only the folder is resolved: for a
  // symlink, changes are made to the link and the file it points to stays.
  async function locate(relative) {
    await video(relative); // only videos, and only inside the home
    const segments = relative.split('/').filter(Boolean);
    const name = segments.pop();
    return { parent: await resolve(segments.join('/')), name };
  }

  // Move a video to the recycle folder, keeping its subfolder. Nothing is ever erased.
  const remove = (relative) => inTurn(async () => {
    const { parent, name } = await locate(relative);
    try {
      await recycle(parent, name);
    } catch (err) {
      throw toChangeError(err, 'delete');
    }
  });

  // Returns where the file went.
  async function recycle(parent, name) {
    const target = await freeName(await recycleFolder(path.relative(realHome, parent)), name);
    await fs.rename(path.join(parent, name), target);
    return target;
  }

  // Move a video to another folder. When that has a file with the same name, nothing happens and
  // the file is returned, unless `overwrite` is set: then it goes to the recycle folder first.
  const move = (relative, folder, overwrite) => inTurn(async () => {
    const { parent, name } = await locate(relative);
    const from = path.join(parent, name);
    const dir = await resolve(folder).catch((err) => {
      throw err.status === 404 ? new HttpError(404, 'The chosen folder no longer exists') : err;
    });
    if (dir === parent) throw new HttpError(400, 'This video is already in that folder');
    const to = path.join(dir, name);
    try {
      if (!(await fs.stat(dir)).isDirectory()) throw new HttpError(400, 'The chosen place is not a folder');
      // A link often holds a path relative to its own folder, which moving would break
      if ((await fs.lstat(from)).isSymbolicLink()) {
        throw new HttpError(400, 'This video is a link to another file, so it cannot be moved');
      }
      const existing = await fs.lstat(to).catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (existing?.isDirectory()) throw new HttpError(400, 'That folder has a folder with this name');
      if (existing && !overwrite) return { size: existing.size, mtime: Math.round(existing.mtimeMs) };

      const recycled = existing && await recycle(dir, name);
      try {
        await fs.rename(from, to);
      } catch (err) {
        if (recycled) await fs.rename(recycled, to); // put it back
        throw err;
      }
      return null;
    } catch (err) {
      throw toChangeError(err, 'move');
    }
  });

  // A video whose file may be replaced. Not for links: the file they point to is somewhere else.
  async function editable(relative) {
    const { parent, name } = await locate(relative);
    const found = await video(relative);
    if (found.file !== path.join(parent, name)) {
      throw new HttpError(400, 'This video is a link to another file, so it cannot be trimmed');
    }
    return found;
  }

  // Put the trimmed file `temp` in the place of a video. The old one goes to the recycle folder if
  // `keep` is set. `key` tells whether the video is still the one that was trimmed.
  const replace = (relative, key, temp, keep) => inTurn(async () => {
    const now = await editable(relative).catch(() => null);
    if (now?.key !== key) {
      throw new HttpError(409, 'The video was moved, deleted or changed while it was being trimmed, so it was not trimmed');
    }
    try {
      const recycled = keep && await recycle(path.dirname(now.file), path.basename(now.file));
      try {
        await fs.rename(temp, now.file);
      } catch (err) {
        if (recycled) await fs.rename(recycled, now.file); // put it back
        throw err;
      }
    } catch (err) {
      throw toChangeError(err, 'trim');
    }
  });

  // Make the matching folder in the recycle folder, one level at a time so that each new one
  // gets the owner of the original. Otherwise a container running as root would leave folders
  // the NAS user cannot empty.
  async function recycleFolder(inside) {
    let from = realHome;
    let to = path.join(realHome, RECYCLE);
    for (const segment of ['', ...inside.split('/').filter(Boolean)]) {
      from = path.join(from, segment);
      to = path.join(to, segment);
      try {
        await fs.mkdir(to);
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
      const { uid, gid } = await fs.stat(from);
      await fs.chown(to, uid, gid).catch(() => {}); // only root may do this
    }
    return to;
  }

  return { list, folders, video, remove, move, editable, replace, changeError: toChangeError };
}

// Renaming replaces an existing file, so an earlier deleted video with this name needs another one.
async function freeName(dir, name) {
  const { name: stem, ext } = path.parse(name);
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await fs.lstat(file);
    } catch (err) {
      if (err.code === 'ENOENT') return file;
      throw err;
    }
  }
}

function toChangeError(err, action) {
  if (err.code === 'EROFS') return new HttpError(403, 'The video folder is mounted read-only');
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return new HttpError(403, `The app has no permission to ${action} this video`);
  }
  if (err.code === 'EXDEV') {
    return new HttpError(409, `Videos cannot go from one shared folder to another. The app did not ${action} this one`);
  }
  return toHttpError(err);
}

function toHttpError(err) {
  if (err instanceof HttpError) return err;
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return new HttpError(403, 'The app has no permission to read this folder');
  }
  if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP'].includes(err.code)) return new HttpError(404, 'Not found');
  return err;
}
