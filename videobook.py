#!/usr/bin/env python3
"""videobook - turn a screen recording of e-reader pages into Markdown.

Pipeline:
  1. Scan each video for "stable" stretches (a page sitting still on screen)
     and grab one sharp frame per stretch.
  2. OCR each page frame with Tesseract.
  3. Find regions that are not text (figures, photos, diagrams), crop them
     to image files and reference them inline.
  4. Drop repeated pages / overlapping lines, strip reader chrome
     ("Page 12 of 300", "Loc 1234", "3 mins left in chapter"), re-join
     paragraphs that were split across screens, and write book.md.

Usage:
  python videobook.py part1.mp4 part2.mp4 -o out
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np
import pytesseract

# --------------------------------------------------------------------------
# 1. Page capture
# --------------------------------------------------------------------------

THUMB_W = 480


def _thumb(frame: np.ndarray) -> np.ndarray:
    h, w = frame.shape[:2]
    small = cv2.resize(frame, (THUMB_W, max(1, int(h * THUMB_W / w))),
                       interpolation=cv2.INTER_AREA)
    return cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)


def _changed(a: np.ndarray, b: np.ndarray) -> float:
    """Fraction of thumbnail pixels that differ noticeably."""
    return float((cv2.absdiff(a, b) > 24).mean())


def _sharpness(frame: np.ndarray) -> float:
    return float(cv2.Laplacian(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY),
                               cv2.CV_64F).var())


def crop_frame(frame: np.ndarray, crop: tuple[float, float, float, float]) -> np.ndarray:
    top, bottom, left, right = crop
    h, w = frame.shape[:2]
    return frame[int(h * top): h - int(h * bottom), int(w * left): w - int(w * right)]


@dataclass
class Capture:
    video: str
    time: float
    frame: np.ndarray


def capture_pages(path: Path, crop, sample_fps: float, min_stable: float,
                  change_thresh: float, log) -> list[Capture]:
    """Return one frame for every stretch where the screen held still.

    Works on timestamps, not frame counts: phone screen recorders write no
    frames at all while the screen is still, so a page may be a single frame
    followed by a long gap.
    """
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise SystemExit(f"cannot open video: {path}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    min_gap = 1.0 / sample_fps

    captures: list[Capture] = []
    run: list[tuple[float, float, np.ndarray]] = []  # (sharpness, time, frame)
    run_ref = None      # thumbnail of the first frame of the current run
    run_start = 0.0
    last_kept = None    # thumbnail of the last page we kept

    def flush(end: float):
        nonlocal run, last_kept
        if run and end - run_start >= min_stable:
            # Prefer later frames: the first one after a change is often soft.
            best = max(run[1:] or run, key=lambda r: r[0])
            t = _thumb(best[2])
            if last_kept is None or _changed(t, last_kept) > change_thresh:
                captures.append(Capture(path.name, best[1], best[2]))
                last_kept = t
        run = []

    idx = examined = 0
    last_ts = -1.0
    ts = 0.0
    while cap.grab():
        ts = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000.0
        if idx and ts <= 0:
            ts = idx / fps  # container gave no timestamps
        idx += 1
        if ts - last_ts < min_gap - 1e-6:
            continue
        ok, frame = cap.retrieve()
        if not ok:
            break
        last_ts = ts
        examined += 1
        frame = crop_frame(frame, crop)
        t = _thumb(frame)
        if run_ref is None or _changed(t, run_ref) > change_thresh:
            flush(ts)               # the previous page lasted until now
            run_ref, run_start = t, ts
        if len(run) < 12:
            run.append((_sharpness(frame), ts, frame))
    flush(float("inf"))
    cap.release()
    log(f"  {path.name}: {idx} frames over {ts:.0f}s, {examined} examined "
        f"-> {len(captures)} pages")
    return captures


# --------------------------------------------------------------------------
# 2/3. OCR and figure detection
# --------------------------------------------------------------------------

@dataclass
class Block:
    kind: str                 # "text" | "heading" | "image"
    y: int
    text: str = ""
    lines: list[str] = field(default_factory=list)
    image: str = ""


def _normalise(frame: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return (gray with dark-on-light text, ink mask)."""
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    if np.median(gray) < 110:          # dark mode
        gray = 255 - gray
    bg = float(np.median(gray))        # works for white and sepia themes
    ink = (np.abs(gray.astype(np.int16) - bg) > 40).astype(np.uint8)
    return gray, ink


