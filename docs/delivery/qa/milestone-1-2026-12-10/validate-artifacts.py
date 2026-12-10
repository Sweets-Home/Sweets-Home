"""Integrity/coverage checks only. Never turns a product requirement into PASS."""
from pathlib import Path
import collections, hashlib, json, re, subprocess
HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[3]
def git(*args): return subprocess.check_output(['git',*args],cwd=ROOT)
matrix=json.loads((HERE/'ACCEPTANCE-MATRIX.json').read_text(encoding='utf-8'))
expected={'M00'}|{f'A{i:02}' for i in range(1,13)}|{f'E{i:02}' for i in range(1,15)}|{f'P01.{i:02}' for i in range(1,9)}|{f'P02.{i:02}' for i in range(1,11)}|{f'D{i:02}' for i in range(1,27)}
rows=matrix['rows']
assert len(rows)==len(expected)==71 and {r['id'] for r in rows}==expected
assert all(r['status'] in ('PASS','PARTIAL','BLOCKED') and all(r[k] for k in ('expected','actual','evidence','build_environment','gap')) for r in rows)
assert matrix['notMilestoneComplete'] and matrix['authorVerdict']=='BLOCKED'
assert all(r['status']!='PASS' for r in rows if re.fullmatch(r'A\d\d',r['id']))
assert len([r for r in rows if r['mandatory'] and r['status']!='PASS'])==61
assert not git('diff','--name-only',matrix['source'],'--','apps','packages').strip()
for name in ('README.md','ACCEPTANCE-MATRIX.md','FINAL-VERDICT.md','HUMAN-CHECKS.md','GAPS.md','RUNNER.md','DEVICE-ATTEMPT.md'):
    path=HERE/name
    for target in re.findall(r'\[[^\]]*\]\(([^)]+)\)',path.read_text(encoding='utf-8')):
        if target.startswith(('https://','http://','#')): continue
        assert (path.parent/target.split('#')[0]).exists(), (name,target)
manifest=HERE/'EVIDENCE-SHA256.json'
staged=[p for p in git('diff','--cached','--name-only','--diff-filter=ACM').decode().splitlines() if p != str(manifest.relative_to(ROOT)).replace('\\','/')]
previous=json.loads(manifest.read_text(encoding='utf-8')).get('files',{}) if manifest.exists() else {}
# Corrections validate/seal the entire published artifact set, not only the few
# newly staged prose files. Retain all earlier immutable evidence hashes.
files=sorted(set(previous)|set(staged))
assert files, 'No published artifacts selected'
pattern=re.compile(rb'(?:sk|pk)_(?:test|live)_[A-Za-z0-9]{12,}|[a-z]+_[A-Za-z0-9]+_secret_[A-Za-z0-9]{12,}|Bearer\s+eyJ[A-Za-z0-9_-]{20,}')
hashes={}
files=list(files)
batch=subprocess.run(['git','cat-file','--batch'],cwd=ROOT,input=('\n'.join(':'+name for name in files)+'\n').encode(),stdout=subprocess.PIPE,check=True).stdout
index={}
offset=0
for name in files:
    end=batch.index(b'\n',offset)
    header=batch[offset:end].split()
    assert len(header)==3 and header[1]==b'blob', 'Missing index blob: '+name
    size=int(header[2]); offset=end+1
    index[name]=batch[offset:offset+size]; offset+=size+1
for name in files:
    assert name.startswith(('docs/delivery/qa/','docs/delivery/handoffs/QA-M1-ACCEPTANCE.md')), name
    assert '/__pycache__/' not in name and not name.endswith('/49c8d695-3b2d-4c03-93b8-03e574c15691/arabic-order.png')
    raw=(ROOT/name).read_bytes()
    # New prose handoff follows root text normalization; immutable artifacts use
    # scoped -text attributes and retain their original exact byte hashes.
    if name=='docs/delivery/handoffs/QA-M1-ACCEPTANCE.md': raw=raw.replace(b'\r\n',b'\n')
    assert not pattern.search(raw), 'Credential-shaped content in '+name
    hashes[name]=hashlib.sha256(raw).hexdigest()
    assert index[name]==raw, 'Index bytes differ from manifest input: '+name
manifest=HERE/'EVIDENCE-SHA256.json'
if '--seal' in __import__('sys').argv:
    manifest.write_text(json.dumps({'source':matrix['source'],'files':hashes,'credentialShapeFindings':[],
      'omitted':'Self hash, compiled caches and raw successful W6 pickup-code screenshot; redacted copy included. Imported evidence bytes preserved. Integrity is not product acceptance.'},indent=2)+'\n',encoding='utf-8')
else:
    stored=json.loads(manifest.read_text(encoding='utf-8'))['files']
    assert hashes==stored, 'Published artifact manifest differs'
print(json.dumps({'requirements':len(rows),'counts':dict(collections.Counter(r['status'] for r in rows)),
 'mandatoryUnaccepted':61,'artifactFiles':len(hashes),'sourceCodeDiff':False,'credentialShapeFindings':0}))
