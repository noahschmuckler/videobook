# videobook

Turn a screen recording of e-reader pages into a Markdown file (plus cropped
figures) that you can hand to an LLM.

## Two ways to run it

- **In a browser, including on a phone:** the `docs/` folder is a static web
  app (GitHub Pages ready). Pick the videos, tap Start, download a zip. All
  processing happens on the device; nothing is uploaded.
- **On a computer:** the `videobook.py` command-line tool below.

Both use the same pipeline.

## What it does

1. **Finds pages.** Scans the video for stretches where the screen holds still
   and keeps the sharpest frame of each. Page-turn animations are skipped.
2. **Reads them.** Each page is OCR'd with Tesseract. Light, sepia and dark
   themes all work.
3. **Captures figures.** Anything with ink that OCR could not read as text
   (photos, diagrams, charts) is cropped to `images/` and referenced inline.
4. **Cleans up.** Removes reader chrome (`Page 12 of 300`, `Loc 1234`, `37%`,
   `3 mins left in chapter`, clock), drops pages captured twice and lines that
   repeat between screens, and re-joins paragraphs and hyphenated words that
   were cut by a page turn.

It does not rely on the reader's page numbers. Screens are simply numbered in
the order they appear.

## Install

```sh
# Tesseract OCR engine
brew install tesseract          # macOS
sudo apt install tesseract-ocr  # Debian/Ubuntu
# Windows: https://github.com/UB-Mannheim/tesseract/wiki

pip install -r requirements.txt
```

## Use

```sh
python videobook.py part1.mp4 part2.mp4 -o out --title "My Book"
```

List the videos in reading order. Output:

```
out/
  book.md          the whole book, one file
  images/          cropped figures referenced from book.md
  pages/           one screenshot per captured screen (for spot-checking)
  manifest.json    screen -> video timestamp, word counts, images
```

`book.md` contains a comment before each screen, e.g.
`<!-- screen 42 | part1.mp4 @ 00:51.3 -->`, so you (or the LLM) can point back
to the exact moment in the recording.

### Handing it to an LLM

- Text only: upload `book.md`.
- With figures: upload `book.md` together with the `images/` folder (zip `out/`
  minus `pages/`), or attach the specific figures you want to discuss.
- If OCR struggles on a page (tables, equations), attach its screenshot from
  `pages/`; vision models read those directly.

### Tuning

| Option | When to use it |
| --- | --- |
| `--capture-only` | Just save the screenshots first, to check every page was caught and pick a crop. |
| `--crop T,B,L,R` | Trim fractions of the frame, e.g. `--crop 0.05,0.07,0,0` to cut a status bar and footer. Do this if chrome leaks into the text. |
| `--min-stable 0.15` | Pages are being missed (flipped faster than about 3 per second). |
| `--change-thresh 0.002` | Two nearly identical pages are being merged. Raise it if one page is captured several times. |
| `--lang eng+fra` | Other languages (install the matching Tesseract language pack). |
| `--no-images` | Skip figure detection. |

A quick sanity check: `manifest.json` reports the number of screens; it should
be close to the number of page turns you recorded.

## Testing without a book

```sh
python tests/make_test_video.py testdata        # synthetic two-part recording
# add --phone for instant page turns at a variable frame rate, like a phone recorder
python videobook.py testdata/part1.mp4 testdata/part2.mp4 -o out
python tests/check.py testdata/truth.txt out/book.md
```

## Testing the web app

```sh
node tests/browser_test.js <dir with part1.webm, part2.webm> <output dir>
```

Runs the page in headless Chromium (needs Playwright) and saves `book.md`,
the zip and UI screenshots.

## Limits

- OCR is very good on clean screen text but not perfect; expect the odd wrong
  character, and italics/bold are not preserved.
- Headings are guessed from font size. Tables and equations come out as plain
  text or get captured as images.
- A figure split across two screens becomes two images.
