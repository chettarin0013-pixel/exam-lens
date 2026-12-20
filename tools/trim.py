import sys,numpy as np
from PIL import Image
for f in sys.argv[1:]:
    im=Image.open(f).convert('RGB'); a=np.array(im); g=np.array(im.convert('L'))
    blank=(g<200).sum(1)<=2; keep=[];run=0
    for i,b in enumerate(blank):
        run=run+1 if b else 0
        if run<=25: keep.append(i)
    if len(keep)<len(a): Image.fromarray(a[keep]).save(f,optimize=True)
