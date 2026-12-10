"""Non-destructive ADB UI driver. No install, clear-data, seed, or database operations.
Usage: python phone.py snapshot NAME | tap EXACT_LABEL | key BACK | launch
Snapshots only expose target-app UI; status bar, editable fields, payment identifiers
and developer URLs are redacted. Raw screenshots/XML are never written to disk.
"""
import io, json, pathlib, re, subprocess, sys, uuid, xml.etree.ElementTree as ET
from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent
PACKAGE = 'com.anonymous.onlinecookportal'

def adb(*args):
    return subprocess.run(['adb', '-s', 'R5CX81QDEXJ', *args], check=True, capture_output=True).stdout

def tree():
    # Some device dumps left a reused filename stale. Never trust an old file.
    path = '/sdcard/ocp-qa-' + uuid.uuid4().hex + '.xml'
    result = adb('shell', 'uiautomator', 'dump', path)
    assert path.encode() in result and b'ERROR' not in result, 'Fresh UI dump failed'
    return ET.fromstring(adb('shell', 'cat', path))

def clean(value):
    value = re.sub(r'https?://\S+', '[URL REDACTED]', value)
    value = re.sub(r'(?:pk|sk)_(?:test|live)_\w+|\w+_secret_\w+|Bearer\s+\S+', '[REDACTED]', value)
    if re.fullmatch(r'[\d\s]{3,}', value): value = '[TEST INPUT REDACTED]'
    return value

def bounds(node):
    return list(map(int, re.findall(r'\d+', node.get('bounds', ''))))

def snapshot(name):
    assert re.fullmatch(r'[a-zA-Z0-9_-]+', name)
    root = tree()
    nodes = list(root.iter('node'))
    assert any(n.get('package') == PACKAGE for n in nodes), 'Target app is not visible'
    image = Image.open(io.BytesIO(adb('exec-out', 'screencap', '-p'))).convert('RGB')
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, image.width, 130), fill='black')
    output = []
    for n in nodes:
        b = bounds(n)
        sensitive = n.get('password') == 'true' or 'EditText' in n.get('class', '')
        if n.get('package') not in (PACKAGE, '') or sensitive:
            if len(b) == 4:
                if b != [0, 0, image.width, image.height]: draw.rectangle(tuple(b), fill='black')
            continue
        value = n.get('text') or n.get('content-desc')
        if value:
            output.append({'text':clean(value), 'bounds':b, 'enabled':n.get('enabled'), 'class':n.get('class')})
            if clean(value) != value and len(b) == 4: draw.rectangle(tuple(b), fill='black')
    image.save(ROOT / (name + '.png'))
    (ROOT / (name + '.json')).write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(output, ensure_ascii=True))

if __name__ == '__main__':
    action = sys.argv[1]
    if action == 'snapshot': snapshot(sys.argv[2])
    elif action == 'tap':
        label = sys.argv[2]
        nodes = [n for n in tree().iter('node') if (n.get('text') == label or n.get('content-desc') == label) and n.get('enabled') == 'true' and n.get('clickable') == 'true']
        assert len(nodes) == 1, f'Expected one exact label; got {len(nodes)}'
        x1,y1,x2,y2 = bounds(nodes[0]); adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
    elif action == 'key':
        assert sys.argv[2] in ('BACK','ENTER','MENU')
        adb('shell','input','keyevent','KEYCODE_'+sys.argv[2])
    elif action == 'launch': adb('shell','am','start','-n',PACKAGE+'/.MainActivity')
    else: raise SystemExit('Unknown action')
