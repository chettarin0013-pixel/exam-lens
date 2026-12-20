'use strict';
const $ = id => document.getElementById(id);
const S = {
  db: null, matcher: null, worker: null, busy: false, locked: false,
  prevSmall: null, stableSince: 0, lastOcrSmall: null, lastTry: 0,
  current: null, settings: Object.assign({ threshold: 45, subject: '' }, JSON.parse(localStorage.getItem('settings') || '{}')),
  log: JSON.parse(localStorage.getItem('researchLog') || '[]'),
};
const MOTION = 7;          // mean pixel diff that counts as movement
const CHANGE = 9;          // diff from last read frame that counts as a new page/question
const STABLE_MS = 700;     // how long the frame must be still before reading
const RETRY_MS = 4000;     // re-read a still frame that did not match

function setStatus(t) { $('status').textContent = t; }
function setDot(cls, busy) {
  $('dot').className = 'dot ' + (cls || '') + (busy ? ' busy' : '');
  $('guide').className = cls || '';
}
function saveSettings() { localStorage.setItem('settings', JSON.stringify(S.settings)); }

// ---------- start-up: everything is automatic ----------
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  startCamera();
  keepAwake();
  setStatus('กำลังโหลดฐานข้อมูล…');
  S.db = await (await fetch('data/db.json')).json();
  S.matcher = new ExamMatcher.Matcher(S.db);
  fillSubjects();
  setStatus('กำลังโหลดตัวอ่านภาษาไทย…');
  S.worker = await Tesseract.createWorker(['tha', 'eng'], 1, {
    workerPath: 'vendor/worker.min.js', corePath: 'vendor/core', langPath: 'lang', gzip: true,
    workerBlobURL: false,
  });
  await S.worker.setParameters({ tessedit_pageseg_mode: '3', preserve_interword_spaces: '1' });
  $('title').textContent = `พร้อมใช้งาน · ${S.db.length.toLocaleString()} ข้อ`;
  setStatus('หันกล้องไปที่ข้อสอบ');
  loop();
}

async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    const v = $('video');
    v.srcObject = stream;
    v.onloadedmetadata = () => { $('camWrap').style.aspectRatio = v.videoWidth + ' / ' + v.videoHeight; };
    await v.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (caps.focusMode && caps.focusMode.includes('continuous'))
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  } catch (e) {
    setDot('bad');
    setStatus('เปิดกล้องไม่ได้: ' + e.message + ' — โปรดอนุญาตการใช้กล้องแล้วเปิดแอปใหม่');
  }
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator) {
      await navigator.wakeLock.request('screen');
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') navigator.wakeLock.request('screen').catch(() => {});
      });
    }
  } catch (e) { /* not critical */ }
}

