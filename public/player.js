import { formatTime, displayName } from './app.js';

const root = document.getElementById('player');
const $ = (selector) => root.querySelector(selector);
const video = $('video');
const seekBar = $('.seek');
const volumeBar = $('.volume');
const timeLabel = $('.time');
const markLine = $('.mark');
const editRow = $('.edit');
const message = $('.message');

let queue = [];
let index = 0;
let playingAll = false;
let onClose = () => {};
let ask = {}; // opens the dialogs for moving and deleting
let onTrimmed = () => {};
let current = null; // { item, mode, id, offset, duration, reached }
let loadId = 0; // goes up with every load, so late answers can be ignored
let target = null; // position being loaded or sought, shown until the picture catches up
let dragging = false;
let hls = null;
let lastRecovery = 0;
let seekTimer;
let skipTimer;
let idleTimer;
let marked = null; // start of the part to cut, in seconds
let trimming = null; // the video being trimmed; goes on when the player is closed

const caps = detectCaps();

function detectCaps() {
  const can = (type) => (window.MediaSource?.isTypeSupported(type) ?? false) || video.canPlayType(type) === 'probably';
  return [
    ['hevc', 'video/mp4; codecs="hvc1.2.4.L120.B0"'],
    ['av1', 'video/mp4; codecs="av01.0.08M.08"'],
    ['webm', 'video/webm; codecs="vp9, opus"'],
  ].filter(([, type]) => can(type)).map(([name]) => name).join(',');
}

export const isOpen = () => !root.hidden;

export function open(items, at, { all, closed, askMove, askDelete, trimmed }) {
  queue = items;
  playingAll = all;
  onClose = closed;
  ask = { move: askMove, delete: askDelete };
  onTrimmed = trimmed;
  root.classList.toggle('can-change', Boolean(askMove));
  root.hidden = false;
  root.classList.toggle('queue', all);
  document.body.classList.add('playing');
  document.getElementById('library').inert = true;
  // Loading inside the tap lets iOS start playback later, once the server has answered.
  video.load();
  playItem(at);
}

export function close() {
  if (!isOpen()) return;
  clearTimeout(skipTimer);
  unload();
  current = null;
  mark(null);
  showEdit(false);
  if (document.fullscreenElement) document.exitFullscreen();
  root.hidden = true;
  document.body.classList.remove('playing');
  document.getElementById('library').inert = false;
  onClose();
}

// The video was deleted: go on with the next one, or close when there is none.
export function removed(item) {
  const at = queue.indexOf(item);
  if (!isOpen() || at < 0) return;
  queue = queue.filter((other) => other !== item);
  if (at === index) {
    playItem(at);
    return;
  }
  if (at < index) index--;
  renderPlace();
}

// The video is in another folder now, and item.path says where. A conversion keeps the file open and
// goes on; a file that is sent as it is has to be asked for again at its new place.
export function moved(item) {
  if (!isOpen() || current?.item !== item) return;
  const loading = !current.mode;
  if (loading || (current.mode === 'direct' && video.getAttribute('src'))) {
    load(position(), { paused: video.paused && target === null });
  }
}

function renderPlace() {
  $('.title').textContent = (playingAll ? `${index + 1} of ${queue.length}: ` : '') + displayName(queue[index].name);
  $('[data-do=previous]').disabled = index === 0;
  $('[data-do=next]').disabled = index === queue.length - 1;
}

function playItem(at, step = 1) {
  clearTimeout(skipTimer);
  while (queue[at]?.damaged) at += step;
  if (at < 0) return;
  if (at >= queue.length) {
    stop();
    return;
  }
  index = at;
  lastRecovery = 0;
  const item = queue[index];
  current = { item, duration: 0 };
  mark(null);
  if (!trimming) sayEdit('');
  renderPlace();
  load(0);
}

function unload() {
  loadId++;
  clearTimeout(seekTimer);
  hls?.destroy();
  hls = null;
  if (current?.id) {
    navigator.sendBeacon(`/api/stop?id=${current.id}`);
    current.id = null;
  }
  video.removeAttribute('src');
  video.load();
}

