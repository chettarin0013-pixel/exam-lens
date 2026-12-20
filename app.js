'use strict';
const $ = id => document.getElementById(id);
const S = {
  db: null, matcher: null, worker: null, busy: false, locked: false,
  prevSmall: null, stableSince: 0, lastOcrSmall: null, lastTry: 0,
  current: null, aiCooldownUntil: 0, aiMatcher: null,
  aiDb: JSON.parse(localStorage.getItem('aiAnswers') || '[]'),
  settings: Object.assign({ threshold: 45, subject: '', aiOn: true, webSearch: true, aiModel: 'gemini-3.8-flash' }, JSON.parse(localStorage.getItem('settings') || '{}')),
  log: JSON.parse(localStorage.getItem('researchLog') || '[]'),
};
const MOTION = 7;          // mean pixel diff that counts as movement
const CHANGE = 9;          // diff from last read frame that counts as a new page/question
const STABLE_MS = 700;     // how long the frame must be still before reading
const RETRY_MS = 4000;     // re-read a still frame that did not match
const RECHECK_MS = 2500;   // re-read a still frame even when matched (catches a page change with no camera move)
const PIX_CHANGE = 0.006;  // share of guide-area pixels that changed clearly = new content (e.g. next question on a screen)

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
  S.byText = new Map();
  for (const q of S.db) {
    if (!q.question) continue;
    const k = q.subject + '|' + ExamMatcher.norm(q.question);
    if (!S.byText.has(k)) S.byText.set(k, []);
    S.byText.get(k).push(q);
  }
  fillSubjects();
  rebuildAiMatcher();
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
// sharper grayscale of just the guide area: small text changes show up here but not in the 96x72 frame
function guideFrame() {
  const v = $('video'); if (!v.videoWidth) return null;
  const { sx, sy, sw, sh } = guideCrop();
  const w = 240, h = Math.max(20, Math.round(240 * sh / sw));
  const c = S.gcan || (S.gcan = document.createElement('canvas'));
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, sx, sy, sw, sh, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return g;
}
function pixChange(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 40) n++;
  return n / a.length;
}
// rough text similarity 0..1 (shared trigrams), to tell "same question read again" from a new one
function textSim(a, b) {
  const na = ExamMatcher.norm(a), nb = ExamMatcher.norm(b);
  if (na.length < 12 || nb.length < 12) return na === nb ? 1 : 0;
  const ga = ExamMatcher.grams(na), gb = ExamMatcher.grams(nb);
  let k = 0; ga.forEach(x => { if (gb.has(x)) k++; });
  return k / Math.min(ga.size, gb.size);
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
      const gf = guideFrame();
      const changed = diff(g, S.lastOcrSmall) > CHANGE || pixChange(gf, S.lastGuide) > PIX_CHANGE;
      const retry = !S.current && now - S.lastTry > RETRY_MS;
      const recheck = S.current && now - S.lastTry > RECHECK_MS;
      if (changed || retry || recheck) readFrame(g, gf, !changed && !retry);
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

// colour JPEG of the WHOLE camera frame, sent to AI only when needed.
// The guide area is outlined in orange, so AI knows which question is wanted but can still
// read the parts of it that fall outside the box (no need to move the camera).
function photoFor(sx, sy, sw, sh) {
  const v = $('video'), vw = v.videoWidth, vh = v.videoHeight;
  const c = document.createElement('canvas'), k = Math.min(1, 1600 / Math.max(vw, vh));
  c.width = Math.round(vw * k); c.height = Math.round(vh * k);
  const x = c.getContext('2d');
  x.drawImage(v, 0, 0, c.width, c.height);
  x.strokeStyle = '#f97316'; x.lineWidth = Math.max(3, c.width / 300);
  x.strokeRect(sx * k, sy * k, sw * k, sh * k);
  return c.toDataURL('image/jpeg', 0.85);
}

async function readFrame(g, gf, quiet) {
  S.busy = true; S.lastOcrSmall = g; S.lastGuide = gf; S.lastTry = performance.now();
  if (!quiet) { setDot(S.current ? 'ok' : '', true); setStatus('กำลังอ่านข้อความ…'); }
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
    // same question as on screen (background re-check, or the AI answer's own page): leave it alone
    const cur = S.current, best = cands[0];
    const otherInDb = best && best.q !== cur && best.confidence >= S.settings.threshold / 100;
    const same = cur && S.currentText != null && textSim(data.text, S.currentText) >= 0.6;
    if (same && !otherInDb && (quiet || cur.source === 'ai')) return;
    if (quiet && cur && data.text.trim().length < 15) return;   // blur / glare on a re-check: keep showing
    if (best && best.q === cur && best.confidence >= S.settings.threshold / 100) {
      S.currentText = data.text; if (!quiet) { setDot('ok'); setStatus('ยังเป็นข้อเดิม'); } return;
    }
    S.readText = data.text;
    await decide(cands, ms, data.text, photoFor(sx, sy, sw, sh));
  } catch (e) {
    setStatus('อ่านภาพไม่สำเร็จ: ' + e.message);
  } finally {
    S.busy = false;
  }
}

