import sys,json,struct
from pathlib import Path

if __package__:
    from .archive_paths import output_path
else:
    from archive_paths import output_path

p,out=sys.argv[1],Path(sys.argv[2]).resolve()
f=open(p,'rb')
hdr=f.read(16)
_,_,_,jlen=struct.unpack('<IIII',hdr)
j=json.loads(f.read(jlen))
base=16+jlen
base=(base+3)//4*4 if False else base
# header size field: second uint = header size incl; data starts at 8 + header_size
hs=struct.unpack('<I',hdr[4:8])[0]
base=8+hs
n=0
def walk(node,path):
    global n
    for k,v in node.get('files',{}).items():
        target=output_path(out,path / k)
        if 'files' in v: walk(v,target)
        elif 'offset' in v:
            f.seek(base+int(v['offset'])); d=f.read(v['size'])
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(d); n+=1
walk(j,out)
print('files',n)
