#!/usr/bin/env python3
"""Cut the subject out of a photo and write assets/portrait.png (RGBA).

    python3 prep.py path/to/photo.jpg
    python3 prep.py photo.jpg --model u2net_human_seg --out assets/portrait.png

The alpha channel is the subject mask (rembg). The page uses it so the
background is pure black and the subject pops. Needs:
    pip install --user --break-system-packages rembg onnxruntime scipy pillow numpy
"""
import argparse, os, sys
import numpy as np
from PIL import Image, ImageOps, ImageFilter
from scipy import ndimage as ndi

HERE = os.path.dirname(os.path.abspath(__file__))


def clean_mask(a, keep_ratio=0.15):
    """a: float 0..1. Keep large blobs, fill holes, trim 1px halo, feather."""
    hard = a > 0.5
    lab, n = ndi.label(hard)
    if n > 1:
        sizes = ndi.sum(hard, lab, range(1, n + 1))
        keep = [i + 1 for i, s in enumerate(sizes) if s >= keep_ratio * sizes.max()]
        hard = np.isin(lab, keep)
    hard = ndi.binary_fill_holes(hard)
    hard = ndi.binary_erosion(hard, iterations=1)
    soft = ndi.gaussian_filter(hard.astype(np.float32), 0.9)
    return np.clip(soft * 1.15 - 0.05, 0, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("photo")
    ap.add_argument("--out", default=os.path.join(HERE, "assets", "portrait.png"))
    ap.add_argument("--model", default="u2net_human_seg",
                    help="rembg model: u2net_human_seg (default, best for people), isnet-general-use, u2net ...")
    ap.add_argument("--max", type=int, default=1800, help="longest side in px")
    ap.add_argument("--pad", type=float, default=0.04, help="black margin around subject (fraction)")
    ap.add_argument("--matting", action="store_true", help="alpha matting (slower, finer hair)")
    a = ap.parse_args()

    try:
        from rembg import remove, new_session
    except ImportError:
        sys.exit("rembg missing: pip install --user --break-system-packages rembg onnxruntime")

    img = ImageOps.exif_transpose(Image.open(a.photo)).convert("RGB")
    if max(img.size) > a.max:
        s = a.max / max(img.size)
        img = img.resize((round(img.width * s), round(img.height * s)), Image.LANCZOS)
    print(f"input {img.size}, model {a.model}")

    sess = new_session(a.model)
    kw = dict(alpha_matting=True, alpha_matting_foreground_threshold=240,
              alpha_matting_background_threshold=15, alpha_matting_erode_size=8) if a.matting else {}
    cut = remove(img, session=sess, **kw).convert("RGBA")
    alpha = np.asarray(cut)[..., 3].astype(np.float32) / 255
    alpha = clean_mask(alpha)

    rgb = np.asarray(img).astype(np.float32)
    ys, xs = np.where(alpha > 0.5)
    if len(xs) == 0:
        sys.exit("rembg found no subject")
    h, w = alpha.shape
    # crop to subject; pad all sides except where the subject runs off the photo edge
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    px, py = int(a.pad * (x1 - x0)), int(a.pad * (y1 - y0))
    X0 = x0 - px if x0 > 2 else 0
    X1 = x1 + px if x1 < w - 2 else w
    Y0 = y0 - py if y0 > 2 else 0
    Y1 = y1 + py if y1 < h - 2 else h
    out = np.zeros((Y1 - Y0, X1 - X0, 4), np.uint8)
    # pad if the padded box leaves the photo
    full = np.zeros((h, w, 4), np.uint8)
    full[..., :3] = (rgb * alpha[..., None]).astype(np.uint8)   # black background
    full[..., 3] = (alpha * 255).astype(np.uint8)
    out = full[max(Y0, 0):Y1, max(X0, 0):X1]
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    Image.fromarray(out, "RGBA").save(a.out, optimize=True)
    print(f"wrote {a.out} {out.shape[1]}x{out.shape[0]}, subject coverage {(alpha>0.5).mean()*100:.0f}%")


if __name__ == "__main__":
    main()
