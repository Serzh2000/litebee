import sys
from pathlib import Path

from PySquashfsImage import SquashFsImage

if __package__:
    from .archive_paths import output_path
else:
    from archive_paths import output_path

img=open(sys.argv[1],'rb').read()
root=Path(sys.argv[2]).resolve()
for name,off in (('sq1',2608128),('sq2',6695936)):
    p=output_path(root,f'{name}.bin')
    p.write_bytes(img[off:])
    try:
        im=SquashFsImage.from_file(str(p))
        n=0
        for f in im:
            n+=1
            if n<=400 and f.is_file: pass
        print(name,'files',n)
        out=output_path(root,name)
        for f in im:
            t=output_path(out,f.path.lstrip('/'))
            if f.is_dir: t.mkdir(parents=True,exist_ok=True)
            elif f.is_file:
                t.parent.mkdir(parents=True,exist_ok=True)
                try: t.write_bytes(f.read_bytes())
                except Exception as e: print('err',f.path,e)
    except Exception as e: print(name,'ERR',e)
