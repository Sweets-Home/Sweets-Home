"""Prepare existing strict A09 driver and immutable evidence manifests; no application/database writes."""
from pathlib import Path
import hashlib, json, re, subprocess

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
MAIN = '19eea628ec2a384b3d2021899e956678d8db675c'
def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT, text=True).strip()

if __name__ == '__main__':
    source = (ROOT / 'docs/delivery/handoffs/F1-A09-IDENTITIES.md').read_text(encoding='utf-8')
    section = source.split('### `f1-a09-trials.mjs`', 1)[1]
    script = re.search(r'```js\s*\n(.*?)\n```', section, re.S).group(1)
    blob = git('rev-parse', MAIN + ':apps/api/src/modules/payments/fake-provider.ts')
    script = re.sub(r"const base = '[^']+';", f"const base = '{MAIN}';", script)
    script = re.sub(r"const fakeBlob = '[^']+';", f"const fakeBlob = '{blob}';", script)
    (HERE / 'strict-a09.mjs').write_text(script + '\n', encoding='utf-8')
    print(json.dumps({'existingDriverExtracted': True, 'source': MAIN, 'fakeBlob': blob}))
