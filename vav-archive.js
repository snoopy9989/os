// Reads .vav containers: zip, or tar compressed with xz (.tar.xz). Detected by content, not file name.
// read(file) -> { kind, entries: { path: { async(type) } } } where type is 'string' | 'blob' | 'uint8array'.
(function (g) {
  const fail = (code, msg) => Object.assign(new Error(msg), { code });

  const isZip = (b) => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5);
  const isXz = (b) => b[0] === 0xfd && b[1] === 0x37 && b[2] === 0x7a && b[3] === 0x58 && b[4] === 0x5a && b[5] === 0;

  function wrap(u8) {
    return {
      async async(type) {
        if (type === 'string') return new TextDecoder().decode(u8);
        if (type === 'blob') return new Blob([u8]);
        if (type === 'uint8array') return u8;
        throw new Error('Unsupported type: ' + type);
      }
    };
  }

  function validHeader(u8, off) {
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : u8[off + i];
    let e = off + 148; while (e < off + 156 && u8[e] !== 0 && u8[e] !== 32) e++;
    const stored = parseInt(new TextDecoder().decode(u8.subarray(off + 148, e)).trim() || 'x', 8);
    return stored === sum;
  }

  function parsePax(data) {
    const dec = new TextDecoder(), out = {};
    let pos = 0;
    while (pos < data.length) {
      let sp = pos; while (sp < data.length && data[sp] !== 32) sp++;
      const len = parseInt(dec.decode(data.subarray(pos, sp)), 10);
      if (!len) break;
      const rec = dec.decode(data.subarray(sp + 1, pos + len)).replace(/\n$/, '');
      const eq = rec.indexOf('=');
      if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
      pos += len;
    }
    if (out.size != null) out.size = parseInt(out.size, 10);
    return out;
  }

  function parseTar(u8) {
    const dec = new TextDecoder(), entries = {};
    const str = (a, b) => { let e = a; while (e < b && u8[e] !== 0) e++; return dec.decode(u8.subarray(a, e)); };
    let off = 0, longName = null, pax = {};
    while (off + 512 <= u8.length) {
      let blank = true;
      for (let i = 0; i < 512; i++) if (u8[off + i]) { blank = false; break; }
      if (blank) break;
      if (!validHeader(u8, off)) throw fail('BAD_ARCHIVE', 'The tar data inside the .xz is corrupt.');

      let name = str(off, off + 100);
      let size;
      if (u8[off + 124] & 0x80) { size = 0; for (let i = 125; i < 136; i++) size = size * 256 + u8[off + i]; }
      else size = parseInt(str(off + 124, off + 136).trim() || '0', 8);
      const type = String.fromCharCode(u8[off + 156] || 48);
      if (str(off + 257, off + 263).startsWith('ustar')) {
        const prefix = str(off + 345, off + 500);
        if (prefix) name = prefix + '/' + name;
      }
      if (pax.size != null && type !== 'x' && type !== 'g') size = pax.size;
      const start = off + 512, end = start + size;
      if (end > u8.length) throw fail('BAD_ARCHIVE', 'The tar data inside the .xz is truncated.');
      const data = u8.subarray(start, end);
      off = start + Math.ceil(size / 512) * 512;

      if (type === 'L') { longName = dec.decode(data).replace(/\0+$/, ''); continue; }
      if (type === 'x') { pax = parsePax(data); continue; }
      if (type === 'g') continue;
      if (pax.path) name = pax.path;
      if (longName) name = longName;
      pax = {}; longName = null;
      if (type === '0' || type === '7') entries[name] = wrap(data);   // regular files only
    }
    return entries;
  }

  async function read(file) {
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());

    if (isZip(head)) {
      let zip;
      try { zip = await JSZip.loadAsync(file); }
      catch (e) { throw fail('BAD_ARCHIVE', 'The zip archive is corrupt or incomplete.'); }
      const entries = {};
      for (const [p, o] of Object.entries(zip.files)) if (!o.dir) entries[p] = o;
      return { kind: 'zip', entries };
    }

    if (isXz(head)) {
      const xz = g['xz-decompress'];
      if (!xz) throw fail('BAD_ARCHIVE', 'The xz decoder is not loaded.');
      let out;
      try { out = new Uint8Array(await new Response(new xz.XzReadableStream(file.stream())).arrayBuffer()); }
      catch (e) { throw fail('BAD_ARCHIVE', 'The xz data is corrupt or incomplete.'); }
      if (out.length < 512 || !validHeader(out, 0)) {
        throw fail('BAD_ARCHIVE', 'The .xz file does not contain a tar archive. A .vav must be a zip, or a tar compressed with xz (.tar.xz).');
      }
      return { kind: 'tar.xz', entries: parseTar(out) };
    }

    throw fail('NOT_ARCHIVE', 'Not a zip or tar.xz archive.');
  }


  // ---------- writing (tar + xz) ----------
  function paxRecord(key, val) {
    const enc = new TextEncoder();
    const body = ' ' + key + '=' + val + '\n';
    const bl = enc.encode(body).length;
    let len = bl;
    for (let i = 0; i < 4; i++) len = bl + String(len).length;
    return enc.encode(len + body);
  }

  // entries: [{ path, data: Uint8Array }] -> Uint8Array (POSIX ustar, pax headers for long/non-ASCII names)
  function writeTar(entries) {
    const enc = new TextEncoder();
    const mtime = Math.floor(Date.now() / 1000);
    const parts = [];
    const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
    const block = (name, size, type, prefix) => {
      const h = new Uint8Array(512);
      const put = (s, o) => h.set(enc.encode(s), o);
      put(name, 0); put(oct(0o644, 8), 100); put(oct(0, 8), 108); put(oct(0, 8), 116);
      put(oct(size, 12), 124); put(oct(mtime, 12), 136);
      h.fill(32, 148, 156);
      h[156] = type.charCodeAt(0);
      put('ustar\0', 257); put('00', 263);
      if (prefix) put(prefix, 345);
      let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
      put(sum.toString(8).padStart(6, '0') + '\0 ', 148);
      return h;
    };
    const pad = (data) => { const out = new Uint8Array(Math.ceil(data.length / 512) * 512); out.set(data); return out; };

    entries.forEach((e, i) => {
      const path = e.path.replace(/^\/+/, '');
      let name = path, prefix = '';
      const ascii = /^[\x20-\x7e]*$/.test(path);
      if (!ascii || path.length > 100) {
        let split = -1;
        if (ascii) {
          for (let k = path.indexOf('/'); k !== -1; k = path.indexOf('/', k + 1)) {
            if (k <= 155 && path.length - k - 1 <= 100 && path.length - k - 1 > 0) { split = k; break; }
          }
        }
        if (split !== -1) { prefix = path.slice(0, split); name = path.slice(split + 1); }
        else {
          const rec = paxRecord('path', path);
          parts.push(block('PaxHeader/' + i, rec.length, 'x', ''), pad(rec));
          name = 'entry-' + i; prefix = '';
        }
      }
      parts.push(block(name, e.data.length, '0', prefix), pad(e.data));
    });
    parts.push(new Uint8Array(1024));
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0; for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  async function makeXz(entries, level) {
    const lz = g.LzmaWasm;
    if (!lz) throw new Error('The xz encoder is not loaded.');
    await lz.initWasm();
    return lz.compress(writeTar(entries), { format: 'xz', level: level == null ? 6 : level });
  }

  g.VavArchive = { read, parseTar, writeTar, makeXz };
})(typeof window !== 'undefined' ? window : globalThis);
