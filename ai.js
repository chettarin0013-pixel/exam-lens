// AI helper (Gemini by default). Loaded as a module; exposes window.ExamAI.
// Two jobs:
//   pick(image, candidates)  -> which database question is in the photo (no web search)
//   solve(image)             -> answer a question that is not in the database (may use Google Search)
import { GoogleGenAI } from './vendor/genai.mjs';

let client = null, clientKey = '';
function ai(key) {
  key = cleanKey(key);
  if (!client || clientKey !== key) { client = new GoogleGenAI({ apiKey: key }); clientKey = key; }
  return client;
}

function imgPart(dataUrl) {
  const [head, data] = dataUrl.split(',');
  return { inlineData: { mimeType: head.slice(5, head.indexOf(';')), data } };
}

function friendlyError(e) {
  const m = String(e && (e.message || e));
  const detail = ' [' + m.replace(/\s+/g, ' ').slice(0, 160) + ']';
  if (/API_KEY_INVALID|API key not valid|API key expired/i.test(m))
    return { code: 'key', message: 'API key ไม่ถูกต้องหรือหมดอายุ — คัดลอก key ใหม่จาก aistudio.google.com' + detail };
  if (/not found|404|is not supported for generateContent|NOT_FOUND/i.test(m))
    return { code: 'model', message: 'ไม่พบรุ่นโมเดลนี้ — กด "ทดสอบ key" ในเมนู ⚙ เพื่อดูรุ่นที่ใช้ได้' + detail };
  if (/location is not supported|FAILED_PRECONDITION/i.test(m))
    return { code: 'region', message: 'บัญชีหรือประเทศนี้ใช้โควตาฟรีไม่ได้' + detail };
  if (isBusy(m))
    return { code: 'busy', message: 'Gemini มีคนใช้มากชั่วคราว (ลองทุกรุ่นแล้ว) — ระบบจะลองใหม่เองในไม่กี่วินาที' + detail };
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(m))
    return { code: 'quota', message: 'โควตาฟรีของ Gemini เต็มชั่วคราว — รอสักครู่แล้วระบบจะลองใหม่เอง' + detail };
  if (/401|403|PERMISSION_DENIED|referer|referrer|blocked/i.test(m))
    return { code: 'perm', message: 'key นี้ถูกจำกัดสิทธิ์ (เช่น จำกัดเว็บไซต์หรือ API ที่ใช้ได้)' + detail };
  if (/Failed to fetch|NetworkError|network/i.test(m))
    return { code: 'net', message: 'เชื่อมต่อ Gemini ไม่ได้ — ตรวจอินเทอร์เน็ต' + detail };
  return { code: 'other', message: 'AI ตอบไม่สำเร็จ' + detail };
}

// paste from chat apps can carry spaces / invisible characters
export function cleanKey(k) { return String(k || '').replace(/[^\x21-\x7E]/g, ''); }

// small text-only request + list of usable models, for the "ทดสอบ key" button
async function test({ key, model }) {
  const out = { key: cleanKey(key) };
  out.keyLooksRight = /^AIza[0-9A-Za-z_\-]{35}$/.test(out.key) || /^AQ\.[0-9A-Za-z_.\-]{20,}$/.test(out.key);
  try {
    const r = await ai(out.key).models.generateContent({ model, contents: 'ตอบคำเดียวว่า OK' });
    out.ok = true; out.reply = (r.text || '').trim().slice(0, 40);
  } catch (e) { out.ok = false; Object.assign(out, friendlyError(e)); }
  try {
    const names = [];
    const pager = await ai(out.key).models.list();
    for await (const m of pager) {
      const n = (m.name || '').replace(/^models\//, '');
      if (/flash|pro/i.test(n) && !/tts|image|audio|live|embed/i.test(n)) names.push(n);
      if (names.length > 40) break;
    }
    out.models = names;
  } catch (e) { out.models = null; }
  return out;
}

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    choice: { type: 'string', description: 'id ของข้อที่ตรงกับภาพ หรือ NONE ถ้าไม่มีข้อใดตรง' },
    reason: { type: 'string' },
  },
  required: ['choice', 'reason'],
};

