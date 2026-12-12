"""Fresh native screenshot fallback after visual inspection of a non-sensitive screen.
Never use on card/account forms, pickup-code screens, or an uninspected developer error.
"""
import io, re, sys, json
from datetime import datetime, timezone
from PIL import Image, ImageDraw
import phone
name = sys.argv[1]
assert re.fullmatch(r'verified-[A-Za-z0-9_-]+', name)
assert not (phone.ROOT / (name + '.png')).exists() and not (phone.ROOT / (name + '.json')).exists(), 'Choose a new name; preserve retained evidence'
windows = phone.adb('shell', 'dumpsys', 'window').decode('utf-8', errors='replace')
focus = next((line for line in windows.splitlines() if 'mCurrentFocus=' in line), '')
assert phone.PACKAGE in focus, 'Target application is not focused'
image = Image.open(io.BytesIO(phone.adb('exec-out', 'screencap', '-p'))).convert('RGB')
ImageDraw.Draw(image).rectangle((0, 0, image.width, 500), fill='black')
image.save(phone.ROOT / (name + '.png'))
(phone.ROOT / (name + '.json')).write_text(json.dumps({'method':'fresh ADB native screenshot; hierarchy idle timeout fallback',
    'package':phone.PACKAGE, 'observedAt':datetime.now(timezone.utc).isoformat(), 'statusBarRedacted':True}), encoding='utf-8')
print('Saved fresh redacted native screen.')
