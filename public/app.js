import * as thumbs from './thumbs.js';
import * as player from './player.js';

const $ = (selector) => document.querySelector(selector);
const crumbs = $('#crumbs');
const folderList = $('#folders');
const videoList = $('#videos');
const notice = $('#notice');
const playAll = $('#play-all');
const deleteDialog = $('#delete-dialog');
const moveDialog = $('#move-dialog');

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

let folder = null; // path being shown
let videos = []; // in the order shown
let cards = new Map(); // video -> <li>
let order = readOrder();
let deleting = null; // the video the delete dialog is about
let moving = null; // { item, to } for the move dialog
let canChange = false; // may videos be deleted and moved?
let folderTree = null; // promise of all folders, kept until the page is reloaded

function readOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem('order'));
    if (['name', 'date', 'random'].includes(saved?.by)) return saved;
  } catch { /* fall through */ }
  return { by: 'name', reverse: false };
}

export function displayName(name) {
  return name.replace(/\.[^.]+$/, '');
}

export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const linkTo = (path) => `#/${path.split('/').map(encodeURIComponent).join('/')}`;

function folderFromUrl() {
  try {
    return location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent).join('/');
  } catch {
    return '';
  }
}

async function showFolder(path) {
  folder = path;
  thumbs.clear();
  deleteDialog.close();
  moveDialog.close();
  videos = [];
  cards = new Map();
  folderList.replaceChildren();
  videoList.replaceChildren();
  playAll.disabled = true;
  notice.textContent = 'Opening folder';
  renderCrumbs(path);
  window.scrollTo(0, 0);

  let data;
  try {
    const res = await fetch(`/api/list?path=${encodeURIComponent(path)}`);
    if (res.status === 401) location.reload(); // the server restarted: ask for the password again
    data = await res.json();
    if (!res.ok) throw new Error(res.status === 404 ? 'This folder no longer exists.' : `${data.error}.`);
  } catch (err) {
    if (folder === path) {
      notice.textContent = err instanceof TypeError ? 'The server cannot be reached. Reload to try again.' : err.message;
    }
    return;
  }
  if (folder !== path) return; // moved on while loading

  data.folders.sort((a, b) => byName(a.name, b.name));
  folderList.append(...data.folders.map((f) => element('li', {},
    element('a', { href: linkTo(f.path), textContent: f.name, dir: 'auto' }))));

  videos = data.videos;
  canChange = data.canChange;
  for (const item of videos) cards.set(item, createCard(item));
  sortVideos();
  renderState();

  // Queue in the order shown, so the background work follows the page too
  for (const item of videos) loadThumb(item);
  thumbs.start();
}

function renderState() {
  playAll.disabled = videos.every((v) => v.damaged);
  notice.textContent = videos.length ? ''
    : folderList.children.length ? 'Pick a folder to see its videos.'
      : 'This folder has no videos. Add some on the NAS, then reload.';
}

function renderCrumbs(path) {
  const parts = path ? path.split('/') : [];
  const links = ['Videos', ...parts].map((name, i, all) => (i === all.length - 1
    ? element('h1', { textContent: name, dir: 'auto' })
    : element('a', { href: linkTo(parts.slice(0, i).join('/')), textContent: name, dir: 'auto' })));
  crumbs.replaceChildren(...links);
  document.title = parts.at(-1) || 'Videos';
}

function createCard(item) {
  const button = element('button', { type: 'button', className: 'open', title: item.name },
    element('span', { className: 'thumb' }, icon('play')),
    element('span', { className: 'name', textContent: displayName(item.name), dir: 'auto' }),
    element('span', { className: 'date', textContent: dateFormat.format(item.mtime) }));
  button.addEventListener('click', () => openPlayer([item], 0, false));
  const card = element('li', {}, button);
  if (canChange) {
    for (const [name, label, ask] of [['move', 'Move', askMove], ['delete', 'Delete', askDelete]]) {
      const action = element('button', { type: 'button', className: `action ${name}`, title: label }, icon(name));
      action.setAttribute('aria-label', `${label} ${displayName(item.name)}`);
      action.addEventListener('click', () => ask(item));
      card.append(action);
    }
  }
  return card;
}

function askDelete(item) {
  deleting = item;
  deleteDialog.querySelector('.file').textContent = item.name;
  deleteDialog.querySelector('[role=alert]').textContent = '';
  deleteDialog.querySelector('.confirm').disabled = false;
  deleteDialog.showModal();
}