async function load(at, { transcode = current.transcode, paused = false } = {}) {
  const { item } = current;
  unload();
  const id = loadId;
  target = at;
  current = { item, duration: current.duration, transcode };
  say('Loading');
  render();

  const query = new URLSearchParams({ path: item.path, at, caps });
  if (transcode) query.set('force', 'transcode');
  let info;
  try {
    const res = await fetch(`/api/play?${query}`, { method: 'POST' });
    if (res.status === 401) location.reload(); // the server restarted: ask for the password again
    info = await res.json();
    if (!res.ok) throw new Error(info.error);
  } catch (err) {
    if (id === loadId) fail(err instanceof TypeError ? 'The server cannot be reached' : err.message);
    return;
  }
  if (id !== loadId) {
    if (info.id) navigator.sendBeacon(`/api/stop?id=${info.id}`);
    return;
  }

  Object.assign(current, { offset: 0, reached: 0 }, info);
  if (info.mode === 'direct') {
    video.src = `/api/file?path=${encodeURIComponent(item.path)}`;
    if (at > 0) video.currentTime = at;
  } else {
    const url = `/api/hls/${info.id}/index.m3u8`;
    if (window.Hls?.isSupported()) {
      hls = new Hls({ startPosition: info.startAt, backBufferLength: 90, maxBufferLength: 30, maxMaxBufferLength: 60 });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) recover(data.type === Hls.ErrorTypes.MEDIA_ERROR);
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      video.src = url;
      // Safari may round the start to a whole segment; put it exactly where asked
      video.addEventListener('loadedmetadata', () => {
        if (id === loadId) video.currentTime = info.startAt;
      }, { once: true });
    }
  }
  if (paused) say('');
  else play();
}

// hls.js waits a whole segment length between playlist checks. When the video is
// converted only just in time, ask sooner instead of letting the picture stall.
setInterval(() => {
  const details = hls?.latestLevelDetails;
  if (!details?.live || video.paused) return;
  const { buffered } = video;
  const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
  if (details.edge - end < 0.5 && end - video.currentTime < 5) hls.startLoad(video.currentTime);
}, 1000);

// One retry from the same spot; a file the browser rejects is converted instead.
function recover(browserRejected) {
  if (!current) return;
  if (Date.now() - lastRecovery < 10_000 || (browserRejected && current.transcode)) {
    fail('This video could not be played');
    return;
  }
  lastRecovery = Date.now();
  load(position(), { transcode: current.transcode || browserRejected, paused: video.paused && target === null });
}

function fail(text) {
  unload();
  target = null;
  const more = playingAll && index < queue.length - 1;
  say(more ? `${text}. Playing the next one.` : `${text}.`);
  if (more) skipTimer = setTimeout(() => playItem(index + 1), 3000);
  render();
}

function play() {
  video.play().catch((err) => {
    // The browser wants a tap first: leave it paused with the play button ready.
    if (err.name === 'NotAllowedError') say('Press play to start');
  });
}

function toggle() {
  if (!video.currentSrc && !hls) return;
  if (video.ended) seek(0);
  if (video.paused) play();
  else video.pause();
}

function position() {
  return target ?? (current?.offset || 0) + video.currentTime;
}

function seek(to) {
  if (!current?.mode || !current.duration) return;
  const at = Math.max(0, Math.min(to, current.duration - 0.25));
  target = at;
  render();
  clearTimeout(seekTimer);
  if (current.mode === 'direct') {
    video.currentTime = at;
    return;
  }
  const local = at - current.offset;
  const { seekable } = video;
  const end = seekable.length ? seekable.end(seekable.length - 1) : 0;
  // The server keeps a window of converted video around the playhead.
  if (local >= 0 && local < end - 0.5 && local > current.reached - 90) {
    video.currentTime = local;
    return;
  }
  // Outside it, convert from the new spot; wait briefly in case more presses follow.
  say('Loading');
  const { paused, ended } = video;
  seekTimer = setTimeout(() => load(at, { paused: paused && !ended }), 300);
}

const jump = (seconds) => seek(position() + seconds);

function stop() {
  // Going back in history closes the player, so the phone's back gesture and Stop match.
  if (history.state?.player) history.back();
  else close();
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
  else video.webkitEnterFullscreen?.(); // iPhone
}

function say(text) {
  message.textContent = text;
}

function setIcon(action, icon, label) {
  const button = $(`[data-do=${action}]`);
  button.querySelector('use').setAttribute('href', `#i-${icon}`);
  button.setAttribute('aria-label', label);
}

