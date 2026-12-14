// VAV package spec v1 — shared by the viewer and the builder.
// A .vav is a zip containing vav.json plus the app files (entry HTML, icon, assets).
(function (g) {
  const RULES = {
    format: 1,
    id: /^[a-z0-9][a-z0-9._-]{2,63}$/,
    version: /^\d+\.\d+\.\d+$/,
    color: /^#[0-9a-f]{6}$/i,
    iconExt: /\.(png|webp|jpe?g|svg)$/i,
    minIcon: 128
  };

  const len = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;

  // meta: parsed vav.json. ctx.has(path) -> true if the file exists in the package.
  function validate(meta, ctx) {
    const has = (ctx && ctx.has) || (() => true);
    const p = [];
    const m = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
    if (!m) return ['vav.json must be a JSON object.'];
    if (m.vav !== RULES.format) p.push('"vav" must be ' + RULES.format + ' (the package format version).');
    if (typeof m.id !== 'string' || !RULES.id.test(m.id)) p.push('"id" is required: 3–64 characters, lowercase letters, numbers, dots, dashes or underscores (e.g. "my-game").');
    if (!len(m.name, 1, 40)) p.push('"name" is required (1–40 characters).');
    if (typeof m.version !== 'string' || !RULES.version.test(m.version)) p.push('"version" is required in the form 1.0.0.');
    if (!len(m.author, 1, 60)) p.push('"author" is required (1–60 characters).');
    if (!len(m.description, 5, 200)) p.push('"description" is required (5–200 characters).');
    if (typeof m.main !== 'string' || !/\.html?$/i.test(m.main)) p.push('"main" is required and must point to an .html file.');
    else if (!has(m.main)) p.push('"main" points to "' + m.main + '", which is not inside the package.');
    if (typeof m.icon !== 'string' || !RULES.iconExt.test(m.icon)) p.push('"icon" is required and must be a .png, .webp, .jpg or .svg file.');
    else if (!has(m.icon)) p.push('"icon" points to "' + m.icon + '", which is not inside the package.');
    if (m.themeColor != null && !RULES.color.test(m.themeColor)) p.push('"themeColor" must look like #1a2b3c (or be left out).');
    return p;
  }

  async function imageSize(blob) {
    if (g.createImageBitmap) {
      const bmp = await createImageBitmap(blob);
      const r = { w: bmp.width, h: bmp.height }; bmp.close && bmp.close(); return r;
    }
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise((res, rej) => {
        const i = new Image(); i.onload = () => res({ w: i.naturalWidth, h: i.naturalHeight }); i.onerror = rej; i.src = url;
      });
    } finally { URL.revokeObjectURL(url); }
  }

  function slugify(s) {
    let r = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return r.length < 3 ? (r + '-app').replace(/^-/, '') : r;
  }

  g.VavSpec = { RULES, validate, imageSize, slugify };
  if (typeof module !== 'undefined') module.exports = g.VavSpec;
})(typeof window !== 'undefined' ? window : globalThis);