// Returns {} when it worked, or else what went wrong.
async function changeVideo(method, params) {
  try {
    const res = await fetch(`/api/video?${new URLSearchParams(params)}`, { method });
    if (res.status === 401) location.reload(); // the server restarted: ask for the password again
    if (res.ok || (method === 'DELETE' && res.status === 404)) return {}; // 404: already removed by someone else
    const { error, existing } = await res.json();
    if (method === 'PATCH' && res.status === 404) folderTree = null; // the folder may be gone: look again next time
    return { problem: `${error}.`, existing };
  } catch {
    return { problem: 'The server cannot be reached.' };
  }
}

async function deleteVideo(item) {
  const confirm = deleteDialog.querySelector('.confirm');
  confirm.disabled = true;
  const { problem } = await changeVideo('DELETE', { path: item.path });
  const neighbour = problem ? null : removeCard(item);
  if (!problem) player.removed(item);
  if (deleting !== item || !deleteDialog.open) return; // closed meanwhile, or open for another video
  confirm.disabled = false;
  if (problem) {
    deleteDialog.querySelector('[role=alert]').textContent = problem;
    return;
  }
  deleteDialog.close();
  neighbour?.querySelector('.delete').focus({ preventScroll: true }); // keep the keyboard position
}

const folderName = (path) => path.split('/').at(-1) || 'Videos';

// Going through all folders can be slow on a NAS, so it is done once. Returns the folders as lists
// of names, every folder followed by its own subfolders.
function loadFolders() {
  folderTree ??= fetchFolders().catch((err) => {
    folderTree = null; // try again next time
    throw err;
  });
  return folderTree;
}

async function fetchFolders() {
  const res = await fetch('/api/folders');
  if (res.status === 401) location.reload(); // the server restarted: ask for the password again
  const data = await res.json();
  if (!res.ok) throw new Error(`${data.error}.`);
  return data.map((path) => path.split('/')).sort((a, b) => {
    const at = a.findIndex((name, i) => name !== b[i]);
    return at < 0 ? -1 : at >= b.length ? 1 : byName(a[at], b[at]) || (a[at] < b[at] ? -1 : 1);
  });
}

async function askMove(item) {
  moving = { item, to: null };
  const mine = moving;
  const list = moveDialog.querySelector('.targets');
  const alert = moveDialog.querySelector('[role=alert]');
  for (const node of moveDialog.querySelectorAll('.file')) node.textContent = item.name;
  alert.textContent = 'Loading folders';
  list.replaceChildren();
  showMoveStep('pick');
  moveDialog.inert = false;
  moveDialog.showModal();

  let tree = null;
  let problem = '';
  try {
    tree = await loadFolders();
  } catch (err) {
    problem = err instanceof TypeError ? 'The server cannot be reached.' : err.message;
  }
  if (moving !== mine || !moveDialog.open) return;
  alert.textContent = problem;
  if (problem) return;

  const here = item.path.split('/').slice(0, -1).join('/');
  list.append(...[[], ...tree].map((parts) => {
    const path = parts.join('/');
    const button = element('button', { type: 'button', title: path || 'Videos', disabled: path === here },
      element('span', { textContent: folderName(path), dir: 'auto' }));
    if (path === here) button.append(element('small', { textContent: 'Current folder' }));
    button.style.setProperty('--depth', Math.min(parts.length, 8));
    button.addEventListener('click', () => {
      moving.to = path;
      finishMove('PATCH', { path: item.path, to: path });
    });
    return element('li', {}, button);
  }));
}

function showMoveStep(step) {
  for (const part of moveDialog.querySelectorAll('[data-step]')) part.hidden = part.dataset.step !== step;
}

// Moves the video or, when the user chose so for a name that is taken, deletes it.
async function finishMove(method, params) {
  const mine = moving;
  const alert = moveDialog.querySelector('[role=alert]');
  alert.textContent = '';
  moveDialog.inert = true; // one press only
  const { problem, existing } = await changeVideo(method, params);
  const neighbour = problem ? null : removeCard(mine.item);
  if (!problem && method === 'DELETE') player.removed(mine.item);
  else if (!problem) {
    // The player may still be showing it, and needs to know where it is now
    mine.item.path = mine.to ? `${mine.to}/${mine.item.name}` : mine.item.name;
    player.moved(mine.item);
    if (mine.to === folder) showFolder(folder); // moved back while playing
  }
  if (moving !== mine || !moveDialog.open) return;
  moveDialog.inert = false;
  if (existing) {
    const describe = ({ size, mtime }) => `${formatSize(size)}, ${dateFormat.format(mtime)}`;
    moveDialog.querySelector('.target').textContent = folderName(mine.to);
    moveDialog.querySelector('.this-one').textContent = describe(mine.item);
    moveDialog.querySelector('.other-one').textContent = describe(existing);
    showMoveStep('taken');
    moveDialog.querySelector('[data-step=taken] .cancel').focus();
  } else if (problem) {
    alert.textContent = problem;
  } else {
    moveDialog.close();
    neighbour?.querySelector('.move').focus({ preventScroll: true });
  }
}

