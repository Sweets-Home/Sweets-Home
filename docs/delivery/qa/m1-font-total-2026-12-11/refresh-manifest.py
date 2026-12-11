"""Canonical staged evidence manifest; only inspected images may be published. Use --write after staging."""
import argparse,datetime,hashlib,json,pathlib,subprocess
HERE=pathlib.Path(__file__).resolve().parent
ROOT=HERE.parents[3]
BASE='7ff4c9bb187c514ef131e6b14253b9234816982e'
FRONTEND='94148e7392b34607287a80b6a3944606674746de'
PREFIX=HERE.relative_to(ROOT).as_posix()+'/'
MANIFEST=PREFIX+'MANIFEST.json'
INSPECTION=PREFIX+'AUTHOR-CAPTURE-INSPECTION.json'
ALLOWED=[PREFIX,'apps/mobile/src/screens/BasketScreen.tsx','docs/delivery/handoffs/M1-FONT2-TOTAL.md']
def git(*args):return subprocess.check_output(['git',*args],cwd=ROOT)
def allowed(path):return any(path.startswith(a) if a.endswith('/') else path==a for a in ALLOWED)
parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--write',action='store_true');args=parser.parse_args()
paths=git('diff','--cached','--name-only','--diff-filter=ACMR',BASE,'--').decode('utf-8').splitlines()
assert paths and all(allowed(p) for p in paths),'Out-of-scope staged change'
assert not git('diff','--cached','--name-only','--diff-filter=D',BASE,'--').strip(),'Evidence deletion requires review'
inspection=json.loads(git('show',':'+INSPECTION))
approved={PREFIX+r['path']:r['sha256'] for r in inspection['approvedImages']}
assert set(p for p in paths if p.endswith('.png'))==set(approved),'Uninspected or missing image'
assert git('rev-parse',':apps/mobile/src/screens/BasketScreen.tsx').decode('ascii').strip()==FRONTEND,'Untested product blob'
records=[]
for path in sorted(paths):
    if path==MANIFEST:continue
    blob=git('rev-parse',':'+path).decode('ascii').strip();data=git('cat-file','blob',blob);sha=hashlib.sha256(data).hexdigest()
    if path.endswith('.png'):assert sha==approved[path],'Image changed after inspection'
    records.append({'path':path,'gitBlob':blob,'sha256':sha,'bytes':len(data)})
if args.write:
    (HERE/'MANIFEST.json').write_text(json.dumps({'base':BASE,'testedFrontendBlob':FRONTEND,
      'hashBasis':'Canonical staged Git blobs; manifest excludes itself; image inspection hashes enforced',
      'generatedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'files':records},indent=2)+'\n',encoding='utf-8')
else:
    previous=json.loads((HERE/'MANIFEST.json').read_text(encoding='utf-8'))
    assert previous['base']==BASE and previous['testedFrontendBlob']==FRONTEND and previous['files']==records
print(json.dumps({'status':'PASS','manifestRecords':len(records),'inspectedImages':len(approved),'operation':'write' if args.write else 'verify'}))
