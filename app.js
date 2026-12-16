// ---------- Service Worker ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.error('SW registration failed:', err));
  });
}

// ---------- Helpers ----------
const MIME = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', txt: 'text/plain', xml: 'application/xml', csv: 'text/csv', wasm: 'application/wasm',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', pdf: 'application/pdf'
};
const getMimeType = (name) => MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';

const $ = (id) => document.getElementById(id);
const els = {
  header: $('header'), name: $('file-name'), frame: $('app-frame'), welcome: $('welcome'),
  drop: $('drop'), loading: $('loading'), input: $('file-input'), appIcon: $('app-icon'),
  reload: $('btn-reload'), close: $('btn-close'), full: $('btn-fullscreen'), handle: $('handle'),
  library: $('library'), libraryWrap: $('library-wrap'),
  problems: $('problems'), pFile: $('p-file'), pList: $('p-list'), pClose: $('p-close'),
  favicon: $('favicon'), theme: $('theme-color'),
  install: $('btn-install'), toast: $('toast'), manifestLink: $('manifest-link'), appleIcon: $('apple-icon')
};

let current = null;          // { file, meta }
let activeBlobUrls = [];     // blob URLs belonging to the running app
let iconUrl = null;          // header/favicon icon of the running app
let libUrls = [];            // blob URLs for library cards

