"""Parser for the second PDF format (Acrobat Distiller, landscape, "ข้อที่ :" + number,
"คำตอบ N :", correct answer marked by UNDERLINE, Thai tone marks in Microsoft PUA U+F700-F71A).

usage: python3 tools/parse2.py file.pdf <outdir> <slug>
writes <outdir>/subjects/<slug>.json and <outdir>/img/<slug>/qNNNN.png
"""
import pymupdf, re, json, sys, os

src, outdir, slug = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(os.path.join(outdir, 'img', slug), exist_ok=True)

PUA = dict(zip(range(0xF700, 0xF71B),
    'ฐ\u0e34\u0e35\u0e36\u0e37\u0e48\u0e49\u0e4a\u0e4b\u0e4c\u0e48\u0e49\u0e4a\u0e4b\u0e4cญ\u0e31\u0e4d\u0e47'
    '\u0e48\u0e49\u0e4a\u0e4b\u0e4c\u0e38\u0e39\u0e3a'))
def fix(s):
    s = s.translate(PUA)
    for a, b in (('\u0e4d\u0e48\u0e32', '\u0e48\u0e33'), ('\u0e4d\u0e49\u0e32', '\u0e49\u0e33'),
                 ('\u0e4d\u0e4a\u0e32', '\u0e4a\u0e33'), ('\u0e4d\u0e4b\u0e32', '\u0e4b\u0e33'), ('\u0e4d\u0e32', '\u0e33')):
        s = s.replace(a, b)
    return s

d = pymupdf.open(src)
subject = ''
lines = []   # (page, y0, y1, x0, x1, text)
hdr_next = False
unders = {}  # page -> list of underline rects (display coords)
for pi, p in enumerate(d):
    M = p.rotation_matrix
    H = p.rect.height
    for b in p.get_text('dict')['blocks']:
        for l in b.get('lines', []):
            t = fix(''.join(s['text'] for s in l['spans'])).replace('\xa0', ' ').strip()
            if not t: continue
            r = pymupdf.Rect(l['bbox']) * M
            t = t.replace('สภาวิศวกรขอสงวนสิทธิ์', '').replace('ห้ามจำหน่าย', '').strip()   # watermark
            if not t or re.fullmatch(r'\d+\s*of\s*\d+', t): continue                       # footer "1 of 146"
            if r.y0 < 33 and re.match(r'^(สาขา|วิชา)', t) or (r.y0 < 33 and hdr_next):
                lines.append((pi, r.y0, r.y1, r.x0, r.x1, '@HDR ' + t)); continue
            if r.y0 < 33 and lines and lines[-1][5].startswith('@HDR') and lines[-1][0] == pi:
                lines.append((pi, r.y0, r.y1, r.x0, r.x1, '@HDR ' + t)); continue
            lines.append((pi, r.y0, r.y1, r.x0, r.x1, t))
    us = []
    for dr in p.get_drawings():
        r = dr['rect'] * M
        if r.height < 1.6 and r.width > 2: us.append(r)
    unders[pi] = us

# subject: header text after "วิชา:"
hdr = [l for l in lines if l[5].startswith('@HDR')]
hdr.sort(key=lambda l: l[3])
for i, l in enumerate(hdr):
    if 'วิชา' in l[5] and i + 1 < len(hdr):
        subject = hdr[i + 1][5][5:].strip()
lines = [l for l in lines if not l[5].startswith('@HDR')]
lines.sort(key=lambda l: (l[0], round(l[1] / 3), l[3]))

def underlined(pi, l):
    _, y0, y1, x0, x1, _t = l
    for u in unders[pi]:
        if y0 + (y1 - y0) * 0.4 <= u.y0 <= y1 + 4 and u.x0 <= x0 + 6 and u.x1 >= x0 + 20:
            return True
    return False