const AI_COOLDOWN_MS = 20000;
function aiReady() { return !aiWhyNot(); }
// why AI cannot be used right now ('' = ready), shown to the user instead of a vague message
function aiWhyNot() {
  if (!S.settings.aiOn) return 'โหมด AI ปิดอยู่ (เปิดได้ในเมนู ⚙)';
  if (!localStorage.getItem('aiKey')) return 'ยังไม่ได้ใส่ API key (เมนู ⚙)';
  if (!window.ExamAI) return 'โมดูล AI โหลดไม่สำเร็จ — ปิดแล้วเปิดแอปใหม่';
  if (!navigator.onLine) return 'ไม่มีอินเทอร์เน็ต';
  const wait = Math.ceil((S.aiCooldownUntil - Date.now()) / 1000);
  if (wait > 0) return `AI พักชั่วคราว ${wait} วินาที เพราะครั้งก่อนผิดพลาด: ${S.aiLastError || ''}`;
  return '';
}
function aiArgs() { return { key: localStorage.getItem('aiKey'), model: S.settings.aiModel || 'gemini-3.8-flash' }; }
function aiFailed(r) {
  S.aiCooldownUntil = Date.now() + (r.code === 'quota' ? 60000 : r.code === 'busy' ? 8000 : AI_COOLDOWN_MS);
  // the answer on screen belongs to the previous question: grey it out and keep retrying this one
  markStale();
  S.aiLastError = r.message;
  setStatus('🤖 ' + r.message);
  setDot(S.current ? 'warn' : 'bad');
}
async function imageAsDataUrl(src) {
  const blob = await (await fetch(src)).blob();
  return new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
}

