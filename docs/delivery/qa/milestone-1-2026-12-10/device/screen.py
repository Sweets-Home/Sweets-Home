"""Fresh screenshot fallback for observed native screens with no sensitive input.
Do not use on account/wallet screens or unredacted card forms.
"""
import io, re, sys
from PIL import Image,ImageDraw
import phone
name=sys.argv[1]
assert re.fullmatch(r'verified-[A-Za-z0-9_-]+',name)
windows=phone.adb('shell','dumpsys','window').decode('utf-8',errors='replace')
focus=next((line for line in windows.splitlines() if 'mCurrentFocus=' in line),'')
assert phone.PACKAGE in focus, 'Target application is not focused'
image=Image.open(io.BytesIO(phone.adb('exec-out','screencap','-p'))).convert('RGB')
ImageDraw.Draw(image).rectangle((0,0,image.width,500),fill='black')
image.save(phone.ROOT/(name+'.png'))
print('Saved fresh target-app screen with status bar redacted.')
