# ASCII live portrait

Type an X handle or drop a photo and get a living ASCII portrait: characters fade in by brightness over about 6 seconds, then keep shimmering inside their own density bucket so the face stays readable. Everything runs in the browser. Static files plus one small Vercel function.

**Live:** https://ascii-portrait-five.vercel.app

## Run locally

```
node dev-server.mjs 3000      # or: npm run dev
# open http://localhost:3000
```

The dev server serves the static files and `/api/avatar`, the same as Vercel. Any static server also works (`python3 -m http.server`), but then the `/api/avatar` fallback is missing. The page must be served over http, not opened as `file://`.

Deep link: `/?u=paulg` looks up the handle straight away.

## How the handle lookup works

1. The browser calls `https://unavatar.io/x/<handle>?json&fallback=false` (CORS is open). It returns the `pbs.twimg.com/profile_images/..._400x400.jpg` URL, which is the 400x400 original.
2. A 404 means unknown handle. A URL containing `default_profile` means the account still has the default avatar. Both give a clear message. A 429 gives a rate limit message.
3. The browser fetches the `_400x400` image as a blob. If that fails it falls back to unavatar's image endpoint.
4. If the browser cannot reach unavatar at all (blocker, CORS, network), it falls back to `/api/avatar?handle=...`, a Node function that does the same lookup server-side and returns the image bytes. Set `UNAVATAR_API_KEY` in the Vercel project settings if you expect traffic, because the free tier has a small per-IP rate limit and the proxy shares one IP.

Tested here: a real handle returns the 400x400 image, an unknown handle shows "No X account found", a malformed handle is rejected before any request.

## Upload and background removal

Drop an image on the page, use the file picker, or paste. The photo is decoded and processed in the browser and never uploaded.

Background removal is optional and lazy. The toggle on the landing page, or the "Cut out" button on the result screen, loads `@imgly/background-removal` 1.7.0 from jsDelivr, which downloads a roughly 44 MB quantised model once (cached by the browser) and runs it on the device with an honest progress bar. Without it, dark parts of the picture simply stay black, and Invert helps with light backgrounds. Measured in headless Chromium with a warm cache: about 11 seconds for the whole cut-out of a 1358x1800 photo, single threaded.

## Controls

Result screen buttons: Replay, Density, Invert, Cut out, Frame (Fill, 9:16, 1:1, 16:9), Download PNG, Record clip (MediaRecorder on the canvas: reveal plus 4 seconds of shimmer, saved as webm, or mp4 on Safari), Try another.

Keys: `R` replay, `Space` pause the shimmer, `I` invert, `B` cut out, arrow up and down contrast, arrow left and right gamma, `E` edge strength.

URL params: `u` (handle), `density` (0 to 1), `cols`, `reveal` (seconds, default 6), `delay`, `tick` (shimmer ticks per second, 15), `shimmer` (fraction of cells that swap per tick, 0.14), `contrast`, `gamma`, `edge`, `local`, `invert=1`, `cut=1`, `clean=1` (hide all UI chrome), `dpr`.

## How it works

`script.js` is the engine (`AsciiPortrait.create(canvas)`). One WebGL2 draw call per frame:

- Glyph atlas from Geist Mono (falls back to system monospace). Each glyph's ink density is measured, glyphs are sorted by it and grouped into 12 density buckets.
- Per cell: tone (contrast, gamma, local contrast and unsharp edge enhancement), a mask, a reveal time from the brightness rank, and a random variant. The shader picks the glyph from the tone's bucket using the variant, so a swap never changes the brightness class. Each glyph also gets its own grey level.
- Shimmer: every tick (15 Hz) about 14 percent of cells re-roll their variant.

`app.js` is the landing page, lookup, cut-out, controls and export. `api/avatar.js` is the fallback proxy.

## Offline clips and swapping the offline photo

`prep.py` cuts out a subject with rembg (u2net_human_seg) and writes `assets/portrait.png`, which is the demo behind the landing page:

```
python3 prep.py path/to/photo.jpg
```

Needs `pip install --user --break-system-packages rembg onnxruntime scipy pillow numpy`.

`shoot.py` records the real site flow headlessly on a virtual clock (landing, handle typed, lookup, reveal, shimmer). Needs `pip install playwright` and system Chrome:

```
python3 shoot.py 9x16 shots/reel-9x16.mp4 --handle paulg --stills shots/still
python3 shoot.py 16x9 shots/x-16x9.mp4 --handle paulg
```

Pass your own handle with `--handle`. Outputs: `shots/reel-9x16.mp4` (1080x1920), `shots/x-16x9.mp4` (1920x1080), stills in `shots/`.

## Deploy

Vercel-ready: no build step. `vercel.json` sets caching and security headers, `api/avatar.js` becomes a serverless function. Deploy with `vercel` from this folder. Put the live link at the top of this README afterwards.

## Credits

- Placeholder demo photo behind the landing page: Katharine Hepburn MGM publicity photograph, public domain, restored by Adam Cuerden. https://commons.wikimedia.org/wiki/File:Katharine_Hepburn_publicity_photograph.jpg
- Fonts: Geist and Geist Mono (SIL OFL 1.1), in `fonts/`.
- Profile pictures come from X through unavatar.io. The demo clips use the public profile picture of @paulg, fetched through that same lookup.
- Background removal: @imgly/background-removal (browser), rembg (offline).
