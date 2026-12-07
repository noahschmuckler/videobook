/* videobook - browser version. Same pipeline as videobook.py, run on-device:
   find still pages in the video -> OCR -> crop figures -> stitch Markdown. */
'use strict';

const $ = (id) => document.getElementById(id);
const THUMB_W = 480;
const CHANGE_THRESH = 0.004;   // fraction of thumbnail pixels that must change
const MIN_STABLE = 0.2;        // seconds of video a page must hold still
const SAMPLE_MS = 40;          // how often the playing video is inspected
const MAX_QUEUE = 3;           // captured pages waiting for OCR before we pause the video

let files = [];
let result = null;
let stopRequested = false;

function log(msg) {
  const el = $('log');
  el.textContent += msg + '\n';
  el.scrollTop = el.scrollHeight;
}

// ---------------------------------------------------------------- file list

function fmtSize(n) { return n > 1e9 ? (n / 1e9).toFixed(2) + ' GB' : Math.round(n / 1e6) + ' MB'; }

function renderFiles() {
  const ol = $('files');
  ol.innerHTML = '';
  files.forEach((f, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<b>${i + 1}.</b><span class="name"></span><span class="size">${fmtSize(f.size)}</span>`;
    li.querySelector('.name').textContent = f.name;
    if (i > 0) {
      const up = document.createElement('button');
      up.textContent = '↑';
      up.setAttribute('aria-label', `Move ${f.name} earlier`);
      up.onclick = () => { [files[i - 1], files[i]] = [files[i], files[i - 1]]; renderFiles(); showCropPreview(); };
      li.appendChild(up);
    }
    ol.appendChild(li);
  });
  $('orderHint').hidden = files.length < 2;
  $('start').disabled = files.length === 0;
}

$('pick').addEventListener('change', (e) => {
  files = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  renderFiles();
  showCropPreview();
});

// ------------------------------------------------------------- crop preview

let previewFrame = null;

function waitEvent(el, name, errName = 'error') {
  return new Promise((res, rej) => {
    const ok = () => { cleanup(); res(); };
    const bad = () => { cleanup(); rej(new Error(el.error?.message || `could not load video`)); };
    const cleanup = () => { el.removeEventListener(name, ok); el.removeEventListener(errName, bad); };
    el.addEventListener(name, ok); el.addEventListener(errName, bad);
  });
}

async function showCropPreview() {
  previewFrame = null;
  $('cropPreview').hidden = true;
  if (!files.length) return;
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  const url = URL.createObjectURL(files[0]);
  try {
    v.src = url;
    await waitEvent(v, 'loadedmetadata');
    v.currentTime = Math.min(3, (v.duration || 2) / 2);
    await waitEvent(v, 'seeked');
    const c = document.createElement('canvas');
    const s = Math.min(1, 640 / v.videoHeight);
    c.width = Math.round(v.videoWidth * s); c.height = Math.round(v.videoHeight * s);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    previewFrame = c;
    drawCropPreview();
  } catch (err) { /* preview is optional */ }
  finally { URL.revokeObjectURL(url); }
}

function getCrop() {
  const clamp = (v) => Math.min(40, Math.max(0, parseFloat(v) || 0)) / 100;
  return { top: clamp($('cropTop').value), bottom: clamp($('cropBottom').value) };
}

function drawCropPreview() {
  if (!previewFrame) return;
  const c = $('cropPreview');
  c.width = previewFrame.width; c.height = previewFrame.height;
  const g = c.getContext('2d');
  g.drawImage(previewFrame, 0, 0);
  const { top, bottom } = getCrop();
  g.fillStyle = 'rgba(200,40,40,0.45)';
  g.fillRect(0, 0, c.width, c.height * top);
  g.fillRect(0, c.height * (1 - bottom), c.width, c.height * bottom);
  c.hidden = false;
}
$('cropTop').addEventListener('input', drawCropPreview);
$('cropBottom').addEventListener('input', drawCropPreview);

// ----------------------------------------------------------- 1. page capture

function grayOf(imageData) {
  const d = imageData.data, n = d.length >> 2, g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return g;
}

function changed(a, b) {
  let c = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 24) c++;
  return c / a.length;
}

/** Plays one video and calls onPage(canvas, time) once for every page that holds still.
 *
 * The picture is inspected on a timer, not per video frame: phone screen
 * recorders write no frames while the screen is still, so a page is often a
 * single frame followed by a long gap. */
async function scanVideo(file, opts, onPage, onProgress, waitForRoom) {
  const video = $('video');
  const url = URL.createObjectURL(file);
  video.src = url;
  await waitEvent(video, 'loadedmetadata');
  const vw = video.videoWidth, vh = video.videoHeight;
  const sy = Math.round(vh * opts.crop.top), sh = vh - sy - Math.round(vh * opts.crop.bottom);
  const thumb = document.createElement('canvas');
  thumb.width = THUMB_W; thumb.height = Math.max(1, Math.round(sh * THUMB_W / vw));
  const tg = thumb.getContext('2d', { willReadFrequently: true });

  let runRef = null, runStart = 0, taken = false, lastKept = null, pages = 0, samples = 0;

  const step = (t) => {
    samples++;
    tg.drawImage(video, 0, sy, vw, sh, 0, 0, thumb.width, thumb.height);
    const g = grayOf(tg.getImageData(0, 0, thumb.width, thumb.height));
    if (!runRef || changed(g, runRef) > CHANGE_THRESH) {
      runRef = g; runStart = t; taken = false;          // picture changed: new run
    } else if (!taken && t - runStart >= MIN_STABLE) {
      taken = true;                                     // held still long enough
      if (!lastKept || changed(g, lastKept) > CHANGE_THRESH) {
        const c = document.createElement('canvas');
        c.width = vw; c.height = sh;
        c.getContext('2d').drawImage(video, 0, sy, vw, sh, 0, 0, vw, sh);
        lastKept = g; pages++;
        onPage(c, t);
      }
    }
    onProgress(Math.min(1, t / (video.duration || 1)));
  };

  try {
    video.playbackRate = opts.speed;
    await new Promise((resolve, reject) => {
      let finished = false, timer = 0;
      const done = () => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        video.removeEventListener('ended', onEnded); resolve();
      };
      const onEnded = () => {                           // make sure the last page is taken
        step(video.duration); step(video.duration + MIN_STABLE); done();
      };
      const tick = async () => {
        if (finished) return;
        if (stopRequested) { video.pause(); return done(); }
        if (video.readyState >= 2 && !video.seeking) step(video.currentTime);
        if (waitForRoom.full()) {                       // let OCR catch up
          video.pause();
          await waitForRoom.wait();
          if (finished) return;
          if (stopRequested) return done();
          if (!video.ended) await video.play().catch(reject);
        }
        if (!finished) timer = setTimeout(tick, SAMPLE_MS);
      };
      video.addEventListener('ended', onEnded);
      video.addEventListener('error', () => reject(new Error('video playback failed')), { once: true });
      video.play().then(tick, reject);
    });
  } finally {
    video.pause(); video.removeAttribute('src'); video.load();
    URL.revokeObjectURL(url);
  }
  return { pages, samples };
}

// ----------------------------------------------- 2/3. OCR + figure detection

const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

function findFigures(gray, W, H, bg, words) {
  const good = words.filter((w) => w.conf >= 60);
  const lineH = good.length ? median(good.map((w) => w.h)) : H / 40;
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < ink.length; i++) ink[i] = Math.abs(gray[i] - bg) > 40 ? 1 : 0;
  for (const w of good) {                       // erase what OCR read as text
    if (w.h >= 3 * lineH) continue;
    const x0 = Math.max(0, w.x - 3), x1 = Math.min(W, w.x + w.w + 3);
    const y0 = Math.max(0, w.y - 3), y1 = Math.min(H, w.y + w.h + 3);
    for (let y = y0; y < y1; y++) ink.fill(0, y * W + x0, y * W + x1);
  }
  // Coarse grid: a cell is "on" when it still holds a fair amount of ink.
  const cs = Math.max(6, Math.round(lineH * 0.75));
  const gw = Math.ceil(W / cs), gh = Math.ceil(H / cs);
  const cell = new Uint8Array(gw * gh);
  for (let cy = 0; cy < gh; cy++) for (let cx = 0; cx < gw; cx++) {
    let n = 0;
    const yEnd = Math.min(H, (cy + 1) * cs), xEnd = Math.min(W, (cx + 1) * cs);
    for (let y = cy * cs; y < yEnd; y++) for (let x = cx * cs; x < xEnd; x++) n += ink[y * W + x];
    if (n > 0.03 * cs * cs) cell[cy * gw + cx] = 1;
  }
  // Connected components on the grid.
  const boxes = [];
  const seen = new Uint8Array(gw * gh);
  for (let i = 0; i < cell.length; i++) {
    if (!cell[i] || seen[i]) continue;
    let x0 = gw, y0 = gh, x1 = 0, y1 = 0;
    const stack = [i]; seen[i] = 1;
    while (stack.length) {
      const k = stack.pop(), cx = k % gw, cy = (k / gw) | 0;
      x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const nk = ny * gw + nx;
        if (cell[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
      }
    }
    let b = { x: x0 * cs, y: y0 * cs, w: (x1 - x0 + 1) * cs, h: (y1 - y0 + 1) * cs };
    b.w = Math.min(b.w, W - b.x); b.h = Math.min(b.h, H - b.y);
    // tighten to the ink
    let tx0 = W, ty0 = H, tx1 = 0, ty1 = 0, n = 0;
    for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) {
      if (ink[y * W + x]) { n++; if (x < tx0) tx0 = x; if (x > tx1) tx1 = x; if (y < ty0) ty0 = y; if (y > ty1) ty1 = y; }
    }
    if (!n) continue;
    b = { x: tx0, y: ty0, w: tx1 - tx0 + 1, h: ty1 - ty0 + 1 };
    if (b.h < 3 * lineH || b.w < 0.12 * W || b.w * b.h < 0.012 * W * H) continue;
    if (n / (b.w * b.h) < 0.02) continue;      // a thin rule or border
    boxes.push(b);
  }
  // Merge boxes that touch.
  for (let again = true; again;) {
    again = false;
    outer: for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.x <= b.x + b.w + cs && b.x <= a.x + a.w + cs && a.y <= b.y + b.h + cs && b.y <= a.y + a.h + cs) {
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
        boxes[i] = { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
        boxes.splice(j, 1); again = true; break outer;
      }
    }
  }
  return boxes.sort((a, b) => a.y - b.y);
}

/** OCR one page canvas -> { blocks: [{kind, y, lines|blob}], shot } */
async function analysePage(canvas, worker, opts) {
  const W = canvas.width, H = canvas.height;
  const g2d = canvas.getContext('2d', { willReadFrequently: true });
  const img = g2d.getImageData(0, 0, W, H);
  let gray = grayOf(img);
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i += 7) hist[gray[i]]++;
  let acc = 0, bg = 0; const half = gray.length / 14;
  for (; bg < 256; bg++) { acc += hist[bg]; if (acc >= half) break; }
  const dark = bg < 110;

  // OCR canvas: dark-on-light, and upscaled when the recording is small.
  const scale = H < 1400 ? 2 : 1;
  let src = canvas;
  if (dark) {
    for (let i = 0; i < gray.length; i++) gray[i] = 255 - gray[i];
    bg = 255 - bg;
    src = document.createElement('canvas'); src.width = W; src.height = H;
    const d = img.data;
    const inv = new ImageData(W, H);
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
      inv.data[j] = inv.data[j + 1] = inv.data[j + 2] = gray[i]; inv.data[j + 3] = 255;
    }
    src.getContext('2d').putImageData(inv, 0, 0);
    void d;
  }
  let ocrCanvas = src;
  if (scale > 1) {
    ocrCanvas = document.createElement('canvas'); ocrCanvas.width = W * scale; ocrCanvas.height = H * scale;
    const og = ocrCanvas.getContext('2d'); og.imageSmoothingQuality = 'high';
    og.drawImage(src, 0, 0, ocrCanvas.width, ocrCanvas.height);
  }

  const { data } = await worker.recognize(ocrCanvas, {}, { blocks: true, text: false });
  const paras = [];
  const words = [];
  for (const blk of data.blocks || []) for (const par of blk.paragraphs || []) {
    const p = [];
    for (const line of par.lines || []) {
      const l = [];
      for (const w of line.words || []) {
        const text = (w.text || '').trim();
        if (!text) continue;
        const b = w.bbox;
        const word = { text, conf: w.confidence, x: b.x0 / scale, y: b.y0 / scale,
                       w: (b.x1 - b.x0) / scale, h: (b.y1 - b.y0) / scale };
        l.push(word); words.push(word);
      }
      if (l.length) p.push(l);
    }
    if (p.length) paras.push(p);
  }

  const figures = opts.images ? findFigures(gray, W, H, bg, words) : [];
  const blocks = [];
  for (const f of figures) {
    const pad = 6;
    const x = Math.max(0, f.x - pad), y = Math.max(0, f.y - pad);
    const w = Math.min(W, f.x + f.w + pad) - x, h = Math.min(H, f.y + f.h + pad) - y;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
    blocks.push({ kind: 'image', y: f.y, blob: await toBlob(c, 'image/png') });
  }
  const inFigure = (w) => {
    const cx = w.x + w.w / 2, cy = w.y + w.h / 2;
    return figures.some((f) => cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h);
  };
  const keep = (w) => w.conf >= 30 && !inFigure(w);
  const bodyH = median(words.filter(keep).map((w) => w.h)) || 1;
  for (const p of paras) {
    const lines = [], heights = [];
    let top = Infinity;
    const sorted = p.map((l) => l.filter(keep)).filter((l) => l.length)
      .sort((a, b) => Math.min(...a.map((w) => w.y)) - Math.min(...b.map((w) => w.y)));
    for (const l of sorted) {
      l.sort((a, b) => a.x - b.x);
      lines.push(l.map((w) => w.text).join(' '));
      heights.push(Math.max(...l.map((w) => w.h)));
      top = Math.min(top, ...l.map((w) => w.y));
    }
    if (!lines.length) continue;
    const heading = lines.length <= 3 && median(heights) > 1.35 * bodyH && lines.join('').length < 120;
    blocks.push({ kind: heading ? 'heading' : 'text', y: top, lines });
  }
  blocks.sort((a, b) => a.y - b.y);
  const shot = opts.shots ? await toBlob(canvas, 'image/jpeg', 0.8) : null;
  return { blocks, shot };
}

// ------------------------------------------------- 4. clean-up and stitching

const TOKEN = String.raw`(?:page\s+\d+(?:\s+of\s+\d+)?|loc(?:ation)?\.?\s+\d+(?:\s+of\s+\d+)?|\d+\s*%|\d+\s+(?:min|mins|minute|minutes|hr|hrs|hour|hours)\b.*\bleft\b.*|learning\s+reading\s+speed.*|\d{1,2}:\d{2}(?:\s*[ap]m)?)`;
const CHROME = new RegExp(String.raw`^\W*${TOKEN}(?:[\s·•|\-–—]+${TOKEN})*\W*$`, 'i');
const SENT_END = /[.!?:;…]["'”’)\]]*$/;

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

function ratio(a, b) {              // 1 - normalised edit distance
  if (a === b) return 1;
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  if (Math.abs(n - m) > 0.2 * Math.max(n, m)) return 0;
  let prev = new Uint16Array(m + 1), cur = new Uint16Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const sub = prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      const v = prev[j] < cur[j - 1] ? prev[j] : cur[j - 1];
      cur[j] = sub < v + 1 ? sub : v + 1;
    }
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[m] / Math.max(n, m);
}
const similar = (a, b) => { a = norm(a); b = norm(b); return !!a && !!b && ratio(a, b) > 0.88; };
const pageLines = (blocks) => blocks.filter((b) => b.kind !== 'image').flatMap((b) => b.lines);

const CHROME_EDGE = /^\W*(?:page|loc(?:ation)?\.?)\s+\d+\s+of\s+\d+\W*|\W*(?:page|loc(?:ation)?\.?)\s+\d+\s+of\s+\d+\W*$/gi;

function stripChrome(blocks) {
  const out = blocks.filter((b) => {
    if (b.kind === 'image') return true;
    // whole-line chrome, then a footer that OCR glued onto a text line
    b.lines = b.lines.filter((l) => !CHROME.test(l))
      .map((l) => l.replace(CHROME_EDGE, '')).filter((l) => l.trim());
    return b.lines.length > 0;
  });
  // A "page" with no real word on it is noise (blank screen, recorder UI).
  if (!out.some((b) => b.kind === 'image') && !/\p{L}{3,}/u.test(pageLines(out).join(' '))) return [];
  return out;
}

function dropOverlap(prevLines, blocks) {
  const cur = pageLines(blocks);
  let best = 0;
  for (let n = Math.min(prevLines.length, cur.length); n > 0; n--) {
    const tail = prevLines.slice(-n);
    if (tail.every((l, i) => similar(l, cur[i]))) { best = n; break; }
  }
  if (!best) return blocks;
  const out = [];
  let todo = best;
  for (const b of blocks) {
    if (b.kind === 'image') { if (todo === 0) out.push(b); continue; }
    const take = Math.min(todo, b.lines.length);
    b.lines = b.lines.slice(take); todo -= take;
    if (b.lines.length) out.push(b);
  }
  return out;
}

function flow(lines) {
  let text = '';
  for (const l of lines) {
    if (/[A-Za-z]-$/.test(text) && /^[a-z]/.test(l)) text = text.slice(0, -1) + l;
    else text = (text + ' ' + l).trim();
  }
  return text;
}

const stamp = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;

/** raw: [{n, video, time, blocks, shot}] in reading order -> final outputs */
function assemble(raw, title) {
  const pages = [];
  let prevLines = [], dupes = 0;
  for (const r of raw) {
    let blocks = stripChrome(r.blocks);
    const lines = pageLines(blocks);
    const a = norm(prevLines.join(' ')), b = norm(lines.join(' '));
    if (a && b && ratio(a, b) > 0.93) { dupes++; continue; }   // same page captured twice
    if (!blocks.length) continue;
    blocks = dropOverlap(prevLines, blocks);
    prevLines = lines;
    pages.push({ ...r, blocks });
  }

  const out = [];
  const images = [];
  let open = -1;                    // index in out of a paragraph that stopped mid-sentence
  for (const p of pages) {
    const id = String(p.n).padStart(4, '0');
    out.push(`<!-- screen ${p.n} | ${p.video} @ ${stamp(p.time)} -->`);
    let k = 0;
    p.imageNames = [];
    for (const b of p.blocks) {
      if (b.kind === 'image') {
        const name = `screen_${id}_${++k}.png`;
        images.push({ name, blob: b.blob }); p.imageNames.push(name);
        out.push(`![Figure from screen ${p.n}](images/${name})`);
        continue;
      }
      const text = flow(b.lines);
      if (b.kind === 'heading') { out.push(`## ${text}`); open = -1; continue; }
      if (open >= 0 && /^[a-z]/.test(text)) {
        const prev = out[open];
        out[open] = /[A-Za-z]-$/.test(prev) ? prev.slice(0, -1) + text : prev + ' ' + text;
      } else { out.push(text); open = out.length - 1; }
      if (SENT_END.test(out[open])) open = -1;
    }
  }
  const md = `# ${title}\n\n` + out.join('\n\n') + '\n';
  const words = md.replace(/<!--.*?-->/g, '').split(/\s+/).filter(Boolean).length;
  const manifest = {
    title, screens: pages.length, images: images.length, duplicates_dropped: dupes, words,
    pages: pages.map((p) => ({
      screen: p.n, video: p.video, time: +p.time.toFixed(2),
      screenshot: p.shot ? `pages/screen_${String(p.n).padStart(4, '0')}.jpg` : null,
      images: p.imageNames, words: pageLines(p.blocks).join(' ').split(/\s+/).filter(Boolean).length,
    })),
  };
  const shots = pages.filter((p) => p.shot)
    .map((p) => ({ name: `screen_${String(p.n).padStart(4, '0')}.jpg`, blob: p.shot }));
  return { md, images, shots, manifest };
}

