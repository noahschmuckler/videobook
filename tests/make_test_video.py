#!/usr/bin/env python3
"""Build a synthetic "e-reader screen recording" to exercise videobook.py.

Pass --phone for instant page turns at a variable frame rate (no frames while
the screen is still), which is what phone screen recorders produce.

Writes <outdir>/part1.mp4, <outdir>/part2.mp4 and <outdir>/truth.txt.
The text is generated filler, so no real book is needed to test.
"""
import random
import sys
import textwrap
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 900, 1400, 30
SERIF = "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"
BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"
WORDS = ("the lantern keeper walked along a narrow harbour road while grey gulls "
         "circled above quiet boats and every window in town held a small warm "
         "light that flickered when wind came down from northern hills carrying "
         "rain salt and distant bells toward people who waited beside their doors "
         "for news about ships which had sailed many weeks before").split()


def sentence(rng):
    ws = [rng.choice(WORDS) for _ in range(rng.randint(8, 16))]
    return " ".join(ws).capitalize() + "."


def figure(rng, w=620, h=380):
    img = np.full((h, w, 3), 255, np.uint8)
    for y in range(h):  # gradient sky
        img[y, :] = (230 - y // 4, 190 - y // 5, 120 + y // 6)
    for _ in range(14):
        c = tuple(int(v) for v in rng.choices(range(30, 220), k=3))
        cv2.circle(img, (rng.randint(0, w), rng.randint(0, h)), rng.randint(20, 70), c, -1)
    cv2.rectangle(img, (0, 0), (w - 1, h - 1), (40, 40, 40), 3)
    return Image.fromarray(img)


def render_screens(rng, n_screens):
    body = ImageFont.truetype(SERIF, 30)
    head = ImageFont.truetype(BOLD, 48)
    small = ImageFont.truetype(SERIF, 20)
    # one continuous stream of wrapped lines, cut into screens wherever they fill up
    items = []
    for ch in range(1, 7):
        items.append(("head", f"Chapter {ch}"))
        for p in range(12):
            para = " ".join(sentence(rng) for _ in range(rng.randint(3, 6)))
            for ln in textwrap.wrap(para, 50):
                items.append(("line", ln))
            items.append(("gap", ""))
            if p == 3:
                items.append(("fig", figure(rng)))
    screens, truth, i = [], [], 0
    while i < len(items) and len(screens) < n_screens:
        img = Image.new("RGB", (W, H), (250, 248, 240))
        d = ImageDraw.Draw(img)
        y = 70
        while i < len(items):
            kind, val = items[i]
            need = {"head": 110, "line": 44, "gap": 22, "fig": 420}[kind]
            if y + need > H - 90:
                break
            if kind == "head":
                d.text((70, y + 20), val, font=head, fill=(20, 20, 20))
                truth.append(val)
            elif kind == "line":
                d.text((70, y), val, font=body, fill=(20, 20, 20))
                truth.append(val)
            elif kind == "fig":
                img.paste(val, ((W - val.width) // 2, y + 15))
                truth.append("[FIGURE]")
            y += need
            i += 1
        n = len(screens) + 1
        d.text((70, H - 50), f"Page {n * 2 - n // 3} of 310", font=small, fill=(120, 120, 120))
        d.text((W - 140, H - 50), f"{n}%", font=small, fill=(120, 120, 120))
        screens.append(cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR))
    return screens, truth


def write_video(path, screens, rng, instant=False, vfr=False):
    raw = path.with_suffix(".avi")
    vw = cv2.VideoWriter(str(raw), cv2.VideoWriter_fourcc(*"MJPG"), FPS, (W, H))
    prev = None
    for s in screens:
        if prev is not None and not instant:  # 5-frame slide transition
            for k in range(1, 6):
                off = int(W * k / 6)
                f = np.hstack([prev[:, off:], s[:, :off]])
                vw.write(f)
        for _ in range(rng.randint(24, 36)):  # ~1 second on screen
            vw.write(s)
        prev = s
    for _ in range(6):  # recording ends on something that is not a page
        vw.write(np.zeros_like(prev))
    vw.release()
    import subprocess
    # vfr: drop repeated frames, the way phone screen recorders do for a still screen
    filt = ["-vf", "mpdecimate", "-fps_mode", "vfr"] if vfr else []
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(raw), *filt,
                    "-c:v", "libx264", "-crf", "28", "-pix_fmt", "yuv420p", str(path)],
                   check=True)
    raw.unlink()


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "testdata")
    phone = "--phone" in sys.argv  # instant page turns + variable frame rate
    kw = dict(instant=phone, vfr=phone)
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(7)
    screens, truth = render_screens(rng, 40)
    half = len(screens) // 2
    # part 2 starts by repeating the last screen of part 1, as a real re-recording might
    write_video(out / "part1.mp4", screens[:half], rng, **kw)
    write_video(out / "part2.mp4", screens[half - 1:], rng, **kw)
    (out / "truth.txt").write_text("\n".join(truth) + "\n")
    print(f"{len(screens)} screens -> {out}")


if __name__ == "__main__":
    main()
