"""Opens the main screens in a fixed order, with no AI: launch, onboarding, map, list, a listing,
tabs, settings, sign-in window. Usage: launch_check.py android|ios <out dir>
Exits 1 if the app never opened, crashed, or the tabs were not reached."""
import re, subprocess, sys, time
plat, out = sys.argv[1], sys.argv[2]
n, crashed, reached, log = 0, False, [], []
def sh(*a): return subprocess.run(a, capture_output=True, text=True, encoding='utf-8', errors='replace').stdout
def shot(label):
    global n, crashed
    n += 1
    txt = sh('python3', f'scripts/{plat}/screen.py', out, f'{n:02d}')
    if 'FATAL EXCEPTION' in txt or 'CRASH REPORT' in txt or 'no longer running' in txt: crashed = True
    log.append(f'## {n:02d} {label}\n{txt}')
    return [(m[1], float(m[2]), float(m[3])) for m in re.finditer(r'"([^"\n]*)"[^\n]*?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)', txt)]
def tap(x, y):
    if plat == 'android': sh('adb', 'shell', 'input', 'tap', str(int(x)), str(int(y)))
    else: sh('bash', 'scripts/ios/gesture.sh', 'tap', str(int(x)), str(int(y)))
    time.sleep(4)
def press(els, *names):
    for name in names:
        for t, x, y in els:
            if name in t: tap(x, y); return True
    return False
els = shot('launch')
for _ in range(20):                      # slow machine: wait for the first screen
    if any(k in t for t, *_ in els for k in ('تخطي', 'التالي', 'الرئيسية', 'ابدأ')): break
    time.sleep(6); n -= 1; log.pop(); els = shot('launch')
for _ in range(6):
    if any('الإعدادات' in t for t, *_ in els): break
    if not press(els, 'ليس الآن', 'ابدأ الآن', 'التالي', 'تخطي', "Don’t Allow", "Don't allow"): time.sleep(4)
    els = shot('first screens')
if press(els, 'ليس الآن'): els = shot('after location question')
steps = [('list view', ('القائمة',)), ('favorites while signed out', ('المفضلة',)), ]
for label, names in steps:
    if press(els, *names): reached.append(label)
    els = shot(label)
if press(els, 'إغلاق'): els = shot('sign-in window closed')
for label, names in [('settings', ('الإعدادات',)), ('language and display', ('اللغة وخيارات العرض',)),
                     ('about', ('عن التطبيق',))]:
    if press(els, *names): reached.append(label)
    els = shot(label)
open(f'{out}/launch-check.txt', 'w', encoding='utf-8').write('\n\n'.join(log))
print(f'{n} screenshots, screens reached: {", ".join(reached) or "none"}, crashed: {crashed}')
sys.exit(1 if crashed or 'settings' not in reached else 0)
