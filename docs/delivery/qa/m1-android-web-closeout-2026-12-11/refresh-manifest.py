"""Verify canonical staged evidence; --write refreshes the manifest after staging changes.
No services, device, private configuration, databases or payment providers are accessed.
"""
import argparse,datetime,hashlib,json,pathlib,subprocess
HERE=pathlib.Path(__file__).resolve().parent
ROOT=HERE.parents[3]
SOURCE='7ff4c9bb187c514ef131e6b14253b9234816982e'
MANIFEST=HERE/'MANIFEST.json'
REL=MANIFEST.relative_to(ROOT).as_posix()
ALLOWED=(HERE.relative_to(ROOT).as_posix()+'/',
         'docs/delivery/handoffs/QA-M1-ANDROID-WEB.md',
         'docs/qa/p1-device-checklist.md')
def git(*args):
    return subprocess.check_output(['git',*args],cwd=ROOT)
def records():
    paths=git('diff','--cached','--name-only','--diff-filter=ACMR',SOURCE,'--').decode('utf-8').splitlines()
    assert all(any(p==a or p.startswith(a) for a in ALLOWED) for p in paths),'Out-of-scope staged path'
    deleted=git('diff','--cached','--name-only','--diff-filter=D',SOURCE,'--').decode('utf-8').strip()
    assert not deleted,'Evidence deletions require separate review'
    result=[]
    for path in sorted(paths):
        if path==REL:
            continue
        blob=git('rev-parse',':'+path).decode('ascii').strip()
        data=git('cat-file','blob',blob)
        result.append({'path':path,'gitBlob':blob,'sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data)})
    return result
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--write',action='store_true')
args=parser.parse_args()
actual=records()
if args.write:
    MANIFEST.write_text(json.dumps({
        'source':SOURCE,
        'hashBasis':'Canonical Git-index blobs, not Windows working-copy line endings; manifest excludes itself',
        'generatedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'files':actual},indent=2)+'\n',encoding='utf-8')
else:
    expected=json.loads(MANIFEST.read_text(encoding='utf-8'))
    assert expected['source']==SOURCE and expected['files']==actual,'Manifest differs from canonical index'
print(json.dumps({'status':'PASS','manifestRecords':len(actual),'operation':'write' if args.write else 'verify'}))
