#!/usr/bin/env python3
"""Compare book.md against the synthetic ground truth. Usage: check.py truth.txt book.md"""
import difflib, re, sys
truth = open(sys.argv[1]).read()
md = open(sys.argv[2]).read()
md = re.sub(r"<!--.*?-->", "", md)
figs = len(re.findall(r"!\[[^\]]*\]\([^)]*\)", md))
md = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", md)
tw = re.findall(r"[a-z0-9]+", truth.replace("[FIGURE]", "").lower())
mw = re.findall(r"[a-z0-9]+", md.lower().replace("# book", "", 1))
ratio = difflib.SequenceMatcher(None, tw, mw, autojunk=False).ratio()
print(f"truth words {len(tw)}, output words {len(mw)}, word match {ratio:.4f}")
print(f"figures: truth {truth.count('[FIGURE]')}, output {figs}")
leak = re.findall(r"page \d+ of \d+", md.lower())
print(f"footer leaks: {len(leak)}")
sys.exit(0 if ratio > 0.98 and figs == truth.count("[FIGURE]") and not leak else 1)
