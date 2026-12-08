#!/usr/bin/env python3
"""Tesseract OCR engine for scripts glm-ocr cannot read (Devanagari: Sanskrit, Hindi, ...).

Writes the same pair batch-ocr.mjs writes, so convey ocr-collect homes it unchanged:
  <base>.txt      pages joined as "=== Page N ===\n<text>" (ocrquality.py reads these markers)
  <base>_ocr.pdf  searchable PDF (tesseract's per-page image+text PDFs, merged)

CPU only: never touches the Metal GPU, so the mail model and glm-ocr are not slowed.

Usage: python3 tesseract-ocr.py input.pdf output_dir --lang san+hin [--dpi 300]
Born 2026-12-08 after glm-ocr looped 23 h on the Rig-Veda bhashya; see
merlib-dump/articles/MASTER-OCR-LEDGER.md ("Vedic batch PULLED from glm-ocr").
"""
import os
import subprocess
import sys
import tempfile

import fitz  # PyMuPDF

TESS = "/opt/homebrew/bin/tesseract"


def main():
    a = sys.argv[1:]
    if len(a) < 2:
        sys.exit("usage: tesseract-ocr.py input.pdf output_dir --lang san+hin [--dpi 300]")
    pdf, out = a[0], a[1]
    lang = a[a.index("--lang") + 1] if "--lang" in a else "san+hin"
    dpi = int(a[a.index("--dpi") + 1]) if "--dpi" in a else 300
    os.makedirs(out, exist_ok=True)
    base = os.path.splitext(os.path.basename(pdf))[0]
    doc = fitz.open(pdf)
    n = doc.page_count
    merged = fitz.open()
    texts = []
    # tesseract on the Mini cannot open files under /tmp: work beside the output.
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        for i in range(n):
            # grayscale JPEG: tesseract embeds its input image in the page PDF; PNG made ~7 MB/page.
            png = os.path.join(tmp, "p.jpg")
            doc[i].get_pixmap(dpi=dpi, colorspace=fitz.csGRAY).save(png, jpg_quality=70)
            stem = os.path.join(tmp, "p")
            r = subprocess.run([TESS, png, stem, "-l", lang, "txt", "pdf"],
                               capture_output=True, text=True)
            txt = ""
            if r.returncode == 0:
                with open(stem + ".txt", encoding="utf-8", errors="replace") as f:
                    txt = f.read().strip()
                with fitz.open(stem + ".pdf") as pg:
                    merged.insert_pdf(pg)
            else:
                print(f"  page {i+1}: tesseract failed: {r.stderr.strip()[:200]}", flush=True)
                merged.insert_pdf(doc, from_page=i, to_page=i)
            texts.append(f"=== Page {i+1} ===\n{txt}")
            print(f"  Page {i+1}/{n}: {len(txt)} chars ({lang})", flush=True)
    with open(os.path.join(out, f"{base}.txt"), "w", encoding="utf-8") as f:
        f.write("\n\n".join(texts))
    merged.save(os.path.join(out, f"{base}_ocr.pdf"), garbage=3, deflate=True)
    print(f"  DONE: {n} pages -> {base}.txt + {base}_ocr.pdf", flush=True)


if __name__ == "__main__":
    main()