qs = []; cur = None; want_no = False; ch = None
for l in lines:
    pi, y0, y1, x0, x1, t = l
    m = re.match(r'^ข้อที่\s*:\s*(\d*)\s*$', t)
    if m:
        cur = {'no': int(m.group(1)) if m.group(1) else None, 'start': (pi, y0), 'q': [], 'choices': {}, 'marked': []}
        qs.append(cur); want_no = not m.group(1); ch = None
        continue
    if cur is None: continue
    if want_no and re.fullmatch(r'\d+', t):
        cur['no'] = int(t); want_no = False; continue
    m = re.match(r'^คำตอบ\s*(\d)\s*:\s*(.*)$', t)
    if m:
        ch = m.group(1); cur['choices'][ch] = m.group(2).strip()
        cur.setdefault('labels', []).append((ch, pi, y0, y1))
        if underlined(pi, l): cur['marked'].append(ch)
        cur['end'] = (pi, y1); continue
    if ch or cur.get('labels'):
        cur.setdefault('texts', []).append((pi, y0, y1, x0, t))
    else: cur['q'].append(t)
    cur['end'] = (pi, y1)

for q in qs:
    labels = q.get('labels', [])
    for (pi, y0, y1, x0, t) in q.get('texts', []):
        cy = (y0 + y1) / 2
        best = None
        for (c, lp, ly0, ly1) in labels:
            if lp != pi: continue
            dist = 0 if ly0 - 3 <= cy <= ly1 + 3 else min(abs(cy - ly0), abs(cy - ly1))
            if best is None or dist < best[0]: best = (dist, c)
        if best is None or best[0] > 30:
            # continuation on the next page, or text far below: attach to the last label before it
            prev = [c for (c, lp, ly0, ly1) in labels if (lp, ly0) <= (pi, y0)]
            if not prev: q['q'].append(t); continue
            best = (0, prev[-1])
        q['choices'][best[1]] = (q['choices'][best[1]] + ' ' + t).strip()

db = []; problems = []
for i, q in enumerate(qs):
    if q['no'] is None: problems.append(('no-number', i)); continue
    if len(q['marked']) != 1: problems.append(('answer-marks', q['no'], q['marked']))
    # crop: from this heading to the next heading (may cross pages)
    sp, sy = q['start']
    ep, ey = (qs[i + 1]['start'] if i + 1 < len(qs) else (len(d) - 1, d[-1].rect.y1 - 30))
    parts = []
    for pi in range(sp, ep + 1):
        r = d[pi].rect
        a = sy - 3 if pi == sp else (35 if pi == 0 else 8)
        b = ey - 2 if pi == ep else r.y1 - 4
        if b - a < 5: continue
        parts.append(d[pi].get_pixmap(dpi=110, clip=pymupdf.Rect(8, a, r.x1 - 120, b)))
    w = max(p.width for p in parts); h = sum(p.height for p in parts)
    out = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, w, h), False); out.clear_with(255); yy = 0
    for p in parts:
        p = pymupdf.Pixmap(pymupdf.csRGB, p) if p.n != 3 or p.alpha else p
        p.set_origin(0, yy); out.copy(p, p.irect); yy += p.height
    fn = f"img/{slug}/q{q['no']:04d}.png"; out.save(os.path.join(outdir, fn))
    db.append({'id': f"{subject}-{q['no']}", 'subject': subject, 'topic': '(ไม่ระบุหัวข้อ)', 'no': q['no'],
               'question': ' '.join(q['q']), 'choices': q['choices'],
               'answer': int(q['marked'][0]) if q['marked'] else None, 'image': fn})
os.makedirs(os.path.join(outdir, 'subjects'), exist_ok=True)
json.dump(db, open(os.path.join(outdir, 'subjects', slug + '.json'), 'w'), ensure_ascii=False, indent=1)
nums = [q['no'] for q in db]
print(slug, '|', subject, '|', len(db), 'questions | gaps:', [n for n in range(1, max(nums) + 1) if n not in nums][:10],
      '| no answer:', sum(1 for q in db if q['answer'] is None), '| problems:', problems[:8])