function render() {
  if (!current) return;
  const { duration } = current;
  const now = Math.min(position(), duration || Infinity);
  if (!dragging) {
    seekBar.max = duration;
    seekBar.value = now;
  }
  const shown = dragging ? Number(seekBar.value) : now;
  seekBar.style.setProperty('--fill', `${duration ? (shown / duration) * 100 : 0}%`);
  seekBar.setAttribute('aria-valuetext', formatTime(shown));
  if (marked !== null && duration) markLine.style.setProperty('--at', marked / duration);
  timeLabel.textContent = `${formatTime(shown)} / ${formatTime(duration)}`;
}

// Trimming. Every cut is made at the position shown in the time label, as soon as the key is pressed.
const canTrim = () => root.classList.contains('can-change');

function showEdit(show) {
  editRow.hidden = !show;
  $('[data-do=edit]').setAttribute('aria-expanded', show);
  if (!show) mark(null);
  if (!trimming) sayEdit('');
}

function sayEdit(text) {
  editRow.querySelector('[role=status]').textContent = text;
}

function mark(at) {
  marked = at;
  markLine.hidden = at === null;
  render();
}

function markIn() {
  if (trimming || !current?.mode) return;
  mark(position());
  sayEdit(`Start marked at ${formatTime(marked)}. Go to a later point and press O.`);
}

function cutMarked() {
  if (trimming || !current?.mode) return;
  if (marked === null) sayEdit('Mark the start first, with I.');
  else if (position() <= marked) sayEdit(`Go to a point after ${formatTime(marked)} first.`);
  else trim({ from: marked, to: position() });
}

// Cuts out everything between `from` and `to`; one left out means the start or the end of the video.
async function trim({ from, to }) {
  if (trimming || !current?.mode || !current.duration) return;
  const { item, duration } = current;
  const busy = (on) => {
    trimming = on ? item : null;
    for (const button of editRow.querySelectorAll('button')) button.disabled = on;
  };
  busy(true);
  mark(null);
  sayEdit('Trimming');
  const query = new URLSearchParams({ path: item.path, duration });
  if (from !== undefined) query.set('from', from);
  if (to !== undefined) query.set('to', to);
  let result;
  let problem;
  try {
    const { id } = await request(`/api/trim?${query}`, 'PUT');
    let lost = 0;
    while (!result && !problem) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const job = await request(`/api/trim?id=${id}`);
        lost = 0;
        if (!job.finished) sayEdit(`Trimming ${Math.round(job.progress * 100)}%`);
        ({ result, error: problem } = job);
      } catch (err) {
        // The server keeps trimming when the connection drops for a moment
        if (!(err instanceof TypeError) || ++lost > 20) throw err;
      }
    }
  } catch (err) {
    problem = err instanceof TypeError ? 'The server cannot be reached' : err.message;
  }
  busy(false);
  if (problem) {
    sayEdit(`${problem}.`);
    return;
  }
  Object.assign(item, { size: result.size, mtime: result.mtime });
  onTrimmed(item);
  const removed = formatTime(Math.round(result.to - result.from));
  sayEdit(`Cut ${removed}${current && current.item !== item ? ` from ${displayName(item.name)}` : ''}.`);
  if (!isOpen() || current?.item !== item) return;

  // Go on with the same scene, or with the nearest one that is left
  const at = position();
  const paused = video.paused && target === null && !video.ended;
  current.duration = result.duration;
  if (to === undefined) {
    if (at >= result.from) load(Math.max(0, result.duration - 5), { paused: true }); // shows the new ending
    else load(at, { paused });
  } else if (at >= result.to) load(at - (result.to - result.from), { paused });
  else load(Math.min(at, result.from), { paused });
}

