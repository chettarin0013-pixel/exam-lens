import pymupdf, re, json, sys, os
src, outdir, slug = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(os.path.join(outdir,'img',slug),exist_ok=True)
FIX = {'\u0477':'\u0e48','\u0478':'\u0e49','\u047b':'\u0e4c'}
def fix(s):
    for a,b in FIX.items(): s=s.replace(a,b)
    s=s.replace('\u0e4d\u0e49\u0e32','\u0e49\u0e33').replace('\u0e4d\u0e48\u0e32','\u0e48\u0e33').replace('\u0e4d\u0e32','\u0e33')
    return s
d=pymupdf.open(src)
subject=next(l.split(':',1)[1].strip() for l in fix(d[0].get_text()).split('\n') if l.strip().startswith('วิชา'))
lines=[]  # (page, y0, y1, text)
def colrange(vp):
    r=d[vp//2].rect
    if r.width<=r.height: return (40,r.x1-20)
    return (20,r.x1/2) if vp%2==0 else (r.x1/2,r.x1-20)
for pi,p in enumerate(d):
    M=p.rotation_matrix; land=p.rect.width>p.rect.height
    for b in p.get_text('dict')['blocks']:
        for l in b.get('lines',[]):
            bb=pymupdf.Rect(l['bbox'])*M
            vp=pi*2+(1 if land and bb.x0>=p.rect.width/2-5 else 0)
            t=fix(''.join(s['text'] for s in l['spans'])).replace('\xa0',' ').strip().lstrip('●').strip()
            if t and not (t.isdigit() and (bb.y0<50 or bb.y1>p.rect.y1-50)): lines.append((vp,bb.y0,bb.y1,t))
lines.sort(key=lambda x:(x[0],x[1]))
merged=[]
for L in lines:
    if merged and merged[-1][0]==L[0] and re.fullmatch(r'[1-5]|ข้อที่?\s*\d+',merged[-1][3]) and L[3].startswith(':'):
        a=merged.pop(); L=(a[0],a[1],L[2],a[3]+' '+L[3])
    merged.append(L)
lines=merged
qs=[];cur=None;topic='';lastno=0
for pi,y0,y1,t in lines:
    m=re.match(r'เนื้?อหาวิชา\s*:\s*\d*\s*:?\s*(.*)',t)
    if m: topic=m.group(1).strip(); continue
    m=re.match(r'ข้อที่?\s*(\d+)\s*(:?)\s*(.*)',t)
    if m and (m.group(2) or not m.group(3) or int(m.group(1))==lastno+1):
        lastno=int(m.group(1))
        cur={'no':lastno,'topic':topic,'start':(pi,y0),'body':[m.group(3)] if m.group(3) else []}; continue
    if cur is None: continue
    m=re.match(r'คำตอบที่?ถูกต้อง\s*:\s*(\d+)',t)
    if m:
        cur['answer']=int(m.group(1)); cur['end']=(pi,y1); qs.append(cur); cur=None; continue
    cur['body'].append(t)
db=[]
for q in qs:
    choices={};text=[]
    for t in q['body']:
        m=re.match(r'^([1-5])\s*:\s*(.*)',t)
        if m and (len(choices)==int(m.group(1))-1): choices[m.group(1)]=m.group(2)
        elif choices: choices[str(len(choices))]+=' '+t
        else: text.append(t)
    # crop image(s)
    (sp,sy),(ep,ey)=q['start'],q['end']; parts=[]
    for vp in range(sp,ep+1):
        r=d[vp//2].rect; xa,xb=colrange(vp)
        if r.width<=r.height and vp%2: continue
        y0=sy-4 if vp==sp else 30; y1=ey+4 if vp==ep else r.y1-30
        if y1-y0<5: continue
        parts.append(d[vp//2].get_pixmap(dpi=110,clip=pymupdf.Rect(xa,y0,xb,y1)))
    w=max(p.width for p in parts); h=sum(p.height for p in parts)
    out=pymupdf.Pixmap(pymupdf.csRGB,pymupdf.IRect(0,0,w,h),False); out.clear_with(255); yy=0
    for p in parts:
        p=pymupdf.Pixmap(pymupdf.csRGB,p) if p.n!=3 or p.alpha else p
        p.set_origin(0,yy); out.copy(p,p.irect); yy+=p.height
    fn=f"img/{slug}/q{q['no']:04d}.png"; out.save(os.path.join(outdir,fn))
    db.append({'id':f"{subject}-{q['no']}",'subject':subject,'topic':q['topic'] or '(ไม่ระบุหัวข้อ)','no':q['no'],
               'question':' '.join(text),'choices':choices,'answer':q['answer'],'image':fn})
os.makedirs(os.path.join(outdir,'subjects'),exist_ok=True)
json.dump(db,open(os.path.join(outdir,'subjects',slug+'.json'),'w'),ensure_ascii=False,indent=1)
nums=[q['no'] for q in db]
print(slug,subject,len(db),'gaps:',[i for i in range(1,max(nums)+1) if i not in nums][:10] if nums else 'NONE','questions; missing choices:',[q['no'] for q in db if len(q['choices'])<4])