function formatSize(bytes) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  const step = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
  return `${(bytes / 1024 ** step).toLocaleString(undefined, { maximumFractionDigits: step > 2 ? 2 : 0 })} ${units[step]}`;
}

// Returns the card next to it, if any.
function removeCard({ path }) {
  const item = videos.find((v) => v.path === path);
  if (!item) return null; // moved on to another folder
  const card = cards.get(item);
  const neighbour = card.nextElementSibling || card.previousElementSibling;
  thumbs.remove(card);
  card.remove();
  cards.delete(item);
  videos = videos.filter((v) => v !== item);
  renderState();
  return neighbour;
}

for (const dialog of [deleteDialog, moveDialog]) {
  for (const button of dialog.querySelectorAll('.cancel')) button.addEventListener('click', () => dialog.close());
}
deleteDialog.querySelector('.confirm').addEventListener('click', () => deleteVideo(deleting));
moveDialog.querySelector('.delete-this').addEventListener('click', () => finishMove('DELETE', { path: moving.item.path }));
moveDialog.querySelector('.overwrite').addEventListener('click', () => {
  finishMove('PATCH', { path: moving.item.path, to: moving.to, overwrite: true });
});

// The video was trimmed: show its new length and picture.
function renewCard({ path, size, mtime }) {
  const item = videos.find((v) => v.path === path);
  if (!item) return; // moved on to another folder
  Object.assign(item, { size, mtime });
  const old = cards.get(item);
  thumbs.remove(old);
  const card = createCard(item);
  cards.set(item, card);
  old.replaceWith(card);
  loadThumb(item);
  thumbs.start();
}

function loadThumb(item) {
  const card = cards.get(item);
  const url = `/api/thumb?path=${encodeURIComponent(item.path)}&v=${item.mtime}-${item.size}`;
  thumbs.add(card, url, (src, duration) => {
    const box = card.querySelector('.thumb');
    box.prepend(element('img', { src, alt: '' }));
    if (duration) box.append(element('span', { className: 'length', textContent: formatTime(duration) }));
  }, () => markDamaged(item));
}

// Found while making thumbnails, so playing a good file never waits for this check.
function markDamaged(item) {
  item.damaged = true; // the player skips these, also when it is already playing the list
  const button = cards.get(item)?.querySelector('.open');
  if (!button) return; // deleted meanwhile
  button.disabled = true;
  button.querySelector('.thumb').append(element('span', { className: 'damaged', textContent: 'Damaged file' }));
  renderState();
}

function sortVideos() {
  if (order.by === 'random') {
    for (let i = videos.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [videos[i], videos[j]] = [videos[j], videos[i]];
    }
  } else {
    const compare = order.by === 'date'
      ? (a, b) => b.mtime - a.mtime || byName(a.name, b.name) // newest first
      : (a, b) => byName(a.name, b.name);
    videos.sort(compare);
    if (order.reverse) videos.reverse();
  }
  videoList.replaceChildren(...videos.map((item) => cards.get(item)));
  renderSort();
}

function renderSort() {
  const hints = {
    name: ['Name', 'A to Z', 'Z to A'],
    date: ['Date', 'Newest first', 'Oldest first'],
    random: ['Random', 'Shuffles again on every press'],
  };
  for (const button of document.querySelectorAll('[data-sort]')) {
    const by = button.dataset.sort;
    const active = by === order.by;
    const [label, normal, reversed] = hints[by];
    button.setAttribute('aria-pressed', active);
    button.title = active && order.reverse ? reversed : normal;
    button.textContent = active && by !== 'random' ? `${label} ${order.reverse ? '↑' : '↓'}` : label;
  }
}

$('.sort').addEventListener('click', (e) => {
  const by = e.target.closest('[data-sort]')?.dataset.sort;
  if (!by) return;
  // Pressing the active order again flips it; Random always draws a new order
  order = { by, reverse: by === order.by && by !== 'random' ? !order.reverse : false };
  localStorage.setItem('order', JSON.stringify(order));
  sortVideos();
});

playAll.addEventListener('click', () => openPlayer(videos.filter((v) => !v.damaged), 0, true));

function openPlayer(items, at, all) {
  history.pushState({ player: true }, '');
  thumbs.setLimit(1); // leave more of the NAS to the video
  player.open(items, at, {
    all,
    closed: () => thumbs.setLimit(2),
    askMove: canChange && askMove,
    askDelete: canChange && askDelete,
    trimmed: renewCard,
  });
}

window.addEventListener('popstate', () => {
  if (!history.state?.player) player.close();
  const path = folderFromUrl();
  if (path !== folder) showFolder(path);
});

if (history.state?.player) history.replaceState(null, '');
renderSort();
showFolder(folderFromUrl());