async function decide(cands, ms, text, photo) {
  const th = S.settings.threshold / 100;
  const best = cands[0];
  const base = { ms, chars: text.length, manual: false };
  // same wording, different figure (common in drawing questions): text alone cannot decide
  // (there can be ~20 of them, more than the matcher's top list, so look them up by text)
  let twins = [];
  if (best && best.q.question) {
    const same = S.byText.get(best.q.subject + '|' + ExamMatcher.norm(best.q.question)) || [];
    // only matters if the look-alikes have a different answer
    const differs = same.some(q => q !== best.q && (q.answer !== best.q.answer || JSON.stringify(q.choices) !== JSON.stringify(best.q.choices)));
    if (differs) twins = same.filter(q => q !== best.q).map(q => ({ q, idx: -1, confidence: best.confidence }));
  }

  // 1) clear match in the database
  if (best && best.confidence >= th && !twins.length) {
    show(best.q, best.confidence);
    showCands(cands.slice(1, 4));
    setDot('ok');
    setStatus(`จับคู่ได้ใน ${(ms / 1000).toFixed(1)} วินาที`);
    addLog({ ...base, source: 'db', subject: best.q.subject, no: best.q.no, confidence: best.confidence });
    return;
  }

  // 2) several look-alike questions, or not sure: let AI compare the photo with the candidates
  if (best && (twins.length || best.confidence >= th * 0.6)) {
    const pool = twins.length ? [best, ...twins].slice(0, 24) : cands.slice(0, 4);
    if (aiReady()) {
      setDot('warn', true); setStatus('🤖 AI กำลังเทียบภาพกับข้อที่ใกล้เคียง…'); markStale();
      const t0 = performance.now();
      const candidates = await Promise.all(pool.map(async c => ({
        id: c.q.id, question: c.q.question, choices: c.q.choices,
        imageData: await imageAsDataUrl(c.q.image).catch(() => null) })));
      const r = await ExamAI.pick({ ...aiArgs(), image: photo, candidates });
      const aiMs = Math.round(performance.now() - t0);
      if (r.ok) {
        const hit = pool.find(c => c.q.id === r.choice || c.q.id.endsWith('-' + r.choice));
        if (hit) {
          show(hit.q, hit.confidence, '🤖 AI ยืนยันจากการเทียบภาพ: ' + r.reason);
          showCands(pool.filter(c => c !== hit).slice(0, 3));
          setDot('ok'); setStatus(`AI เลือกข้อที่ตรงแล้ว (${(aiMs / 1000).toFixed(1)} วินาที · ${ExamAI.lastModelUsed})`);
          addLog({ ...base, source: 'ai-pick', subject: hit.q.subject, no: hit.q.no, confidence: hit.confidence, aiMs });
          return;
        }
        // AI says none of them: fall through to solving
      } else { aiFailed(r); }
    }
    if (!aiReady()) {
      // no AI: best guess + candidates, as before
      if (best.confidence >= th) {
        show(best.q, best.confidence, twins.length ? `⚠ มี ${pool.length} ข้อที่โจทย์เหมือนกันแต่รูปต่างกัน — โปรดเทียบรูปกับข้อสอบ หรือแตะเลือกข้อที่ตรงทางซ้าย` : '');
        showCands(twins.length ? pool.slice(1, 12) : cands.slice(1, 4));
      } else showCands(cands.slice(0, 4));
      setDot('warn');
      if (!S.aiCooldownUntil || Date.now() > S.aiCooldownUntil)
        setStatus(twins.length ? '⚠ มีหลายข้อที่โจทย์เหมือนกัน — เทียบรูป หรือแตะเลือกข้อด้านล่าง' : 'ไม่แน่ใจ — แตะเลือกข้อด้านล่าง หรือขยับให้ข้อชัดขึ้น');
      addLog({ ...base, source: 'db', subject: best.q.subject, no: best.q.no, confidence: best.confidence, uncertain: true });
      return;
    }
  }

  // 3) not in the database
  // little or no readable text (question cut off, blurry, or a figure): let AI look at the photo
  // instead of asking the user to move - but only once per view if AI saw no question there
  if (text.trim().length < 15) {
    const sameView = S.aiNoQuestionView && diff(S.lastOcrSmall, S.aiNoQuestionView) <= CHANGE;
    if (!aiReady() || sameView) {
      if (!S.current) setDot('bad');
      setStatus(sameView ? 'ไม่เห็นโจทย์ในภาพ — หันกล้องไปที่ข้อสอบ' : 'อ่านข้อความไม่ได้ — ' + (aiWhyNot() || 'ขยับกล้องให้ใกล้ขึ้น'));
      return;
    }
  }
  // 3a) answered by AI before?
  if (S.aiMatcher) {
    const prev = S.aiMatcher.match({ text })[0];
    if (prev && prev.confidence >= th) {
      showAi(prev.q, 'ใช้คำตอบจาก AI ที่บันทึกไว้แล้ว');
      addLog({ ...base, source: 'ai-cache', subject: 'AI', no: prev.q.id, confidence: prev.confidence });
      return;
    }
  }
  // 3b) ask AI to solve it
  if (aiReady()) {
    setDot('warn', true); setStatus('🤖 ไม่พบในฐานข้อมูล — AI กำลังวิเคราะห์โจทย์…'); markStale();
    const t0 = performance.now();
    const r = await ExamAI.solve({ ...aiArgs(), image: photo, ocrText: text, webSearch: S.settings.webSearch });
    const aiMs = Math.round(performance.now() - t0);
    if (r.ok && r.noQuestion) {
      S.aiNoQuestionView = S.lastOcrSmall;
      if (!S.current) setDot('bad');
      setStatus('🤖 AI ไม่เห็นโจทย์ในภาพ — หันกล้องไปที่ข้อสอบ');
      return;
    }
    S.aiNoQuestionView = null;
    if (r.ok && (r.answer || r.raw)) {
      const entry = saveAiAnswer(r, text);
      showAi(entry, `AI ตอบใน ${(aiMs / 1000).toFixed(1)} วินาที · ${ExamAI.lastModelUsed}`);
      addLog({ ...base, source: 'ai-solve', subject: 'AI', no: entry.id, confidence: 0, aiMs });
      return;
    }
    if (!r.ok) aiFailed(r);
    else { setStatus('🤖 AI ตอบกลับมาว่างเปล่า — ลองขยับให้โจทย์ชัดขึ้น'); }
    return;
  }
  if (!S.current) setDot('bad');
  setStatus('ไม่พบข้อนี้ในฐานข้อมูล — ' + aiWhyNot());
  addLog({ ...base, source: 'db', subject: '', no: '', confidence: best ? best.confidence : 0, notFound: true });
}