// Normalise a reference to a clean zip path, relative to baseDir ('' = zip root)
function resolvePath(ref, baseDir = '') {
  if (!ref || typeof ref !== 'string' || /^(data:|blob:|https?:|\/\/|#|mailto:|javascript:)/i.test(ref)) return null;
  let p = ref.split('#')[0].split('?')[0];
  try { p = decodeURIComponent(p); } catch (e) {}
  const parts = (p.startsWith('/') ? '' : baseDir).split('/').filter(Boolean);
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.join('/');
}
const dirOf = (path) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

class VavProblems extends Error {
  constructor(list) { super(list[0]); this.list = list; }
}

// ---------- Step 1: read + validate the package ----------
async function readVav(file) {
  let arch;
  try {
    arch = await VavArchive.read(file);
  } catch (e) {
    if (e.code === 'BAD_ARCHIVE') throw new VavProblems([e.message]);
    if (e.code !== 'NOT_ARCHIVE') throw e;
    const head = await file.slice(0, 256).text();
    const isHtml = /^\s*(<!doctype html|<html|<head|<body)/i.test(head);
    throw new VavProblems([isHtml
      ? 'This is a plain HTML file, not a packaged .vav. Package it with the VAV Builder, which adds the required name, icon and other info.'
      : 'This is not a valid .vav package. It must be a zip, or a tar compressed with xz (.tar.xz).']);
  }

  let entries = {};
  for (const [path, obj] of Object.entries(arch.entries)) {
    if (obj.dir || path.startsWith('__MACOSX/') || path.endsWith('.DS_Store')) continue;
    entries[path.replace(/^\.?[\/\\]+/, '').replace(/\\/g, '/')] = obj;
  }
  const tops = new Set(Object.keys(entries).map((p) => p.split('/')[0]));
  if (tops.size === 1 && Object.keys(entries).every((p) => p.includes('/'))) {
    const root = [...tops][0] + '/';
    entries = Object.fromEntries(Object.entries(entries).map(([p, o]) => [p.slice(root.length), o]));
  }
  if (!Object.keys(entries).length) throw new VavProblems(['The package is empty.']);

  if (!entries['vav.json']) {
    throw new VavProblems(['Missing vav.json. Every .vav needs one with its name, version, author, description, icon and entry file. The VAV Builder can create it for you.']);
  }
  let meta;
  try { meta = JSON.parse(await entries['vav.json'].async('string')); }
  catch (e) { throw new VavProblems(['vav.json is not valid JSON.']); }

  const norm = (p) => resolvePath(p);
  const problems = VavSpec.validate(meta, { has: (p) => !!entries[norm(p)] });

  let iconBlob = null;
  if (!problems.length) {
    const raw = await entries[norm(meta.icon)].async('blob');
    iconBlob = new Blob([raw], { type: getMimeType(meta.icon) });
    if (!/\.svg$/i.test(meta.icon)) {
      try {
        const { w, h } = await VavSpec.imageSize(iconBlob);
        if (Math.abs(w - h) > 1) problems.push(`The icon must be square (yours is ${w}×${h}).`);
        else if (w < VavSpec.RULES.minIcon) problems.push(`The icon must be at least ${VavSpec.RULES.minIcon}×${VavSpec.RULES.minIcon} pixels (yours is ${w}×${h}).`);
      } catch (e) { problems.push('The icon image could not be read.'); }
    }
  }
  if (problems.length) throw new VavProblems(problems);
  return { entries, meta, iconBlob, mainPath: norm(meta.main) };
}

// ---------- Step 2: turn the package into a runnable HTML document ----------
async function buildHtml(entries, mainPath) {
  const baseDir = dirOf(mainPath);
  const doc = new DOMParser().parseFromString(await entries[mainPath].async('string'), 'text/html');

  const blobs = {};
  const make = (data, path, type) => {
    const u = URL.createObjectURL(new Blob([data], { type: type || getMimeType(path) }));
    activeBlobUrls.push(u); return u;
  };
  const rewriteCss = (css, cssDir) => css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, ref) => {
      const p = resolvePath(ref, cssDir); return p && blobs[p] ? `url("${blobs[p]}")` : m;
    })
    .replace(/@import\s+(['"])([^'"]+)\1/g, (m, q, ref) => {
      const p = resolvePath(ref, cssDir); return p && blobs[p] ? `@import "${blobs[p]}"` : m;
    });

  const cssPaths = Object.keys(entries).filter((p) => /\.css$/i.test(p));
  for (const [path, obj] of Object.entries(entries)) {
    if (path === mainPath || /\.css$/i.test(path)) continue;
    blobs[path] = make(await obj.async('blob'), path);
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const path of cssPaths) {
      blobs[path] = make(rewriteCss(await entries[path].async('string'), dirOf(path)), path, 'text/css');
    }
  }

  const ATTRS = ['src', 'href', 'poster', 'data', 'action'];
  doc.querySelectorAll(ATTRS.map((a) => `[${a}]`).join(',')).forEach((el) => {
    for (const a of ATTRS) {
      if (!el.hasAttribute(a)) continue;
      const p = resolvePath(el.getAttribute(a), baseDir);
      if (p && blobs[p]) el.setAttribute(a, blobs[p]);
    }
  });
  doc.querySelectorAll('[srcset]').forEach((el) => {
    el.setAttribute('srcset', el.getAttribute('srcset').split(',').map((part) => {
      const [u, ...rest] = part.trim().split(/\s+/); const p = resolvePath(u, baseDir);
      return [p && blobs[p] ? blobs[p] : u, ...rest].join(' ');
    }).join(', '));
  });
  doc.querySelectorAll('style').forEach((s) => { s.textContent = rewriteCss(s.textContent, baseDir); });
  doc.querySelectorAll('[style]').forEach((el) => { el.setAttribute('style', rewriteCss(el.getAttribute('style'), baseDir)); });
  doc.querySelectorAll('link[rel="manifest"], base').forEach((el) => el.remove());

  const interceptor = doc.createElement('script');
  interceptor.textContent = `(function(){
    var assets=${JSON.stringify(blobs)}, base=${JSON.stringify(baseDir)};
    function res(r){
      if(typeof r!=='string'||/^(data:|blob:|https?:|\\/\\/|#)/i.test(r))return r;
      var p=r.split('#')[0].split('?')[0];try{p=decodeURIComponent(p)}catch(e){}
      var parts=(p[0]==='/'?'':base).split('/').filter(Boolean);
      p.split('/').forEach(function(s){if(!s||s==='.')return;if(s==='..')parts.pop();else parts.push(s)});
      return assets[parts.join('/')]||r;
    }
    var of=window.fetch;
    window.fetch=function(i,o){ if(typeof i==='string')i=res(i); return of.call(this,i,o); };
    var ox=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(m,u){arguments[1]=res(String(u));return ox.apply(this,arguments)};
    var sa=Element.prototype.setAttribute;
    Element.prototype.setAttribute=function(n,v){
      if((n==='src'||n==='href'||n==='poster')&&typeof v==='string')v=res(v);
      return sa.call(this,n,v);
    };
    [[HTMLImageElement,'src'],[HTMLScriptElement,'src'],[HTMLMediaElement,'src'],[HTMLSourceElement,'src'],[HTMLLinkElement,'href'],[HTMLIFrameElement,'src'],[HTMLVideoElement,'poster']].forEach(function(x){
      var d=Object.getOwnPropertyDescriptor(x[0].prototype,x[1]);if(!d||!d.set)return;
      Object.defineProperty(x[0].prototype,x[1],{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){d.set.call(this,res(v))}});
    });
    var OA=window.Audio;
    window.Audio=function(s){return new OA(s?res(s):s)};window.Audio.prototype=OA.prototype;
  })();`;
  (doc.head || doc.documentElement).prepend(interceptor);
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}