// -------------------------------------------------------------------- run

async function run() {
  stopRequested = false; result = null;
  $('start').disabled = true; $('pick').disabled = true;
  $('progress').hidden = false; $('s-done').hidden = true; $('log').textContent = '';
  const opts = {
    crop: getCrop(), speed: parseFloat($('speed').value),
    images: $('optImages').checked, shots: $('optShots').checked,
  };
  let wake = null;
  try { wake = await navigator.wakeLock?.request('screen'); } catch (e) { /* optional */ }

  log('Loading the text reader…');
  const base = new URL('vendor/', location.href).href;
  const nWorkers = (navigator.hardwareConcurrency || 2) >= 6 ? 2 : 1;
  const workers = [];
  for (let i = 0; i < nWorkers; i++) {
    workers.push(await Tesseract.createWorker('eng', 1, {
      workerPath: base + 'worker.min.js', corePath: base + 'core/', langPath: base + 'lang/', gzip: true,
    }));
  }

  const raw = [];                 // finished pages, by capture number
  const queue = [];               // captured, waiting for OCR
  let captured = 0, read = 0, scanning = true;
  let wakeConsumers = [], wakeRoom = [];
  const room = {
    full: () => queue.length >= MAX_QUEUE,
    wait: () => new Promise((res) => wakeRoom.push(res)),
  };
  const updateOcr = () => {
    $('ocrStat').textContent = `Read ${read} of ${captured} pages`;
    $('ocrBar').style.width = (captured ? (100 * read / captured) : 0) + '%';
  };

  const consumer = async (worker) => {
    for (;;) {
      if (!queue.length) {
        if (!scanning) return;
        await new Promise((res) => wakeConsumers.push(res));
        continue;
      }
      const job = queue.shift();
      if (!room.full()) { wakeRoom.splice(0).forEach((f) => f()); }
      try {
        const { blocks, shot } = await analysePage(job.canvas, worker, opts);
        raw.push({ n: job.n, video: job.video, time: job.time, blocks, shot });
      } catch (err) { log(`Page ${job.n} could not be read: ${err.message || err}`); }
      job.canvas.width = job.canvas.height = 0;   // free memory promptly
      read++; updateOcr();
    }
  };
  const consumers = workers.map(consumer);

  try {
    for (let i = 0; i < files.length && !stopRequested; i++) {
      const f = files[i];
      log(`Scanning ${f.name}…`);
      const n = await scanVideo(f, opts, (canvas, time) => {
        queue.push({ n: ++captured, video: f.name, time, canvas });
        wakeConsumers.splice(0).forEach((fn) => fn());
        updateOcr();
      }, (frac) => {
        $('scanStat').textContent = `Scanning video ${i + 1} of ${files.length} · ${captured} pages found`;
        $('scanBar').style.width = (100 * (i + frac) / files.length) + '%';
      }, room);
      log(`  ${n.pages} pages found (${n.samples} checks)`);
    }
    scanning = false;
    wakeConsumers.splice(0).forEach((fn) => fn());
    $('scanStat').textContent = `Scan ${stopRequested ? 'stopped' : 'finished'} · ${captured} pages found`;
    if (!stopRequested) $('scanBar').style.width = '100%';
    await Promise.all(consumers);

    raw.sort((a, b) => a.n - b.n);
    if (!raw.length) throw new Error('No pages were found. Is this a recording of still pages?');
    result = assemble(raw, $('title').value.trim() || 'Book');
    result.title = $('title').value.trim() || 'Book';
    showResult();
    log('Done.');
  } catch (err) {
    scanning = false; queue.length = 0;
    wakeConsumers.splice(0).forEach((fn) => fn());
    const el = document.createElement('div'); el.className = 'err';
    el.textContent = 'Something went wrong: ' + (err.message || err);
    $('log').appendChild(el);
  } finally {
    for (const w of workers) w.terminate();
    try { wake?.release(); } catch (e) { /* ignore */ }
    $('progress').hidden = true;
    $('start').disabled = false; $('pick').disabled = false;
  }
}

