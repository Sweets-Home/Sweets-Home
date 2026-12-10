"""Restore only the non-secret native bundle location checkpointed by this QA run."""
import json
import phone

record = json.loads((phone.ROOT / 'bundle-original.json').read_text(encoding='utf-8'))
address = record['originalBundleLocation']
assert address == 'localhost:8081', 'Unexpected checkpoint: leave for human reconciliation'

def nodes():
    return list(phone.tree().iter('node'))

def click(label, prefix=False):
    matches = [n for n in nodes() if n.get('clickable') == 'true' and n.get('enabled') == 'true'
        and ((n.get('text', '').startswith(label)) if prefix else n.get('text') == label)]
    assert len(matches) == 1, 'Native restoration control unavailable: ' + label
    x1, y1, x2, y2 = phone.bounds(matches[0])
    phone.adb('shell', 'input', 'tap', str((x1+x2)//2), str((y1+y2)//2))

current = nodes()
if any(n.get('text', '').startswith('DISMISS') for n in current):
    click('DISMISS', prefix=True)
    current = nodes()
if not any(n.get('text') == 'Change Bundle Location' for n in current):
    phone.adb('shell', 'input', 'keyevent', 'KEYCODE_MENU')
    current = nodes()
if not any('EditText' in n.get('class', '') for n in current):
    click('Change Bundle Location')
current = nodes()
assert any(n.get('text') == 'Change Bundle Location' for n in current)
fields = [n for n in current if 'EditText' in n.get('class', '')]
assert len(fields) == 1 and fields[0].get('text', '') in ('', 'localhost:8081', 'localhost:8083')
x1, y1, x2, y2 = phone.bounds(fields[0])
phone.adb('shell', 'input', 'tap', str((x1+x2)//2), str((y1+y2)//2))
phone.adb('shell', 'input', 'keycombination', '113', '29')
phone.adb('shell', 'input', 'text', address)
assert any('EditText' in n.get('class', '') and n.get('text') == address for n in nodes())
# UI dumps can omit the separate IME window; use only this non-secret visibility flag.
if b'mInputShown=true' in phone.adb('shell', 'dumpsys', 'input_method'):
    phone.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
click('APPLY CHANGES')
print(json.dumps({'requestedOriginalBundleLocation': address, 'appliedThroughNativeUI': True}))
phone.snapshot('original-connection-restored')