// ---------- AI answers kept on this tablet ----------
function rebuildAiMatcher() {
  S.aiMatcher = S.aiDb.length ? new ExamMatcher.Matcher(S.aiDb) : null;
}
function saveAiAnswer(r, ocrText) {
  const choices = {};
  (r.choices || '').split('|').map(x => x.trim()).filter(Boolean).forEach((c, i) => { choices[String(i + 1)] = c; });
  const entry = {
    id: 'ai-' + Date.now(), source: 'ai', subject: 'คำตอบจาก AI', topic: '', no: 'AI',
    question: r.question || ocrText.slice(0, 300), choices, answerText: r.answer || '(ดูคำอธิบาย)',
    reasoning: r.reasoning || (r.answer ? '' : r.raw), aiConfidence: r.confidence, sources: r.sources || [],
    time: new Date().toISOString(), review: null,
  };
  S.aiDb.push(entry);
  localStorage.setItem('aiAnswers', JSON.stringify(S.aiDb));
  rebuildAiMatcher();
  return entry;
}

// ---------- display ----------
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function show(q, conf, extraNote) {
  S.current = q; S.currentText = S.readText;
  $('empty').hidden = true; $('card').hidden = false;
  $('card').className = 'db'; $('aiBox').hidden = true;
  $('title').textContent = `${q.subject} · ข้อ ${q.no}`;
  $('conf').textContent = conf != null ? Math.round(conf * 100) + '%' : 'เลือกเอง';
  $('meta').textContent = `${q.subject} · ${q.topic} · ข้อที่ ${q.no}`;
  const notes = [q.note ? '⚠ ' + q.note : '', extraNote || ''].filter(Boolean);
  $('note').hidden = !notes.length; $('note').textContent = notes.join('\n');
  const ansText = q.choices[String(q.answer)];
  $('answer').textContent = q.answer == null ? 'ต้นฉบับไม่ได้ระบุเฉลยข้อนี้' : `เฉลย: ข้อ ${q.answer}` + (ansText ? ` — ${ansText}` : '');
  $('qtext').textContent = q.question || '(โจทย์เป็นรูปภาพ — ดูภาพต้นฉบับด้านล่าง)';
  $('choices').innerHTML = Object.entries(q.choices).map(([k, v]) =>
    `<li value="${k}" class="${k == q.answer ? 'correct' : ''}">${esc(v || '(รูปภาพ)')}</li>`).join('');
  $('qimg').src = q.image; $('qimg').hidden = false;
  $('main').scrollTop = 0;
}
function showCands(list) {
  $('cands').innerHTML = '';
  $('candsBox').hidden = !list.length;
  for (const c of list) {
    const b = document.createElement('button');
    b.innerHTML = `${esc(c.q.subject)} ข้อ ${c.q.no} <small>(${Math.round(c.confidence * 100)}%)</small><br><small>${esc((c.q.question || '(รูปภาพ)').slice(0, 60))}</small>`;
    b.onclick = () => {
      show(c.q, null); setDot('ok');
      addLog({ source: 'manual', subject: c.q.subject, no: c.q.no, confidence: c.confidence, ms: 0, manual: true, chars: 0 });
    };
    $('cands').appendChild(b);
  }
}

