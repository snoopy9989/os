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
  drop: $('drop'), loading: $('loading'), input: $('file-input'),
  reload: $('btn-reload'), close: $('btn-close'), full: $('btn-fullscreen'), handle: $('handle')
};

let currentFile = null;
let activeBlobUrls = [];

// Normalise a reference to a clean zip path, relative to baseDir ('' = zip root)
function resolvePath(ref, baseDir = '') {
  if (!ref || /^(data:|blob:|https?:|\/\/|#|mailto:|javascript:)/i.test(ref)) return null;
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

// ---------- Core: turn a .vav (zip) into a runnable HTML document ----------
async function renderVavFile(file) {
  const zip = await JSZip.loadAsync(file);

  // 1. Collect files, skipping junk, stripping a single wrapper folder
  let entries = {};
  for (const [path, obj] of Object.entries(zip.files)) {
    if (obj.dir || path.startsWith('__MACOSX/') || path.endsWith('.DS_Store')) continue;
    entries[path.replace(/^\.?[\/\\]+/, '').replace(/\\/g, '/')] = obj;
  }
  const tops = new Set(Object.keys(entries).map((p) => p.split('/')[0]));
  if (tops.size === 1 && Object.keys(entries).every((p) => p.includes('/'))) {
    const root = [...tops][0] + '/';
    entries = Object.fromEntries(Object.entries(entries).map(([p, o]) => [p.slice(root.length), o]));
  }
  if (!Object.keys(entries).length) throw new Error('The .vav file is empty.');

  // 2. Find the entry HTML
  let mainPath = null;
  const metaEntry = entries['name.json'] || entries['manifest.json'];
  if (metaEntry) {
    try {
      const meta = JSON.parse(await metaEntry.async('string'));
      const cand = resolvePath(meta.main || meta.index || meta.start_url || '');
      if (cand && entries[cand]) mainPath = cand;
    } catch (e) { console.warn('Could not parse metadata:', e); }
  }
  if (!mainPath) {
    const htmls = Object.keys(entries).filter((k) => /\.html?$/i.test(k));
    mainPath = htmls.find((k) => k.toLowerCase() === 'index.html')
      || htmls.sort((a, b) => a.split('/').length - b.split('/').length)[0];
  }
  if (!mainPath) throw new Error('No HTML entry point found inside .vav file.');
  const baseDir = dirOf(mainPath);

  // 3. Parse the HTML first so we know what's referenced
  const doc = new DOMParser().parseFromString(await entries[mainPath].async('string'), 'text/html');

  // 4. Blob URLs: CSS rewritten first (url(), @import), then everything else
  const blobs = {};            // zip path -> blob url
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
  // Two passes so CSS can reference other CSS
  for (let pass = 0; pass < 2; pass++) {
    for (const path of cssPaths) {
      blobs[path] = make(rewriteCss(await entries[path].async('string'), dirOf(path)), path, 'text/css');
    }
  }

  // 5. Rewrite references in the HTML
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

  // 6. Runtime interceptor: fetch / XHR / dynamic src & href inside the app
  const lookup = {};
  for (const [p, u] of Object.entries(blobs)) lookup[p] = u;
  const interceptor = doc.createElement('script');
  interceptor.textContent = `(function(){
    var assets=${JSON.stringify(lookup)}, base=${JSON.stringify(baseDir)};
    function res(r){
      if(typeof r!=='string'||/^(data:|blob:|https?:|\\/\\/|#)/i.test(r))return r;
      var p=r.split('#')[0].split('?')[0];try{p=decodeURIComponent(p)}catch(e){}
      var parts=(p[0]==='/'?'':base).split('/').filter(Boolean);
      p.split('/').forEach(function(s){if(!s||s==='.')return;if(s==='..')parts.pop();else parts.push(s)});
      return assets[parts.join('/')]||r;
    }
    var of=window.fetch;
    window.fetch=function(i,o){
      if(typeof i==='string')i=res(i);else if(i&&i.url&&!(i instanceof Request&&0)){var n=res(i.url);if(n!==i.url)i=n}
      return of.call(this,i,o);
    };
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

// ---------- UI ----------
function revokeAll() { activeBlobUrls.forEach((u) => URL.revokeObjectURL(u)); activeBlobUrls = []; }

function setStatus(text, isError = false) {
  els.name.textContent = text;
  els.name.classList.toggle('error', isError);
}

function showApp(on) {
  els.frame.style.display = on ? 'block' : 'none';
  els.welcome.style.display = on ? 'none' : 'flex';
  els.header.classList.toggle('autohide', on);
  els.reload.disabled = els.close.disabled = !on;
}

async function processFile(file) {
  if (!file) return;
  els.loading.classList.add('show');
  setStatus(`Loading ${file.name}…`);
  try {
    const html = await renderVavFile(file);
    els.frame.srcdoc = html;
    currentFile = file;
    document.title = `${file.name.replace(/\.vav$/i, '')} – VAV Viewer`;
    setStatus(`Loaded: ${file.name}`);
    showApp(true);
  } catch (err) {
    console.error(err);
    setStatus(`Error loading ${file.name}: ${err.message}`, true);
    showApp(false);
    els.header.classList.remove('autohide');
  } finally {
    els.loading.classList.remove('show');
  }
}

function closeFile() {
  els.frame.srcdoc = '';
  els.frame.removeAttribute('srcdoc');
  revokeAll();
  currentFile = null;
  document.title = 'VAV File Viewer';
  setStatus('No file loaded');
  showApp(false);
  els.header.classList.remove('autohide');
}

// Keep old blob URLs only until the next file replaces them
const _process = processFile;
processFile = async function (file) { const old = activeBlobUrls; activeBlobUrls = []; await _process(file); old.forEach((u) => URL.revokeObjectURL(u)); };

els.input.addEventListener('change', (e) => { processFile(e.target.files[0]); e.target.value = ''; });
els.reload.addEventListener('click', () => currentFile && processFile(currentFile));
els.close.addEventListener('click', closeFile);
els.full.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.();
});
els.handle.addEventListener('click', () => {
  els.header.classList.toggle('peek');
});
// Tap on the app area dismisses a peeking header
document.addEventListener('pointerdown', (e) => {
  if (!els.header.contains(e.target) && e.target !== els.handle) els.header.classList.remove('peek');
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); els.input.click(); }
});

// Drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; els.drop.classList.add('show'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; els.drop.classList.remove('show'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; els.drop.classList.remove('show');
  const f = [...(e.dataTransfer?.files || [])].find((x) => /\.(vav|zip)$/i.test(x.name)) || e.dataTransfer?.files?.[0];
  processFile(f);
});

// File handler (ChromeOS / desktop Chrome)
if ('launchQueue' in window) {
  launchQueue.setConsumer(async (params) => {
    if (!params.files || !params.files.length) return;
    processFile(await params.files[0].getFile());
  });
}

// Shortcut: ?open=1 opens the file picker
if (new URLSearchParams(location.search).get('open') === '1') {
  window.addEventListener('load', () => { try { window.showOpenFilePicker?.({ types: [{ accept: { 'application/x-vav': ['.vav'] } }] }).then(async ([h]) => processFile(await h.getFile())).catch(() => {}); } catch (e) {} });
}

showApp(false);