// ---------- frame watching ----------
function smallFrame() {
  const v = $('video');
  if (!v.videoWidth) return null;
  const c = $('small'), ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, 0, 0, c.width, c.height);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const g = new Uint8Array(c.width * c.height);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return g;
}
function diff(a, b) {
  if (!a || !b) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

function loop() {
  const now = performance.now();
  const g = smallFrame();
  if (g) {
    const motion = diff(g, S.prevSmall);
    S.prevSmall = g;
    if (motion > MOTION) {
      S.stableSince = now;
      if (!S.busy) setStatus('กำลังขยับ… ถือนิ่ง ๆ');
    } else if (!S.busy && !S.locked && now - S.stableSince > STABLE_MS) {
      const changed = diff(g, S.lastOcrSmall) > CHANGE;
      const retry = !S.current && now - S.lastTry > RETRY_MS;
      if (changed || retry) readFrame(g);
    }
  }
  setTimeout(loop, 250);
}

// crop the part of the video that is inside the on-screen guide box
function guideCrop() {
  const v = $('video'), el = $('camWrap').getBoundingClientRect(), gr = $('guide').getBoundingClientRect();
  const vw = v.videoWidth, vh = v.videoHeight;
  const scale = Math.max(el.width / vw, el.height / vh);          // object-fit: cover
  const ox = (vw * scale - el.width) / 2, oy = (vh * scale - el.height) / 2;
  const sx = (gr.left - el.left + ox) / scale, sy = (gr.top - el.top + oy) / scale;
  return { sx, sy, sw: gr.width / scale, sh: gr.height / scale };
}

async function readFrame(g) {
  S.busy = true; S.lastOcrSmall = g; S.lastTry = performance.now();
  setDot(S.current ? 'ok' : '', true);
  setStatus('กำลังอ่านข้อความ…');
  const t0 = performance.now();
  try {
    const { sx, sy, sw, sh } = guideCrop();
    const c = $('big'), scale = Math.min(2, 1800 / sw);
    c.width = Math.round(sw * scale); c.height = Math.round(sh * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.filter = 'grayscale(1) contrast(1.4)';
    ctx.drawImage($('video'), sx, sy, sw, sh, 0, 0, c.width, c.height);
    const { data } = await S.worker.recognize(c, {}, { text: true, blocks: true });
    const lines = [];
    (data.blocks || []).forEach(b => (b.paragraphs || []).forEach(p => (p.lines || []).forEach(l =>
      lines.push({ text: l.text, y: (l.bbox.y0 + l.bbox.y1) / 2 / c.height }))));
    $('ocrText').textContent = data.text;
    const ms = Math.round(performance.now() - t0);
    const cands = S.matcher.match({ text: data.text, lines }, { subject: S.settings.subject });
    decide(cands, ms, data.text);
  } catch (e) {
    setStatus('อ่านภาพไม่สำเร็จ: ' + e.message);
  } finally {
    S.busy = false;
  }
}

function decide(cands, ms, text) {
  const th = S.settings.threshold / 100;
  const best = cands[0];
  // same wording, different figure (common in drawing questions): text alone cannot decide
  const twins = best ? cands.filter(c => c !== best && best.confidence - c.confidence < 0.03 &&
    ExamMatcher.norm(c.q.question) === ExamMatcher.norm(best.q.question)) : [];
  if (best && best.confidence >= th) {
    show(best.q, best.confidence);
    showCands(cands.slice(1, 4));
    setDot(twins.length ? 'warn' : 'ok');
    setStatus(twins.length
      ? `⚠ มี ${twins.length + 1} ข้อที่โจทย์เหมือนกันแต่รูปต่างกัน — เทียบรูปให้ตรง หรือแตะเลือกข้อด้านล่าง`
      : `จับคู่ได้ใน ${(ms / 1000).toFixed(1)} วินาที`);
    $('note').hidden = !twins.length && !best.q.note;
    if (twins.length) $('note').textContent = `⚠ มีข้อที่โจทย์เหมือนกันแต่รูปต่างกัน (${[best, ...twins].map(c => 'ข้อ ' + c.q.no).join(', ')}) — โปรดเทียบรูปกับข้อสอบ`;
    addLog({ subject: best.q.subject, no: best.q.no, confidence: best.confidence, ms, manual: false, chars: text.length });
  } else if (best && best.confidence >= th * 0.6) {
    // not sure: keep current question, offer candidates
    showCands(cands.slice(0, 4));
    setDot('warn');
    setStatus('ไม่แน่ใจ — แตะเลือกข้อด้านล่าง หรือขยับให้ข้อชัดขึ้น');
    addLog({ subject: best.q.subject, no: best.q.no, confidence: best.confidence, ms, manual: false, chars: text.length, uncertain: true });
  } else {
    if (!S.current) setDot('bad');
    setStatus(text.trim().length < 15 ? 'ยังไม่เห็นข้อความ — ขยับกล้องให้ใกล้ขึ้น' : 'ไม่พบข้อนี้ในฐานข้อมูล');
    addLog({ subject: '', no: '', confidence: best ? best.confidence : 0, ms, manual: false, chars: text.length, notFound: true });
  }
}

// ---------- display ----------
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function show(q, conf) {
  S.current = q;
  $('empty').hidden = true; $('card').hidden = false;
  $('title').textContent = `${q.subject} · ข้อ ${q.no}`;
  $('conf').textContent = conf != null ? Math.round(conf * 100) + '%' : 'เลือกเอง';
  $('meta').textContent = `${q.subject} · ${q.topic} · ข้อที่ ${q.no}`;
  $('note').hidden = !q.note; $('note').textContent = q.note ? '⚠ ' + q.note : '';
  const ansText = q.choices[String(q.answer)];
  $('answer').textContent = `เฉลย: ข้อ ${q.answer}` + (ansText ? ` — ${ansText}` : '');
  $('qtext').textContent = q.question || '(โจทย์เป็นรูปภาพ — ดูภาพต้นฉบับด้านล่าง)';
  $('choices').innerHTML = Object.entries(q.choices).map(([k, v]) =>
    `<li value="${k}" class="${k == q.answer ? 'correct' : ''}">${esc(v || '(รูปภาพ)')}</li>`).join('');
  $('qimg').src = q.image;
  $('main').scrollTop = 0;
}
function showCands(list) {
  $('cands').innerHTML = '';
  for (const c of list) {
    const b = document.createElement('button');
    b.innerHTML = `${esc(c.q.subject)} ข้อ ${c.q.no} <small>(${Math.round(c.confidence * 100)}%)</small><br><small>${esc((c.q.question || '(รูปภาพ)').slice(0, 60))}</small>`;
    b.onclick = () => {
      show(c.q, null); setDot('ok');
      addLog({ subject: c.q.subject, no: c.q.no, confidence: c.confidence, ms: 0, manual: true, chars: 0 });
    };
    $('cands').appendChild(b);
  }
}

// ---------- research log ----------
function addLog(e) {
  e.time = new Date().toISOString();
  S.log.push(e);
  if (S.log.length > 20000) S.log.shift();
  localStorage.setItem('researchLog', JSON.stringify(S.log));
}
function exportCsv() {
  const cols = ['time', 'subject', 'no', 'confidence', 'ms', 'manual', 'uncertain', 'notFound', 'chars'];
  const rows = [cols.join(',')].concat(S.log.map(e => cols.map(k => {
    const v = e[k] == null ? '' : e[k];
    return /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v;
  }).join(',')));
  const blob = new Blob(['\ufeff' + rows.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `exam-lens-log-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

// ---------- settings ----------
function fillSubjects() {
  const sel = $('subjectSel');
  [...new Set(S.db.map(q => q.subject))].forEach(s => sel.add(new Option(s, s)));
  sel.value = S.settings.subject;
}
$('setBtn').onclick = () => {
  $('th').value = S.settings.threshold; $('thVal').textContent = S.settings.threshold + '%';
  $('logInfo').textContent = `บันทึกไว้ ${S.log.length} รายการ`;
  $('settings').showModal();
};
$('closeSet').onclick = () => $('settings').close();
$('th').oninput = e => { S.settings.threshold = +e.target.value; $('thVal').textContent = e.target.value + '%'; saveSettings(); };
$('subjectSel').onchange = e => { S.settings.subject = e.target.value; saveSettings(); };
$('exportBtn').onclick = exportCsv;
$('clearBtn').onclick = () => { if (confirm('ล้างบันทึกทั้งหมด?')) { S.log = []; localStorage.removeItem('researchLog'); $('logInfo').textContent = 'ล้างแล้ว'; } };
$('lockBtn').onclick = () => {
  S.locked = !S.locked;
  $('lockBtn').classList.toggle('on', S.locked);
  $('lockBtn').textContent = S.locked ? '🔒' : '🔓';
  setStatus(S.locked ? 'ล็อกข้อไว้ — แตะ 🔒 เพื่อปลดล็อก' : 'ปลดล็อกแล้ว');
  if (!S.locked) S.lastOcrSmall = null;
};

boot().catch(e => { setDot('bad'); setStatus('เริ่มระบบไม่สำเร็จ: ' + e.message); });
