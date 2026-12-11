"""Native geometry regression: essential price must stay within the page's measured content margins.
Supply a fresh, redacted Basket hierarchy JSON from phone.py at the assigned text scale.
This checks visible geometry from the actual device, independent of React style implementation.
"""
import json,pathlib,sys
path=pathlib.Path(sys.argv[1])
nodes=json.loads(path.read_text(encoding='utf-8'))
assert any('android-web-' in n['text'] for n in nodes), 'Require an actual native build banner'
prices=[n for n in nodes if '21.20' in n['text'] and n['class']=='android.widget.TextView']
assert len(prices)==1, 'Use the Basket-before-review scene with one maker-total price'
banner=next(n for n in nodes if 'android-web-' in n['text'])
left,_,right,_=banner['bounds']
box=prices[0]['bounds']
passed=box[0]>=left and box[2]<=right and box[2]>box[0] and box[3]>box[1]
print(json.dumps({'case':'F-M1-FONT2-TOTAL-01','status':'PASS' if passed else 'FAIL',
 'evidence':path.name,'contentBounds':[left,right],'priceBounds':box,
 'expected':'Entire maker total remains inside the native content margins; no clipped monetary text'}))
sys.exit(0 if passed else 1)