def ocr_words(gray: np.ndarray, lang: str) -> list[dict]:
    d = pytesseract.image_to_data(gray, lang=lang, config="--psm 3",
                                  output_type=pytesseract.Output.DICT)
    words = []
    for i, txt in enumerate(d["text"]):
        txt = txt.strip()
        if not txt:
            continue
        words.append(dict(
            text=txt, conf=float(d["conf"][i]),
            x=d["left"][i], y=d["top"][i], w=d["width"][i], h=d["height"][i],
            key=(d["block_num"][i], d["par_num"][i]), line=d["line_num"][i],
        ))
    return words


def find_figures(ink: np.ndarray, words: list[dict]) -> list[tuple[int, int, int, int]]:
    """Regions with lots of ink that OCR did not confidently read as text."""
    h, w = ink.shape
    good = [wd for wd in words if wd["conf"] >= 60 and len(wd["text"]) >= 2]
    line_h = float(np.median([wd["h"] for wd in good])) if good else h / 40

    # Erase confidently-read words; what remains is figure ink (plus specks).
    rest = ink.copy()
    for wd in good:
        if wd["h"] < 3 * line_h:  # a "word" far taller than a line is suspect
            p = 3
            rest[max(0, wd["y"] - p): wd["y"] + wd["h"] + p,
                 max(0, wd["x"] - p): wd["x"] + wd["w"] + p] = 0
    rest = cv2.morphologyEx(rest, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    k = max(5, int(line_h * 1.5))
    merged = cv2.dilate(rest, np.ones((k, k), np.uint8))
    n, _, stats, _ = cv2.connectedComponentsWithStats(merged, 8)

    boxes = []
    for i in range(1, n):
        x, y, bw, bh, _ = stats[i]
        x, y = x + k // 2, y + k // 2
        bw, bh = max(1, bw - k), max(1, bh - k)
        if bh < 3 * line_h or bw < 0.12 * w or bw * bh < 0.012 * w * h:
            continue
        if rest[y:y + bh, x:x + bw].mean() < 0.02:  # nearly empty: a rule/border
            continue
        boxes.append((x, y, bw, bh))

    # merge boxes that touch or overlap
    changed = True
    while changed:
        changed = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i], boxes[j]
                if (a[0] <= b[0] + b[2] + k and b[0] <= a[0] + a[2] + k and
                        a[1] <= b[1] + b[3] + k and b[1] <= a[1] + a[3] + k):
                    x0, y0 = min(a[0], b[0]), min(a[1], b[1])
                    x1 = max(a[0] + a[2], b[0] + b[2])
                    y1 = max(a[1] + a[3], b[1] + b[3])
                    boxes[i] = (x0, y0, x1 - x0, y1 - y0)
                    del boxes[j]
                    changed = True
                    break
            if changed:
                break
    return sorted(boxes, key=lambda b: b[1])


def analyse_page(frame: np.ndarray, lang: str, img_dir: Path, stem: str,
                 detect_images: bool) -> list[Block]:
    gray, ink = _normalise(frame)
    # Small recordings OCR much better upscaled.
    scale = 2 if gray.shape[0] < 1400 else 1
    big = cv2.resize(gray, None, fx=scale, fy=scale,
                     interpolation=cv2.INTER_CUBIC) if scale > 1 else gray
    words = ocr_words(big, lang)
    for wd in words:
        for key in ("x", "y", "w", "h"):
            wd[key] = wd[key] // scale

    figures = find_figures(ink, words) if detect_images else []
    blocks: list[Block] = []
    pad = 6
    H, W = gray.shape
    for n, (x, y, w, h) in enumerate(figures, 1):
        name = f"{stem}_{n}.png"
        crop = frame[max(0, y - pad): min(H, y + h + pad),
                     max(0, x - pad): min(W, x + w + pad)]
        cv2.imwrite(str(img_dir / name), crop)
        blocks.append(Block("image", y, image=name))

    def in_figure(wd):
        cx, cy = wd["x"] + wd["w"] / 2, wd["y"] + wd["h"] / 2
        return any(x <= cx <= x + w and y <= cy <= y + h for x, y, w, h in figures)

    words = [wd for wd in words if wd["conf"] >= 30 and not in_figure(wd)]
    if not words:
        return sorted(blocks, key=lambda b: b.y)
    body_h = float(np.median([wd["h"] for wd in words]))

    paras: dict[tuple, dict[int, list[dict]]] = {}
    for wd in words:
        paras.setdefault(wd["key"], {}).setdefault(wd["line"], []).append(wd)
    for key, lines in paras.items():
        line_txt, heights = [], []
        for ln in sorted(lines, key=lambda k: min(v["y"] for v in lines[k])):
            ws = sorted(lines[ln], key=lambda v: v["x"])
            line_txt.append(" ".join(v["text"] for v in ws))
            heights.append(max(v["h"] for v in ws))
        y = min(v["y"] for l in lines.values() for v in l)
        is_heading = (len(line_txt) <= 3 and np.median(heights) > 1.35 * body_h
                      and sum(map(len, line_txt)) < 120)
        blocks.append(Block("heading" if is_heading else "text", y,
                            lines=line_txt))
    return sorted(blocks, key=lambda b: b.y)