function showResult() {
  const m = result.manifest;
  $('nScreens').textContent = m.screens;
  $('nWords').textContent = m.words.toLocaleString();
  $('nImages').textContent = m.images;
  $('preview').value = result.md.length > 20000 ? result.md.slice(0, 20000) + '\n\n… (preview cut; download for the full text)' : result.md;
  $('s-done').hidden = false;
  const mdFile = new File([result.md], 'book.md', { type: 'text/markdown' });
  $('share').hidden = !(navigator.canShare && navigator.canShare({ files: [mdFile] }));
  $('s-done').scrollIntoView({ behavior: 'smooth' });
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const slug = () => (result.title || 'book').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'book';

$('start').addEventListener('click', run);
$('stop').addEventListener('click', () => { stopRequested = true; log('Stopping after the pages already captured…'); });
$('dlMd').addEventListener('click', () => download(new Blob([result.md], { type: 'text/markdown' }), 'book.md'));
$('dlZip').addEventListener('click', async () => {
  const btn = $('dlZip'); btn.disabled = true; const label = btn.textContent; btn.textContent = 'Building zip…';
  try {
    const zip = new JSZip();
    zip.file('book.md', result.md);
    zip.file('manifest.json', JSON.stringify(result.manifest, null, 2));
    for (const i of result.images) zip.file('images/' + i.name, i.blob);
    for (const s of result.shots) zip.file('pages/' + s.name, s.blob);
    download(await zip.generateAsync({ type: 'blob', compression: 'STORE' }), slug() + '.zip');
  } finally { btn.disabled = false; btn.textContent = label; }
});
$('share').addEventListener('click', () => {
  navigator.share({ files: [new File([result.md], 'book.md', { type: 'text/markdown' })], title: result.title }).catch(() => {});
});

window.videobook = { get result() { return result; } };   // for automated tests