// a new question is in view but its answer is not ready: don't leave the old answer looking current
function markStale() {
  if (!S.current || $('card').hidden) return;
  S.current = null;
  $('card').classList.add('stale');
  $('title').textContent = '⏳ กำลังหาคำตอบข้อใหม่… (ที่เห็นด้านขวาคือข้อก่อนหน้า)';
  $('conf').textContent = '';
}

function showAi(e, status) {
  S.current = e; S.currentText = S.readText;
  $('empty').hidden = true; $('card').hidden = false;
  $('card').className = 'ai'; $('aiBox').hidden = false;
  $('title').textContent = '🤖 คำตอบจาก AI (ไม่พบในฐานข้อมูล)';
  $('conf').textContent = e.aiConfidence ? 'AI มั่นใจ: ' + e.aiConfidence : '';
  $('meta').textContent = `คำตอบจาก AI · ${new Date(e.time).toLocaleString('th-TH')}`;
  $('note').hidden = false;
  $('note').textContent = '⚠ คำตอบนี้มาจาก AI ไม่ใช่เฉลยจากฐานข้อมูล — อาจผิดได้ โปรดตรวจสอบ';
  $('answer').textContent = 'คำตอบ (AI): ' + e.answerText;
  $('qtext').textContent = e.question;
  $('choices').innerHTML = Object.entries(e.choices).map(([k, v]) => `<li value="${k}">${esc(v)}</li>`).join('');
  $('aiReason').textContent = e.reasoning || '';
  $('aiSources').innerHTML = e.sources.length ? 'แหล่งอ้างอิง: ' + e.sources.map(x =>
    `<a href="${esc(x.uri)}" target="_blank" rel="noopener">${esc(x.title)}</a>`).join(' · ') : '';
  $('aiReview').textContent = e.review === true ? 'คุณตรวจแล้ว: ถูก ✓' : e.review === false ? 'คุณตรวจแล้ว: ผิด ✗' : '';
  $('qimg').removeAttribute('src'); $('qimg').hidden = true; showCands([]);
  $('main').scrollTop = 0;
  setDot('warn');
  if (status) setStatus(status);
}
function reviewAi(ok) {
  const e = S.current;
  if (!e || e.source !== 'ai') return;
  e.review = ok;
  localStorage.setItem('aiAnswers', JSON.stringify(S.aiDb));
  addLog({ source: 'review', subject: 'AI', no: e.id, manual: true, review: ok ? 'correct' : 'wrong' });
  $('aiReview').textContent = ok ? 'คุณตรวจแล้ว: ถูก ✓' : 'คุณตรวจแล้ว: ผิด ✗';
}
$('okBtn').onclick = () => reviewAi(true);
$('badBtn').onclick = () => reviewAi(false);