// Free-tier quota is counted per model: when one is full, try the next.
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const isQuota = e => /429|RESOURCE_EXHAUSTED|quota/i.test(String(e && (e.message || e)));
// overloaded / temporary server trouble: another model usually still answers
const isBusy = e => /\b50[0234]\b|UNAVAILABLE|overloaded|high demand|INTERNAL|DEADLINE_EXCEEDED/i.test(String(e && (e.message || e)));
const fullUntil = {};               // model -> time its quota should be free again
export let lastModelUsed = '';
async function gen(key, model, req) {
  const now = Date.now();
  const order = [model, ...FALLBACK_MODELS.filter(m => m !== model)];
  const tag = m => m + (req.config && req.config.tools ? '+search' : ''); // search has its own quota
  const tryList = order.filter(m => !(fullUntil[tag(m)] > now));
  if (!tryList.length) tryList.push(model);
  let err;
  for (const m of tryList) {
    try {
      const r = await ai(key).models.generateContent({ ...req, model: m });
      lastModelUsed = m;
      return r;
    } catch (e) {
      err = e;
      if (isQuota(e)) { fullUntil[tag(m)] = Date.now() + 60000; continue; }
      if (isBusy(e)) { fullUntil[tag(m)] = Date.now() + 30000; continue; }
      if (m !== model && /not found|404|NOT_FOUND|not supported/i.test(String(e && e.message))) continue; // fallback model not offered to this key
      throw e;
    }
  }
  throw err;
}

async function pick({ key, model, image, candidates }) {
  const parts = [
    imgPart(image),
    { text:
      'ภาพแรกคือภาพถ่ายข้อสอบจากกล้อง ข้อที่ผู้ใช้ต้องการอยู่ในกรอบสีส้ม (อาจล้นกรอบหรือถูกตัดขอบ)\n' +
      'ด้านล่างคือข้อสอบในฐานข้อมูลที่อาจตรงกัน (บางข้อโจทย์เขียนเหมือนกันแต่รูปต่างกัน ให้เทียบรูปด้วย)\n' +
      'ตอบว่า id ไหนตรงกับข้อกลางภาพ ถ้าไม่มีข้อใดตรงจริง ๆ ให้ตอบ NONE' },
  ];
  for (const c of candidates) {
    parts.push({ text: `--- id: ${c.id}\nโจทย์: ${c.question || '(เป็นรูป)'}\nตัวเลือก: ${Object.entries(c.choices).map(([k, v]) => k + ') ' + (v || '(รูป)')).join('  ')}` });
    if (c.imageData) parts.push(imgPart(c.imageData));
  }
  try {
    const r = await gen(key, model, {
      contents: [{ role: 'user', parts }],
      config: { responseMimeType: 'application/json', responseJsonSchema: PICK_SCHEMA },
    });
    const out = JSON.parse(r.text);
    return { ok: true, choice: String(out.choice || 'NONE').trim(), reason: out.reason || '' };
  } catch (e) { return { ok: false, ...friendlyError(e) }; }
}