// ---------- Library (IndexedDB) ----------
function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('vav-library', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('apps', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function dbDo(mode, fn) {
  const db = await openDb();
  return new Promise((res, rej) => {
    const t = db.transaction('apps', mode);
    const req = fn(t.objectStore('apps'));
    t.oncomplete = () => { db.close(); res(req && req.result); };
    t.onerror = () => { db.close(); rej(t.error); };
  });
}
async function saveToLibrary(meta, iconBlob, file) {
  try {
    await dbDo('readwrite', (s) => s.put({
      id: meta.id, name: meta.name, version: meta.version, author: meta.author,
      description: meta.description, themeColor: meta.themeColor || null, icon: iconBlob, file: new Blob([file], { type: 'application/x-vav' }),
      fileName: file.name || meta.id + '.vav', opened: Date.now()
    }));
  } catch (e) { console.warn('Library save failed:', e); }
}
async function renderLibrary() {
  libUrls.forEach((u) => URL.revokeObjectURL(u)); libUrls = [];
  els.library.textContent = '';
  let apps = [];
  try { apps = (await dbDo('readonly', (s) => s.getAll())) || []; } catch (e) {}
  apps.sort((a, b) => b.opened - a.opened);
  els.libraryWrap.hidden = !apps.length;
  for (const app of apps) {
    const card = document.createElement('div');
    card.className = 'card'; card.tabIndex = 0; card.title = app.description || app.name;
    const img = document.createElement('img');
    const u = URL.createObjectURL(app.icon); libUrls.push(u); img.src = u; img.alt = '';
    const b = document.createElement('b'); b.textContent = app.name;
    const sm = document.createElement('small'); sm.textContent = `v${app.version} · ${app.author}`;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Remove from list';
    x.addEventListener('click', async (e) => { e.stopPropagation(); await dbDo('readwrite', (s) => s.delete(app.id)); renderLibrary(); });
    const open = () => processFile(new File([app.file], app.fileName, { type: 'application/x-vav' }));
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    card.append(x, img, b, sm);
    els.library.append(card);
  }
}

// ---------- UI ----------
function setStatus(text, isError = false) {
  els.name.textContent = text;
  els.name.classList.toggle('error', isError);
}

function applyIdentity(meta, iconBlob) {
  if (iconUrl) URL.revokeObjectURL(iconUrl);
  iconUrl = URL.createObjectURL(iconBlob);
  els.appIcon.src = iconUrl;
  els.favicon.href = iconUrl;
  document.title = `${meta.name} – VAV Viewer`;
  els.theme.content = meta.themeColor || '#121212';
  setStatus(`${meta.name} v${meta.version} · ${meta.author}`);
}
function resetIdentity() {
  if (iconUrl) { URL.revokeObjectURL(iconUrl); iconUrl = null; }
  els.appIcon.src = 'icon-192.png';
  els.favicon.href = 'icon-192.png';
  document.title = 'VAV File Viewer';
  els.theme.content = '#121212';
  setStatus('No file loaded');
}

// ---------- Per-app identity: manifest + icon for installing the open app on its own ----------
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; });
window.addEventListener('appinstalled', () => { deferredInstall = null; toast('Installed.'); });

let toastTimer;
function toast(msg, ms = 5000) {
  els.toast.textContent = msg; els.toast.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
}
const swReady = () => !!(navigator.serviceWorker && navigator.serviceWorker.controller);

function useAppManifest(id) {
  if (!swReady()) return;                      // the service worker serves these URLs
  const base = `__vav/${encodeURIComponent(id)}/`;
  els.manifestLink.href = base + 'manifest.json';
  els.appleIcon.href = base + 'icon-192.png';
}
function useViewerManifest() {
  els.manifestLink.href = 'manifest.json';
  els.appleIcon.href = 'icon-192.png';
}
async function installApp() {
  if (deferredInstall) {
    deferredInstall.prompt();
    try { await deferredInstall.userChoice; } catch (e) {}
    deferredInstall = null;
  } else {
    toast('Use your browser’s menu → “Install app” (or “Add to Home screen”). It will use this app’s icon and name.', 8000);
  }
}