# --------------------------------------------------------------------------
# 4. Clean-up and stitching
# --------------------------------------------------------------------------

_TOKEN = r"""(?:
        page\s+\d+(?:\s+of\s+\d+)? |
        loc(?:ation)?\.?\s+\d+(?:\s+of\s+\d+)? |
        \d+\s*% |
        \d+\s+(?:min|mins|minute|minutes|hr|hrs|hour|hours)\b.*\bleft\b.* |
        learning\s+reading\s+speed.* |
        \d{1,2}:\d{2}(?:\s*[ap]m)?
    )"""
CHROME = re.compile(rf"^\W*{_TOKEN}(?:[\s·•|\-–—]+{_TOKEN})*\W*$", re.I | re.X)


CHROME_EDGE = re.compile(
    r"^\W*(?:page|loc(?:ation)?\.?)\s+\d+\s+of\s+\d+\W*"
    r"|\W*(?:page|loc(?:ation)?\.?)\s+\d+\s+of\s+\d+\W*$", re.I)


def strip_chrome(blocks: list[Block]) -> list[Block]:
    out = []
    for b in blocks:
        if b.kind != "image":
            # whole-line chrome, then a footer that OCR glued onto a text line
            b.lines = [CHROME_EDGE.sub("", l) for l in b.lines if not CHROME.match(l)]
            b.lines = [l for l in b.lines if l.strip()]
            if not b.lines:
                continue
        out.append(b)
    # A "page" with no real word on it is noise (blank screen, recorder UI).
    if not any(b.kind == "image" for b in out) and \
            not re.search(r"[^\W\d_]{3,}", " ".join(page_lines(out))):
        return []
    return out


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", s.lower())


def _similar(a: str, b: str) -> bool:
    a, b = _norm(a), _norm(b)
    if not a or not b:
        return False
    return a == b or difflib.SequenceMatcher(None, a, b).ratio() > 0.88


def page_lines(blocks: list[Block]) -> list[str]:
    return [l for b in blocks if b.kind != "image" for l in b.lines]


def drop_overlap(prev_lines: list[str], blocks: list[Block]) -> list[Block]:
    """Remove leading lines of this page that repeat the tail of the previous one."""
    cur = page_lines(blocks)
    best = 0
    for n in range(min(len(prev_lines), len(cur)), 0, -1):
        if all(_similar(a, b) for a, b in zip(prev_lines[-n:], cur[:n])):
            best = n
            break
    if not best:
        return blocks
    out, todo = [], best
    for b in blocks:
        if b.kind == "image" or todo == 0:
            if b.kind == "image" and todo > 0:
                continue  # image sat inside the repeated region
            out.append(b)
            continue
        take = min(todo, len(b.lines))
        b.lines = b.lines[take:]
        todo -= take
        if b.lines:
            out.append(b)
    return out


def flow(lines: list[str]) -> str:
    """Join OCR lines into one paragraph, healing end-of-line hyphenation."""
    text = ""
    for l in lines:
        if text.endswith("-") and len(text) > 1 and text[-2].isalpha() and l[:1].islower():
            text = text[:-1] + l
        else:
            text = (text + " " + l).strip()
    return text


SENT_END = re.compile(r"""[.!?:;…]["'”’)\]]*$""")


