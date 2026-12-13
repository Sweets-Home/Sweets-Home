from phone import *
import contextlib
if not __debug__:
 raise SystemExit('Run with Python assertions enabled')
sha = subprocess.check_output(['git','rev-parse','HEAD'], cwd=ROOT, text=True).strip()
assert re.fullmatch('[0-9a-f]{40}',sha)
expected = r'API build native13-' + sha[:8] + r'(?:-[a-z0-9-]+)?(?=\s|$)'
def labels(nodes):
 return ' | '.join(('*' if i.get('clickable')=='true' else '')+clean(i.get('content-desc') or i.get('text')) for i in nodes if (i.get('text') or i.get('content-desc')) and 'EditText' not in i.get('class','') and (i.get('clickable')=='true' or not any(i in list(j) and j.get('clickable')=='true' for j in nodes)))[:1450]
def read():
 nodes=[i for i in tree().iter('node') if i.get('package')==PACKAGE]
 assert nodes,'Portal not foreground'
 s=labels(nodes)
 assert 'Sandbox: test data and test payments only' in s and re.search(expected,s),'Expected current sandbox build'
 return nodes
for name in sys.argv[1:]:
 if name.startswith('@'):
  read()
  with contextlib.redirect_stdout(io.StringIO()):snapshot(name[1:])
  continue
 nodes=read()
 if name in ['down','up']:
  parts=[i for i in nodes if i.get('scrollable')=='true']
  assert len(parts)==1,labels(nodes)
  a,b,c,d=bounds(parts[0]);x=str((a+c)//2);y=str((4*b+d)//5);z=str((b+4*d)//5)
  if name=='down':y,z=z,y
  adb('shell','input','swipe',x,y,x,z,'380')
 elif name=='back':adb('shell','input','keyevent','KEYCODE_BACK')
 else:
  parts=[i for i in nodes if i.get('clickable')=='true' and i.get('enabled')=='true' and any((v.startswith(name[:-1]) if name.endswith('*') else v==name) for v in [i.get('content-desc',''),i.get('text','')])]
  assert len(parts)==1,labels(nodes)
  a,b,c,d=bounds(parts[0]);assert c>a and d>b
  adb('shell','input','tap',str((a+c)//2),str((b+d)//2))
 time.sleep(.45)
print(labels(read()))