// in case the model still writes LaTeX: turn the common bits into plain symbols
function plainMath(t) {
  const sup = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', n: 'ⁿ', '-': '⁻' };
  return t
    .replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
    .replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
    .replace(/\^\{?([0-9n-]+)\}?/g, (_, x) => [...x].every(c => sup[c]) ? [...x].map(c => sup[c]).join('') : '^' + x)
    .replace(/\\times/g, '×').replace(/\\cdot/g, '·').replace(/\\div/g, '÷').replace(/\\pm/g, '±')
    .replace(/\\(le|leq)\b/g, '≤').replace(/\\(ge|geq)\b/g, '≥').replace(/\\neq\b/g, '≠').replace(/\\approx\b/g, '≈')
    .replace(/\\(alpha|beta|gamma|delta|theta|lambda|mu|pi|sigma|omega|Delta|Omega)\b/g, (_, g) =>
      ({ alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', omega: 'ω', Delta: 'Δ', Omega: 'Ω' })[g])
    .replace(/\\(text|mathrm|mathbf)\{([^{}]*)\}/g, '$2')
    .replace(/\\[()\[\]]/g, '').replace(/\$+/g, '').replace(/\\,|\\;|\\!/g, ' ');
}

async function solve({ key, model, image, ocrText, webSearch }) {
  const prompt =
    'ภาพนี้คือข้อสอบที่ถ่ายจากกล้อง ข้อที่ต้องการอยู่ในกรอบสีส้ม (หรือกลางภาพ)\n' +
    'โจทย์อาจล้นออกนอกกรอบ ถูกตัดขอบ เอียง หรือเบลอ ให้อ่านส่วนที่อยู่นอกกรอบด้วย ' +
    'ถ้ายังเห็นไม่ครบ ให้อนุมานส่วนที่ขาดจากบริบทแล้วตอบให้ดีที่สุด และบอกในวิธีคิดว่าเห็นโจทย์ไม่ครบตรงไหน\n' +
    'ถ้าในภาพไม่มีโจทย์ข้อสอบเลย ให้ตอบแค่บรรทัดเดียวว่า คำตอบ: ไม่พบโจทย์\n' +
    (ocrText ? `ข้อความที่ OCR อ่านได้ (อาจผิดบางตัวอักษร):\n${ocrText.slice(0, 1500)}\n\n` : '') +
    'ช่วยแก้โจทย์ข้อกลางภาพ แล้วตอบเป็นภาษาไทย ตามรูปแบบนี้เท่านั้น:\n' +
    'โจทย์: <พิมพ์โจทย์ใหม่ให้ถูกต้อง>\n' +
    'ตัวเลือก: <ตัวเลือกทั้งหมด ถ้ามี คั่นด้วย | >\n' +
    'คำตอบ: <หมายเลขตัวเลือกที่ถูก ตามด้วยข้อความของตัวเลือกนั้น>\n' +
    'ความมั่นใจ: <สูง/กลาง/ต่ำ>\n' +
    'วิธีคิด: <อธิบายสั้น ๆ 2-6 บรรทัด ถ้าเป็นโจทย์คำนวณให้แสดงขั้นตอน>\n' +
    'เขียนสูตรเป็นข้อความธรรมดา เช่น 7 × 8 = 56 ห้ามใช้ LaTeX หรือเครื่องหมาย $\n' +
    (webSearch ? 'ค้น Google เฉพาะเมื่อต้องใช้ข้อเท็จจริงที่ไม่แน่ใจ' : '');
  try {
    const ask = search => gen(key, model, {
      contents: [{ role: 'user', parts: [imgPart(image), { text: prompt }] }],
      config: search ? { tools: [{ googleSearch: {} }] } : {},
    });
    let r;
    try { r = await ask(webSearch); }
    catch (e) {
      // some models / free keys refuse the search tool: answer without it rather than not at all
      if (webSearch && (isQuota(e) || /search|grounding|tool/i.test(String(e && e.message)))) r = await ask(false);
      else throw e;
    }
    const text = r.text || '';
    // split "label: value" sections (value may span several lines)
    const sec = {}; let cur = null;
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*[*#\s]*(โจทย์|ตัวเลือก|คำตอบ|ความมั่นใจ|วิธีคิด)[*\s]*[:：]\s*(.*)$/);
      if (m) { cur = m[1]; sec[cur] = m[2].replace(/\*+$/, ''); }
      else if (cur) sec[cur] += '\n' + line;
    }
    const get = label => plainMath(sec[label] || '').trim();
    const cand = r.candidates && r.candidates[0];
    const chunks = (cand && cand.groundingMetadata && cand.groundingMetadata.groundingChunks) || [];
    const sources = chunks.map(c => c.web).filter(Boolean).map(w => ({ title: w.title || w.uri, uri: w.uri }));
    if (/ไม่พบโจทย์/.test(get('คำตอบ')) && !get('โจทย์')) return { ok: true, noQuestion: true };
    return {
      ok: true,
      question: get('โจทย์'), choices: get('ตัวเลือก'), answer: get('คำตอบ'),
      confidence: get('ความมั่นใจ'), reasoning: get('วิธีคิด'), raw: text, sources,
    };
  } catch (e) { return { ok: false, ...friendlyError(e) }; }
}

window.ExamAI = { pick, solve, test, cleanKey, get lastModelUsed() { return lastModelUsed; } };