async function request(url, method = 'GET') {
  const res = await fetch(url, { method });
  if (res.status === 401) location.reload(); // the server restarted: ask for the password again
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

function renderVolume() {
  const level = video.muted ? 0 : video.volume;
  volumeBar.value = level;
  volumeBar.style.setProperty('--fill', `${level * 100}%`);
  if (level === 0) setIcon('mute', 'muted', 'Unmute');
  else setIcon('mute', 'sound', 'Mute');
}

function setVolume(level) {
  video.volume = Math.max(0, Math.min(1, level));
  video.muted = false;
  localStorage.setItem('volume', video.volume);
}

const actions = {
  stop,
  toggle,
  previous: () => playItem(index - 1, -1),
  next: () => playItem(index + 1),
  back60: () => jump(-60),
  back15: () => jump(-15),
  back5: () => jump(-5),
  forward5: () => jump(5),
  forward15: () => jump(15),
  forward60: () => jump(60),
  mute: () => {
    if (!video.muted && video.volume === 0) setVolume(0.5);
    else video.muted = !video.muted;
  },
  fullscreen: toggleFullscreen,
  edit: () => showEdit(editRow.hidden),
  cutBefore: () => trim({ to: position() }),
  cutAfter: () => trim({ from: position() }),
  markIn,
  cutMarked,
  move: () => ask.move(current.item),
  delete: () => ask.delete(current.item),
};

root.addEventListener('click', (e) => {
  const button = e.target.closest('[data-do]');
  if (!button) return;
  if (e.detail > 0) button.blur(); // mouse or touch: keep Space free for play and pause
  actions[button.dataset.do]();
});
video.addEventListener('click', toggle);
video.addEventListener('dblclick', toggleFullscreen);

document.addEventListener('keydown', (e) => {
  if (!isOpen() || e.ctrlKey || document.querySelector('dialog[open]')) return;
  let action;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const way = e.key === 'ArrowLeft' ? 'back' : 'forward';
    if (e.shiftKey) {
      if (e.metaKey || e.altKey) return;
      const skip = way === 'back' ? 'previous' : 'next';
      // Same limits as the buttons: only in Play all, and not past either end
      if (playingAll && !e.repeat && !$(`[data-do=${skip}]`).disabled) action = skip;
    } else if (e.metaKey && !e.altKey) action = `${way}60`;
    else if (e.altKey && !e.metaKey) action = `${way}15`;
    else if (!e.metaKey && !e.altKey) action = `${way}5`;
  } else if (!e.shiftKey && !e.metaKey && !e.altKey && !e.repeat) {
    // A button reached with Tab keeps its own Space behaviour
    if (e.key === ' ' && !e.target.matches('button:focus-visible')) action = 'toggle';
    else if (e.key === 'Escape' && !document.fullscreenElement) action = 'stop';
    else if (e.code === 'KeyF') action = 'fullscreen';
    else if (e.code === 'KeyM') action = 'mute';
    else if (e.code === 'KeyE' && canTrim()) action = 'edit';
    else if (!editRow.hidden) {
      action = { BracketLeft: 'cutBefore', BracketRight: 'cutAfter', KeyI: 'markIn', KeyO: 'cutMarked' }[e.code];
    }
  }
  if (!action) return;
  e.preventDefault(); // Command + arrow would otherwise leave the page
  actions[action]();
});

seekBar.addEventListener('input', () => { dragging = true; render(); });
seekBar.addEventListener('change', () => { dragging = false; seek(Number(seekBar.value)); });
volumeBar.addEventListener('input', () => setVolume(Number(volumeBar.value)));

video.addEventListener('timeupdate', () => {
  if (current && !video.seeking) current.reached = Math.max(current.reached || 0, video.currentTime);
  render();
});
video.addEventListener('playing', () => { target = null; say(''); render(); });
video.addEventListener('seeked', () => { target = null; render(); });
video.addEventListener('waiting', () => { if (current?.mode) say('Loading'); });
video.addEventListener('canplay', () => { if (message.textContent === 'Loading') say(''); });
video.addEventListener('play', () => setIcon('toggle', 'pause', 'Pause'));
video.addEventListener('pause', () => setIcon('toggle', 'play', 'Play'));
video.addEventListener('emptied', () => setIcon('toggle', 'play', 'Play'));
video.addEventListener('volumechange', renderVolume);
video.addEventListener('ended', () => { if (playingAll) playItem(index + 1); });
video.addEventListener('error', () => {
  if (!current?.mode || !video.getAttribute('src') || hls) return; // hls.js reports its own errors
  recover(video.error?.code !== MediaError.MEDIA_ERR_NETWORK);
});

root.addEventListener('pointermove', wake);
root.addEventListener('pointerdown', wake);
document.addEventListener('keydown', wake);
function wake() {
  root.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!video.paused && editRow.hidden) root.classList.add('idle'); }, 3000);
}

window.addEventListener('pagehide', () => {
  if (current?.id) navigator.sendBeacon(`/api/stop?id=${current.id}`);
});

// iPhone and iPad only allow the hardware buttons to change volume, so hide the bar there.
const saved = parseFloat(localStorage.getItem('volume') ?? '1');
video.volume = 0.5;
setTimeout(() => {
  root.classList.toggle('fixed-volume', video.volume !== 0.5);
  video.volume = saved >= 0 && saved <= 1 ? saved : 1;
  renderVolume();
}, 50);