async function openFromLibrary(id) {
  let rec = null;
  try { rec = await dbDo('readonly', (s) => s.get(id)); } catch (e) {}
  if (!rec) { toast('That app isn’t in this browser’s library any more. Open its .vav file again.', 8000); return; }
  processFile(new File([rec.file], rec.fileName, { type: 'application/x-vav' }));
}

function showApp(on) {
  els.frame.style.display = on ? 'block' : 'none';
  els.welcome.style.display = on ? 'none' : 'flex';
  els.header.classList.toggle('autohide', on);
  els.reload.disabled = els.close.disabled = !on;
  if (!on) renderLibrary();
}

function showProblems(fileName, list) {
  els.pFile.textContent = fileName;
  els.pList.textContent = '';
  list.forEach((t) => { const li = document.createElement('li'); li.textContent = t; els.pList.append(li); });
  els.problems.hidden = false;
}

async function processFile(file) {
  if (!file) return;
  els.loading.classList.add('show');
  els.problems.hidden = true;
  const oldUrls = activeBlobUrls; activeBlobUrls = [];
  try {
    const pkg = await readVav(file);
    const html = await buildHtml(pkg.entries, pkg.mainPath);
    els.frame.srcdoc = html;
    current = { file, meta: pkg.meta };
    applyIdentity(pkg.meta, pkg.iconBlob);
    showApp(true);
    oldUrls.forEach((u) => URL.revokeObjectURL(u));
    await saveToLibrary(pkg.meta, pkg.iconBlob, file);
    useAppManifest(pkg.meta.id);
    els.install.hidden = false;
  } catch (err) {
    console.error(err);
    activeBlobUrls.forEach((u) => URL.revokeObjectURL(u));
    activeBlobUrls = oldUrls;          // keep whatever was running
    showProblems(file.name || 'Selected file', err instanceof VavProblems ? err.list : ['Unexpected error: ' + err.message]);
  } finally {
    els.loading.classList.remove('show');
  }
}

function closeFile() {
  els.frame.removeAttribute('srcdoc');
  els.frame.src = 'about:blank';
  activeBlobUrls.forEach((u) => URL.revokeObjectURL(u)); activeBlobUrls = [];
  current = null;
  useViewerManifest();
  els.install.hidden = true;
  resetIdentity();
  showApp(false);
{
  const wanted = new URLSearchParams(location.search).get('app');
  if (wanted) openFromLibrary(wanted);
}
  els.header.classList.remove('autohide');
}

els.input.addEventListener('change', (e) => { processFile(e.target.files[0]); e.target.value = ''; });
els.reload.addEventListener('click', () => current && processFile(current.file));
els.close.addEventListener('click', closeFile);
els.install.addEventListener('click', installApp);
els.pClose.addEventListener('click', () => { els.problems.hidden = true; });
els.problems.addEventListener('click', (e) => { if (e.target === els.problems) els.problems.hidden = true; });
els.full.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.();
});
els.handle.addEventListener('click', () => els.header.classList.toggle('peek'));
document.addEventListener('pointerdown', (e) => {
  if (!els.header.contains(e.target) && e.target !== els.handle) els.header.classList.remove('peek');
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); els.input.click(); }
  if (e.key === 'Escape') els.problems.hidden = true;
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; els.drop.classList.add('show'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; els.drop.classList.remove('show'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; els.drop.classList.remove('show');
  const files = [...(e.dataTransfer?.files || [])];
  processFile(files.find((x) => /\.(vav|zip|xz|txz)$/i.test(x.name)) || files[0]);
});

if ('launchQueue' in window) {
  launchQueue.setConsumer(async (params) => {
    if (!params.files || !params.files.length) return;
    processFile(await params.files[0].getFile());
  });
}

if (new URLSearchParams(location.search).get('open') === '1') {
  window.addEventListener('load', () => {
    try {
      window.showOpenFilePicker?.({ types: [{ accept: { 'application/x-vav': ['.vav'] } }] })
        .then(async ([h]) => processFile(await h.getFile())).catch(() => {});
    } catch (e) {}
  });
}

showApp(false);
{
  const wanted = new URLSearchParams(location.search).get('app');
  if (wanted) openFromLibrary(wanted);
}