// ---------- research log ----------
function addLog(e) {
  e.time = new Date().toISOString();
  S.log.push(e);
  if (S.log.length > 20000) S.log.shift();
  localStorage.setItem('researchLog', JSON.stringify(S.log));
}
function exportCsv() {
  const cols = ['time', 'source', 'subject', 'no', 'confidence', 'ms', 'aiMs', 'manual', 'uncertain', 'notFound', 'review', 'chars'];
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
  $('logInfo').textContent = `บันทึกไว้ ${S.log.length} รายการ · คำตอบจาก AI ${S.aiDb.length} ข้อ`;
  $('aiKey').value = localStorage.getItem('aiKey') || '';
  $('aiOn').checked = S.settings.aiOn; $('webSearch').checked = S.settings.webSearch;
  $('aiModel').value = S.settings.aiModel;
  $('settings').showModal();
};
$('closeSet').onclick = () => $('settings').close();
$('th').oninput = e => { S.settings.threshold = +e.target.value; $('thVal').textContent = e.target.value + '%'; saveSettings(); };
$('subjectSel').onchange = e => { S.settings.subject = e.target.value; saveSettings(); };
$('exportBtn').onclick = exportCsv;
$('aiKey').onchange = e => { const v = String(e.target.value).replace(/[^\x21-\x7E]/g, ''); e.target.value = v; v ? localStorage.setItem('aiKey', v) : localStorage.removeItem('aiKey'); S.aiCooldownUntil = 0; S.aiLastError = ''; };
$('aiOn').onchange = e => { S.settings.aiOn = e.target.checked; saveSettings(); };
$('webSearch').onchange = e => { S.settings.webSearch = e.target.checked; saveSettings(); };
$('aiModel').onchange = e => { S.settings.aiModel = e.target.value.trim() || 'gemini-3.8-flash'; saveSettings(); };
$('aiTestBtn').onclick = async () => {
  const box = $('aiTestOut');
  const key = $('aiKey').value;
  if (!key) { box.textContent = 'ยังไม่ได้ใส่ key'; return; }
  if (!window.ExamAI) { box.textContent = 'โมดูล AI ยังโหลดไม่เสร็จ ลองใหม่อีกครั้ง'; return; }
  box.textContent = 'กำลังทดสอบ…';
  const r = await ExamAI.test({ key, model: $('aiModel').value.trim() || 'gemini-3.8-flash' });
  const lines = [];
  lines.push(`key: ${r.key.slice(0, 6)}…${r.key.slice(-4)} (ยาว ${r.key.length} ตัว) ${r.keyLooksRight ? '✓ รูปแบบถูก' : '⚠ รูปแบบไม่เหมือน key ของ Google (ปกติขึ้นต้นด้วย AIza หรือ AQ.)'}`);
  lines.push(r.ok ? `✅ ใช้งานได้ — โมเดลตอบว่า "${r.reply}"` : `❌ ${r.message}`);
  if (r.models) lines.push('รุ่นที่ key นี้ใช้ได้ (แตะเพื่อเลือก): ');
  box.textContent = lines.join('\n');
  if (r.models) for (const n of r.models) {
    const b = document.createElement('button'); b.textContent = n; b.className = 'chip';
    b.onclick = () => { $('aiModel').value = n; S.settings.aiModel = n; saveSettings(); box.append('\n→ เลือก ' + n + ' แล้ว กด "ทดสอบ key" อีกครั้ง'); };
    box.appendChild(b);
  }
  if (r.ok) S.aiCooldownUntil = 0;
};
$('aiExportBtn').onclick = () => {
  const blob = new Blob([JSON.stringify(S.aiDb, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = `exam-lens-ai-answers-${new Date().toISOString().slice(0, 10)}.json`; a.click();
};
$('aiClearBtn').onclick = () => { if (confirm('ลบคำตอบจาก AI ที่บันทึกไว้ทั้งหมด?')) { S.aiDb = []; localStorage.removeItem('aiAnswers'); rebuildAiMatcher(); } };
$('clearBtn').onclick = () => { if (confirm('ล้างบันทึกทั้งหมด?')) { S.log = []; localStorage.removeItem('researchLog'); $('logInfo').textContent = 'ล้างแล้ว'; } };
$('lockBtn').onclick = () => {
  S.locked = !S.locked;
  $('lockBtn').classList.toggle('on', S.locked);
  $('lockBtn').textContent = S.locked ? '🔒' : '🔓';
  setStatus(S.locked ? 'ล็อกข้อไว้ — แตะ 🔒 เพื่อปลดล็อก' : 'ปลดล็อกแล้ว');
  if (!S.locked) S.lastOcrSmall = null;
};

boot().catch(e => { setDot('bad'); setStatus('เริ่มระบบไม่สำเร็จ: ' + e.message); });
