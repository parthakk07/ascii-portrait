#!/usr/bin/env python3
"""Record the site flow headlessly: landing, a handle typed, lookup, reveal, shimmer.
The page runs on a virtual clock (?capture=1), so frames are exact.

  python3 shoot.py 9x16 shots/reel-9x16.mp4 --handle parthak
  python3 shoot.py 16x9 shots/x-16x9.mp4 --handle parthak
"""
import os, io, subprocess, time, argparse
from playwright.sync_api import sync_playwright
from PIL import Image

R = os.path.dirname(os.path.abspath(__file__))
ap = argparse.ArgumentParser()
ap.add_argument('aspect'); ap.add_argument('out')
ap.add_argument('--handle', default='parthak')
ap.add_argument('--upload', default='', help='use a file instead of a handle (types nothing)')
ap.add_argument('--fps', type=int, default=30)
ap.add_argument('--after', type=float, default=11.6, help='seconds to record after the result appears')
ap.add_argument('--extra', default='')
ap.add_argument('--port', default='8821')
ap.add_argument('--crf', default='20')
ap.add_argument('--stills', default='', help='prefix: writes PREFIX-mid.png, -full.png, -close.png')
a = ap.parse_args()
if a.aspect == '9x16': vp, dsf, q = (360, 640), 3, 'density=0.95&dpr=3'
else: vp, dsf, q = (960, 540), 2, 'density=1&dpr=2'
FPS = a.fps
srv = subprocess.Popen(['python3', '-m', 'http.server', a.port], cwd=R, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(0.8); errs = []
try:
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        pg = b.new_page(viewport={'width': vp[0], 'height': vp[1]}, device_scale_factor=dsf)
        pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' else None)
        pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.goto(f'http://localhost:{a.port}/?capture=1&{q}{a.extra}')
        pg.wait_for_function('window.__ready===true', timeout=30000)
        ff = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'image2pipe', '-framerate', str(FPS), '-c:v', 'mjpeg', '-i', '-',
                               '-c:v', 'libx264', '-preset', 'slow', '-crf', a.crf, '-maxrate', '10M', '-bufsize', '20M',
                               '-vf', 'scale=in_range=pc:out_range=tv:flags=lanczos,format=yuv420p', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-r', str(FPS), a.out], stdin=subprocess.PIPE)
        f = 0; saved = {}
        def shot(tag=None):
            global f
            pg.evaluate(f'__step({f / FPS})')
            png = pg.screenshot(type='jpeg', quality=95)
            ff.stdin.write(png)
            f += 1
            return png
        def hold(sec):
            for _ in range(int(sec * FPS)): shot()
        # landing: demo shimmering behind the card
        hold(1.3)
        pg.click('#handle')
        typed = ''
        for ch in a.handle:
            pg.keyboard.type(ch); hold(0.11)
        hold(0.6)
        pg.click('#go')
        n0 = f
        while True:                       # lookup uses the real network; advance the virtual clock meanwhile
            shot()
            if pg.evaluate('window.__state') == 'result' and f - n0 >= int(0.4 * FPS): break
            if f - n0 > 30 * FPS: raise SystemExit('lookup did not finish; errors: %s | err text: %s' % (errs, pg.inner_text('#err')))
        r0 = f
        total = int(a.after * FPS)
        for i in range(total):
            png = shot()
            t = i / FPS
            if a.stills:
                for tag, tt in (('mid', 3.4), ('full', 10.5)):
                    if abs(t - tt) < 0.5 / FPS: Image.open(io.BytesIO(png)).save(f'{a.stills}-{tag}.png'); saved[tag] = png
        ff.stdin.close(); ff.wait()
        print(f'{f} frames, {f / FPS:.1f}s -> {a.out} (result at {r0 / FPS:.1f}s)')
        if a.stills and 'full' in saved:
            im = Image.open(io.BytesIO(saved['full'])); w, h = im.size
            # close crop around the middle of the portrait
            cw_, ch_ = int(w * 0.62), int(h * 0.42) if w < h else int(h * 0.62)
            if w < h: box = (int(w * 0.12), int(h * 0.2), int(w * 0.88), int(h * 0.2 + w * 0.76 * 1.15))
            else: box = (int(w * 0.5 - h * 0.36), int(h * 0.12), int(w * 0.5 + h * 0.36), int(h * 0.12 + h * 0.62))
            im.crop(box).save(f'{a.stills}-close.png')
        b.close()
finally:
    srv.terminate()
print('console errors:', errs)