def build_markdown(pages: list[dict], img_rel: str) -> str:
    out: list[str] = []
    open_para = -1  # index in `out` of a paragraph that stopped mid-sentence
    for p in pages:
        out.append(f"<!-- screen {p['n']} | {p['video']} @ {p['stamp']} -->")
        for b in p["blocks"]:
            if b.kind == "image":
                out.append(f"![Figure from screen {p['n']}]({img_rel}/{b.image})")
                continue
            text = flow(b.lines)
            if b.kind == "heading":
                out.append(f"## {text}")
                open_para = -1
                continue
            if open_para >= 0 and text[:1].islower():
                # continues a paragraph cut by a page turn, a figure or an OCR split
                prev = out[open_para]
                if prev.endswith("-") and prev[-2:-1].isalpha():
                    out[open_para] = prev[:-1] + text
                else:
                    out[open_para] = prev + " " + text
            else:
                out.append(text)
                open_para = len(out) - 1
            if SENT_END.search(out[open_para]):
                open_para = -1
    return "\n\n".join(out) + "\n"


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def stamp(t: float) -> str:
    return f"{int(t // 60):02d}:{t % 60:04.1f}"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("videos", nargs="+", type=Path, help="video files, in reading order")
    ap.add_argument("-o", "--out", type=Path, default=Path("out"))
    ap.add_argument("--title", default="Book")
    ap.add_argument("--lang", default="eng", help="Tesseract language(s), e.g. eng+fra")
    ap.add_argument("--crop", default="0,0,0,0", metavar="T,B,L,R",
                    help="fractions to trim from top,bottom,left,right "
                         "(e.g. 0.05,0.06,0,0 to cut status bar and footer)")
    ap.add_argument("--sample-fps", type=float, default=10,
                    help="frames per second to inspect (default 10)")
    ap.add_argument("--min-stable", type=float, default=0.25,
                    help="seconds a page must hold still to count (default 0.25)")
    ap.add_argument("--change-thresh", type=float, default=0.004,
                    help="fraction of pixels that must change to count as a new page")
    ap.add_argument("--no-images", action="store_true", help="skip figure detection")
    ap.add_argument("--capture-only", action="store_true",
                    help="only save page screenshots (no OCR); useful for tuning --crop")
    args = ap.parse_args(argv)

    crop = tuple(float(v) for v in args.crop.split(","))
    if len(crop) != 4:
        ap.error("--crop needs four comma-separated fractions")
    log = lambda m: print(m, file=sys.stderr, flush=True)

    out = args.out
    pages_dir, img_dir = out / "pages", out / "images"
    for d in (pages_dir, img_dir):
        d.mkdir(parents=True, exist_ok=True)
        for old in d.glob("*.png"):
            old.unlink()

    log("Capturing pages...")
    captures: list[Capture] = []
    for v in args.videos:
        captures += capture_pages(v, crop, args.sample_fps, args.min_stable,
                                  args.change_thresh, log)
    if not captures:
        log("No stable pages found. Try lowering --min-stable.")
        return 1

    if args.capture_only:
        for i, c in enumerate(captures, 1):
            cv2.imwrite(str(pages_dir / f"screen_{i:04d}.png"), c.frame)
        log(f"Saved {len(captures)} screenshots to {pages_dir}")
        return 0

    log("Reading pages (OCR)...")
    pages: list[dict] = []
    prev_lines: list[str] = []
    dupes = 0
    for i, c in enumerate(captures, 1):
        n = len(pages) + 1
        stem = f"screen_{n:04d}"
        blocks = strip_chrome(analyse_page(c.frame, args.lang, img_dir, stem,
                                           not args.no_images))
        lines = page_lines(blocks)
        # Same page captured twice (pause, stutter, overlap between videos)?
        a, b = _norm(" ".join(prev_lines)), _norm(" ".join(lines))
        if a and b and difflib.SequenceMatcher(None, a, b).ratio() > 0.93:
            dupes += 1
            for blk in blocks:
                if blk.kind == "image":
                    (img_dir / blk.image).unlink(missing_ok=True)
            continue
        if not blocks:
            continue
        cv2.imwrite(str(pages_dir / f"{stem}.png"), c.frame)
        blocks = drop_overlap(prev_lines, blocks)
        prev_lines = lines
        pages.append(dict(n=n, video=c.video, time=c.time, stamp=stamp(c.time),
                          blocks=blocks))
        if i % 25 == 0:
            log(f"  {i}/{len(captures)}")

    md = f"# {args.title}\n\n" + build_markdown(pages, "images")
    (out / "book.md").write_text(md, encoding="utf-8")
    n_img = sum(b.kind == "image" for p in pages for b in p["blocks"])
    manifest = dict(
        title=args.title, videos=[v.name for v in args.videos],
        screens=len(pages), images=n_img, duplicates_dropped=dupes,
        words=len(md.split()),
        pages=[dict(screen=p["n"], video=p["video"], time=round(p["time"], 2),
                    screenshot=f"pages/screen_{p['n']:04d}.png",
                    images=[b.image for b in p["blocks"] if b.kind == "image"],
                    words=sum(len(l.split()) for l in page_lines(p["blocks"])))
               for p in pages],
    )
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))
    log(f"Done: {len(pages)} screens, {n_img} images, {dupes} duplicates dropped, "
        f"{manifest['words']} words -> {out / 'book.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
