// Loads thumbnails in the background: on-screen ones first, then the rest.
// Only a couple of requests run at once, so playing a video never has to wait.
let limit = 2;
let running = 0;
let abort = new AbortController();
const pending = new Map(); // element -> { url, done, damaged }
const visible = new Set();
const blobs = [];

const observer = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting) visible.add(target);
    else visible.delete(target);
  }
  pump();
}, { rootMargin: '200px' });

export function add(element, url, done, damaged) {
  pending.set(element, { url, done, damaged });
  observer.observe(element);
}

export function remove(element) {
  pending.delete(element);
  visible.delete(element);
  observer.unobserve(element);
}

export function clear() {
  abort.abort();
  abort = new AbortController();
  observer.disconnect();
  pending.clear();
  visible.clear();
  blobs.splice(0).forEach((url) => URL.revokeObjectURL(url));
}

export function setLimit(value) {
  limit = value;
  pump();
}

export const start = () => pump();

function pickNext() {
  let onScreen;
  for (const element of visible) {
    // `visible` is in arrival order; prefer whatever comes first on the page
    if (pending.has(element) && (!onScreen
      || element.compareDocumentPosition(onScreen) & Node.DOCUMENT_POSITION_FOLLOWING)) onScreen = element;
  }
  return onScreen ?? pending.keys().next().value;
}

function pump() {
  while (running < limit && pending.size) {
    const element = pickNext();
    const job = pending.get(element);
    pending.delete(element);
    observer.unobserve(element);
    visible.delete(element);
    running++;
    load(job, abort.signal).finally(() => { running--; pump(); });
  }
}

async function load({ url, done, damaged }, signal) {
  try {
    const res = await fetch(url, { signal });
    if (res.status === 422 && !signal.aborted) damaged();
    if (!res.ok) return;
    const blob = await res.blob();
    if (signal.aborted) return;
    const src = URL.createObjectURL(blob);
    blobs.push(src);
    done(src, Number(res.headers.get('X-Duration')));
  } catch { /* left the folder, or the server is unreachable: keep the placeholder */ }
}
