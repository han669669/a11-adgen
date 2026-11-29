#!/usr/bin/env python3
"""Lock measure: check that a render kept the real size and shape of the locked product.

Why (owner, 30-11-2026, Intact One Care engine v1 batch): the product must keep its real dimensions ("what i see will be
what i get if i were to purchase this product"). A render from a product-lock skeleton can still change the product a
little: one draft made the unit 3.8% too narrow, and one final moved its base about 3 mm up (the owner circled it). The
eye does not see a small drift at once, so measure each draft and final against its lock before you show it.

The script finds each side of the locked product (left, right, top and base) in the render, by matching the edges of a
band along that side of the lock. From the four sides it gives the product's width and height in the render against the
lock, and the shift of each side. It stops with a message when the width or the height differs from the lock by more
than --tol (the narrow unit gave -3.4%; the approved renders -0.6% to +0.5%), and when it cannot find a side (then check
by eye). It warns when the base moved from the
lock's base line by more than 0.5% of the product's height (the circled base moved about 0.9%).

  python3 scripts/lock_measure.py --lock <skeleton> (--mask <mask> | --white <same plan on white>) --render <render> \\
      [--tol 0.01] [--band 0.15] [--search 0.06]

--lock is the product-lock skeleton that the render was made from (scripts/product_lock.py layout). The product's place
comes from --mask (a grey PNG the size of the lock: white = product, from `product_lock.py cutout` placed as in the plan)
or from --white: the same plan laid out again with a white backdrop ("background": "FFFFFF"), when --lock has a black
one. A render of another size with the same shape (1536x1920 against 1024x1280) is scaled to the lock first.

To fix a drift: a remap of only the product rows or columns back to the lock (cv2.remap or a resize of the strip), with
the rest of the picture unchanged, or a new render. Then measure again.

Needs Python 3 with Pillow and numpy (scripts/requirements.txt).
"""
import argparse
import sys

import numpy as np
from PIL import Image, ImageFilter

FORMATS = ["JPEG", "PNG", "WEBP"]
WORK_W = 1024  # every picture is measured at this width
MIN_SCORE = 0.3  # an edge match below this is not a match
BASE_WARN = 0.005  # a base that moved more than this share of the product's height gets a warning: check the floor contact


def load(path, what):
    try:
        return Image.open(path, formats=FORMATS)
    except Exception as e:  # noqa: BLE001 - any read error stops the script with its reason
        sys.exit(f"cannot read {what} {path}: {e}")


def gray(im, size):
    g = im.convert("L")
    return g if g.size == size else g.resize(size, Image.LANCZOS)


def edges(g):
    """Gradient size of the softened picture: high on an edge, near 0 on a smooth area."""
    a = np.asarray(g.filter(ImageFilter.GaussianBlur(1.5)), np.float32)
    gy, gx = np.gradient(a)
    return np.hypot(gx, gy)


def product_mask(a, size):
    if a.mask:
        m = np.asarray(gray(load(a.mask, "the mask"), size), np.float32) / 255
    else:
        black = np.asarray(load(a.lock, "the lock").convert("RGB").resize(size, Image.LANCZOS), np.float32)
        white = np.asarray(load(a.white, "the white layout").convert("RGB").resize(size, Image.LANCZOS), np.float32)
        m = 1 - (white - black).mean(axis=2) / 255  # a product pixel is the same on both backdrops
    return m > 0.5


def best_shift(t, r, box, search):
    """The shift (dx, dy) of box in the lock edges t that best matches the render edges r, and its correlation."""
    x0, y0, x1, y1 = box
    tp = t[y0:y1, x0:x1]
    tp = tp - tp.mean()
    tn = np.sqrt((tp * tp).sum())
    if tn < 1e-6:
        return None
    H, W = r.shape

    def score(dx, dy):
        if x0 + dx < 0 or y0 + dy < 0 or x1 + dx > W or y1 + dy > H:
            return -1.0
        p = r[y0 + dy:y1 + dy, x0 + dx:x1 + dx]
        p = p - p.mean()
        pn = np.sqrt((p * p).sum())
        return -1.0 if pn < 1e-6 else float((tp * p).sum() / (tn * pn))

    best = (-2.0, 0, 0)
    for dy in range(-search, search + 1, 2):  # a coarse pass on every second shift, then the shifts around the best one
        for dx in range(-search, search + 1, 2):
            s = score(dx, dy)
            if s > best[0]:
                best = (s, dx, dy)
    _, cx, cy = best
    for dy in range(cy - 1, cy + 2):
        for dx in range(cx - 1, cx + 2):
            s = score(dx, dy)
            if s > best[0]:
                best = (s, dx, dy)
    return best


