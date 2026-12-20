// Text normalisation + trigram matcher (shared by app and tests)
(function (root) {
  // Keep Thai consonants/main vowels, a-z, 0-9. Drop tone marks and above/below vowels
  // (OCR often confuses them), spaces and punctuation.
  function norm(s) {
    s = (s || '').normalize('NFC').toLowerCase()
      .replace(/\u0e4d\u0e32/g, '\u0e33')
      .replace(/[\u0e31\u0e34-\u0e3a\u0e47-\u0e4e]/g, '');
    return s.replace(/[^a-z0-9\u0e01-\u0e30\u0e32\u0e33\u0e40-\u0e46]/g, '');
  }
  function grams(s) {
    const g = new Set();
    for (let i = 0; i + 3 <= s.length; i++) g.add(s.substr(i, 3));
    return g;
  }
  function docText(q) {
    return q.question + ' ' + Object.values(q.choices || {}).join(' ');
  }

  class Matcher {
    constructor(db) {
      this.db = db;
      this.post = new Map();
      this.docW = new Float64Array(db.length);
      this.docN = new Int32Array(db.length);
      const df = new Map();
      const sets = db.map(q => {
        const g = grams(norm(docText(q)));
        // Questions whose text is too short (image-only) cannot be matched by text
        if (g.size < 8) return null;
        g.forEach(t => df.set(t, (df.get(t) || 0) + 1));
        return g;
      });
      const N = db.length;
      this.idf = new Map();
      df.forEach((n, t) => this.idf.set(t, Math.log(1 + N / n)));
      sets.forEach((g, i) => {
        if (!g) return;
        let w = 0;
        g.forEach(t => {
          w += this.idf.get(t);
          let p = this.post.get(t);
          if (!p) this.post.set(t, (p = []));
          p.push(i);
        });
        this.docW[i] = w;
        this.docN[i] = g.size;
      });
    }

    // ocr: {text, lines:[{text, y}]} with y in 0..1 (0 = top of frame)
    match(ocr, opts = {}) {
      const q = grams(norm(ocr.text));
      const acc = new Map();
      let qW = 0;
      q.forEach(t => {
        const w = this.idf.get(t);
        if (!w) return;
        qW += w;
        const p = this.post.get(t);
        if (p.length > 2000) return;
        for (const d of p) acc.set(d, (acc.get(d) || 0) + w);
      });
      const subj = opts.subject;
      let cands = [];
      acc.forEach((w, d) => {
        if (subj && this.db[d].subject !== subj) return;
        const coverage = w / this.docW[d];       // how much of the question is visible
        const precision = qW ? w / qW : 0;       // how much of what we read is this question
        cands.push({ d, coverage, precision, score: coverage * 0.8 + precision * 0.2 });
      });
      cands.sort((a, b) => b.score - a.score);
      cands = cands.slice(0, 6);

      // Several questions may be in view: prefer the one nearest the centre of the frame
      if (ocr.lines && ocr.lines.length && cands.length > 1) {
        const lineG = ocr.lines.map(l => ({ g: grams(norm(l.text)), y: l.y }));
        for (const c of cands) {
          const dg = grams(norm(docText(this.db[c.d])));
          let sy = 0, sw = 0;
          for (const l of lineG) {
            if (l.g.size < 3) continue;
            let hit = 0;
            l.g.forEach(t => { if (dg.has(t)) hit++; });
            if (hit / l.g.size > 0.4) { sy += l.y * l.g.size; sw += l.g.size; }
          }
          c.centre = sw ? Math.abs(sy / sw - 0.5) : 0.5;
        }
        const best = cands[0].score;
        for (const c of cands) c.final = c.score - (c.score >= best * 0.75 ? 0.25 * c.centre : 1);
        cands.sort((a, b) => b.final - a.final);
      }
      return cands.map(c => ({ q: this.db[c.d], idx: c.d, confidence: Math.min(1, c.coverage), precision: c.precision }));
    }
  }

  root.ExamMatcher = { Matcher, norm, grams };
  if (typeof module !== 'undefined') module.exports = root.ExamMatcher;
})(typeof self !== 'undefined' ? self : globalThis);
