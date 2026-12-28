// Optional password. Without one, every request is let through.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './library.js';

const COOKIE = 'vidplayer_session';
// Counted for everyone together: behind Docker, all visitors can appear to have the same address.
const MAX_WRONG = 3;
const LOCK_MS = 10 * 60_000;

const digest = (text) => createHash('sha256').update(text).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

export function createAuth(password) {
  // New on every start, so a restart (needed to change the password) signs everyone out
  const token = randomBytes(32).toString('hex');
  let wrong = 0;
  let lastWrong = 0;

  function refuseWhileLocked() {
    const left = lastWrong + LOCK_MS - Date.now();
    if (left <= 0) wrong = 0;
    if (wrong < MAX_WRONG) return;
    const minutes = Math.ceil(left / 60_000);
    throw new HttpError(429, `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}`);
  }

  function allowed(req) {
    if (!password) return true;
    return (req.headers.cookie || '').split(';').some((pair) => {
      const [name, value = ''] = pair.trim().split('=');
      return name === COOKIE && same(value, token);
    });
  }

  // Returns the cookie that lets this browser in until it is closed.
  async function login(req) {
    const given = await readBody(req);
    refuseWhileLocked(); // even the right password has to wait
    if (password && !same(given, password)) {
      wrong++;
      lastWrong = Date.now();
      refuseWhileLocked();
      throw new HttpError(401, 'Wrong password');
    }
    wrong = 0;
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`;
  }

  return { allowed, login };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new HttpError(413, 'Password too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