def measure(lock, mask, render, band=0.15, search=0.06):
    """The four sides of the product in the render against the lock, at WORK_W wide. Returns a dict, or exits 2."""
    W = WORK_W
    H = round(lock.height * W / lock.width)
    if abs(render.width / render.height - lock.width / lock.height) > 0.01:
        sys.exit(f"the render ({render.width}x{render.height}) does not have the shape of the lock ({lock.width}x{lock.height})")
    t = edges(gray(lock, (W, H)))
    r = edges(gray(render, (W, H)))
    ys, xs = np.nonzero(mask)
    if len(xs) < 100:
        sys.exit("the mask holds no product: check --mask or --white")
    x0, x1, y0, y1 = int(xs.min()), int(xs.max()) + 1, int(ys.min()), int(ys.max()) + 1
    w, h = x1 - x0, y1 - y0
    pad = max(4, round(0.03 * max(w, h)))
    s = max(6, round(search * max(w, h)))
    bw, bh = max(8, round(band * w)), max(8, round(band * h))
    cl = lambda b: (max(0, b[0]), max(0, b[1]), min(W, b[2]), min(H, b[3]))  # noqa: E731
    boxes = {
        "left": cl((x0 - pad, y0, x0 + bw, y1)),
        "right": cl((x1 - bw, y0, x1 + pad, y1)),
        "top": cl((x0, y0 - pad, x1, y0 + bh)),
        "base": cl((x0, y1 - bh, x1, y1 + pad)),
    }
    out = {"box": (x0, y0, x1, y1), "size": (W, H)}
    for side, b in boxes.items():
        got = best_shift(t, r, b, s)
        if got is None or got[0] < MIN_SCORE:
            sys.exit(f"cannot find the product's {side} side in the render (edge match {got[0] if got else 0:.2f}, under {MIN_SCORE}): "
                     "the render moved or redrew the product; check it by eye against the lock")
        out[side] = got
    width = (w + out["right"][1] - out["left"][1]) / w - 1
    height = (h + out["base"][2] - out["top"][2]) / h - 1
    out["width"], out["height"] = width, height
    return out


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--lock", required=True, help="the product-lock skeleton the render was made from")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--mask", help="a grey PNG the size of the lock: white = the product")
    g.add_argument("--white", help="the same plan laid out on a white backdrop, when --lock has a black one")
    p.add_argument("--render", required=True, help="the draft or final to measure")
    p.add_argument("--tol", type=float, default=0.01, help="the largest change of the product's width or height, x the lock (default 1%%)")
    p.add_argument("--band", type=float, default=0.15, help="the band along each side that is matched, x the product's width or height")
    p.add_argument("--search", type=float, default=0.06, help="the largest shift of a side that is looked for, x the product's size")
    a = p.parse_args(argv)
    if not (0 < a.tol < 0.2 and 0.05 <= a.band <= 0.5 and 0.01 <= a.search <= 0.2):
        sys.exit("--tol must be more than 0 and less than 0.2, --band from 0.05 to 0.5, --search from 0.01 to 0.2")
    lock = load(a.lock, "the lock")
    H = round(lock.height * WORK_W / lock.width)
    m = measure(lock, product_mask(a, (WORK_W, H)), load(a.render, "the render"), a.band, a.search)
    x0, y0, x1, y1 = m["box"]
    for side in ("left", "right", "top", "base"):
        sc, dx, dy = m[side]
        print(f"{side}: shift x {dx:+d} px, y {dy:+d} px (edge match {sc:.2f})")
    print(f"product in the lock: {x1 - x0} x {y1 - y0} px at {WORK_W} px wide")
    print(f"width {100 * m['width']:+.1f}%, height {100 * m['height']:+.1f}% against the lock")
    base = m["base"][2] / (y1 - y0)
    if abs(base) > BASE_WARN:
        print(f"warning: the base moved {m['base'][2]:+d} px ({100 * base:+.1f}% of the product's height) from the lock's base line. "
              "Check the base at full size: it stands on the floor, with a real contact shadow (house rule WI19)")
    bad = [f"{k} {100 * m[k]:+.1f}%" for k in ("width", "height") if abs(m[k]) > a.tol]
    if bad:
        sys.exit(f"the product changed size: {', '.join(bad)} (more than {100 * a.tol:.1f}%). Fix it in code (a remap of the product "
                 "back to the lock) or render again, then measure again")
    print("ok: the product keeps the size of its lock")


if __name__ == "__main__":
    main()
