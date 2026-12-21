#!/usr/bin/env node
/**
 * Batch OCR — headless GLM-OCR for all PDFs in a folder.
 *
 * Usage:
 *   node batch-ocr.mjs /path/to/pdf-folder [--output /path/to/output]
 *
 * Requires GLM-OCR running locally (MLX on :8080 or Ollama on :11434).
 * Produces for each PDF:
 *   - <name>_ocr.pdf   (original PDF with invisible OCR text layer)
 *   - <name>.pdfws     (project file, reloadable in PDF Workshop)
 */

import fs from "fs";
import os from "os";
import path from "path";
import { execSync } from "child_process";
import { createCanvas, loadImage } from "canvas";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

// Disable worker for Node.js — point to actual worker file
import { fileURLToPath } from "url";
import { createRequire } from "module";
const __require = createRequire(import.meta.url);
const workerPath = __require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs");
GlobalWorkerOptions.workerSrc = new URL(`file://${workerPath}`).href;

// --- Config ---
// The MLX VISION server (Metal GPU), :8081 — NOT :8080. :8080 runs mlx_lm.server (TEXT,
// Qwen3-14B-MLX-4bit); it advertises GLM-OCR in /v1/models but cannot serve a vision model,
// so asking it silently dropped every OCR through to Ollama-on-CPU (0 OK / 119 FAILED,
// ~6 cores for 4.5h, 2026-08-11). Vision lives on :8081 via mlx_vlm.server.
const MLX_URL = process.env.OCR_MLX_URL || "http://localhost:8081/chat/completions";
const OLLAMA_URL = process.env.OCR_OLLAMA_URL || "http://localhost:11434/api/generate";
const OCR_PROMPT =
  "OCR this image. Extract ALL text preserving the original formatting, paragraphs, tables, and formulas. Output only the extracted text.";
const HEARTBEAT_PATH = path.join(
  process.env.HOME || "/Users/esaruoho",
  "work/comms/queue/ocr-heartbeat.json",
);

const HOST = os.hostname().split(".")[0];

function writeHeartbeat(state) {
  try {
    // Stamp host so fleet peers attribute this OCR job to its real machine —
    // the heartbeat is Syncthing-shared, so without it every Mac claims it.
    state.host = HOST;
    fs.writeFileSync(HEARTBEAT_PATH, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // Heartbeat is best-effort; never fail a job because of it
  }
}

// --- Crash locator (2026-12-08) ---
// An async pdf.js error once killed the worker after "359 pages" with no hint of where it died.
// OCR_AT always holds the current file / page / step; any uncaught error prints it before exit.
const OCR_AT = { file: "?", page: 0, of: 0, step: "start" };
function crashHere(kind, err) {
  const where = `file=${OCR_AT.file} page=${OCR_AT.page}/${OCR_AT.of} step=${OCR_AT.step}`;
  console.error(`\nOCR CRASHED (${kind}) at ${where}: ${err && err.message ? err.message.split("\n")[0] : err}`);
  process.exit(1);
}
process.on("uncaughtException", (e) => crashHere("uncaughtException", e));
process.on("unhandledRejection", (e) => crashHere("unhandledRejection", e));

// --- Helpers ---
function arrayBufferToBase64(buffer) {
  return Buffer.from(buffer).toString("base64");
}

async function renderPageToBase64(pdfDoc, pageNum, scale = 2) {
  OCR_AT.page = pageNum; OCR_AT.step = "pdfjs-render";
  const page = await pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext("2d");

  await page.render({
    canvasContext: ctx,
    viewport,
  }).promise;

  OCR_AT.step = "ocr-model";
  // canvas.toBuffer returns a PNG Buffer
  return canvas.toBuffer("image/png").toString("base64");
}

async function tryMlx(base64Data) {
  try {
    const res = await fetch(MLX_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "mlx-community/GLM-OCR-bf16",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${base64Data}` } },
              { type: "text", text: OCR_PROMPT },
            ],
          },
        ],
        max_tokens: 4096,
        temperature: 0,
      }),
      // NOTE: mlx-vlm 0.4.4 IGNORES repetition_penalty on GLM-OCR, so this path cannot be
      // made loop-safe by sampling alone — the num_predict cap above only bounds the damage.
      // MLX is opt-in (OCR_ALLOW_MLX=1); default is Ollama, which honours repeat_penalty.
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) return { text: null, error: `HTTP ${res.status} ${res.statusText}` };
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content ?? null;
    return { text, error: text ? null : "empty completion" };
  } catch (e) {
    return { text: null, error: `${e.name}: ${e.message}` };
  }
}

// GPU-YIELD v1 (2026-11-20). The cloudcity-llm mailer's MLX brain (Qwen3-4B, :8080) shares the Mini's
// one Metal GPU with this OCR; while OCR ran, a 2-token MLX reply took 330s+, so every mail dropped its
// MLX section. The mailer now writes OCR_YIELD_FILE (JSON {until: epoch-ms, by}) while it writes that
// section; between pages we wait while it is fresh. Anti-starvation (the 21h stall that got page-level
// preemption reverted in e09ae27): every flag expires by itself (wait capped at OCR_YIELD_MAX_MS), and
// after any yield at least OCR_YIELD_MIN_PAGES pages run before we yield again.
const OCR_YIELD_FILE = process.env.OCR_YIELD_FILE || path.join(os.homedir(), ".cache/cloudcity/ocr-gpu-yield.json");
const OCR_YIELD_MAX_MS = Number(process.env.OCR_YIELD_MAX_MS || 15 * 60 * 1000);
const OCR_YIELD_MIN_PAGES = Number(process.env.OCR_YIELD_MIN_PAGES || 3);
let pagesSinceYield = Infinity;
async function gpuYield() {
  if (pagesSinceYield < OCR_YIELD_MIN_PAGES) { pagesSinceYield++; return; }
  const start = Date.now();
  let said = false;
  for (;;) {
    let until = 0, by = "?";
    try { const j = JSON.parse(fs.readFileSync(OCR_YIELD_FILE, "utf8")); until = Number(j.until) || 0; by = j.by || "?"; }
    catch { until = 0; }
    if (until <= Date.now() || Date.now() - start >= OCR_YIELD_MAX_MS) break;
    if (!said) { process.stdout.write(` [yielding GPU to ${by}]`); said = true; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (said) { process.stdout.write(` [resumed after ${Math.round((Date.now() - start) / 1000)}s]`); pagesSinceYield = 1; }
  else pagesSinceYield++;
}

async function tryOllama(base64Data, optOverride = {}) {
  try {
    const res = await fetch(OLLAMA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "glm-ocr:latest",
        prompt: OCR_PROMPT,
        images: [base64Data],
        stream: false,
        // Anti-repetition-loop sampling (2026-11-04, Lüst-Schlüter page-10 bug): the
        // Modelfile defaults (pure-greedy, repeat_penalty ~1.1, uncapped num_predict) let
        // equation-dense pages fall into a `\frac{}` loop that runs for thousands of tokens.
        // Ollama's llama.cpp sampler HONOURS these (unlike mlx-vlm 0.4.4).
        options: {
          repeat_penalty: 1.3,
          temperature: 0.1,
          top_p: 0.8,
          top_k: 20,
          num_predict: 4096,
          ...optOverride,
        },
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) return { text: null, error: `HTTP ${res.status} ${res.statusText}` };
    const data = await res.json();
    const text = data.response ?? null;
    return { text, error: text ? null : "empty response" };
  } catch (e) {
    return { text: null, error: `${e.name}: ${e.message}` };
  }
}

// How many times a single page is retried before it is given up on, and how many
// CONSECUTIVE pages may be given up on before the whole run aborts.
//
// 2026-08-11: a 160-page book ran for 4.5 HOURS producing 0 OK / 119 FAILED, pinning
// ~6 CPU cores the entire time, because (a) every page got exactly one attempt, (b) the
// backends swallowed their errors with a bare `catch { return null }`, so the log said
// only "FAILED" with no reason, and (c) nothing ever gave up — it would happily have
// burned all 160 pages to write an empty file. A broken backend is now detected in
// ~25 failed calls instead of ~160, and the REASON is printed.
// Empty-result gate thresholds (see the gate before the .txt write). A page counts as
// having text above MIN_PAGE_CHARS non-whitespace chars; a document must clear MIN_DOC_CHARS
// in total. Deliberately low — the target is 'literally nothing', not 'a thin page'.
const MIN_PAGE_CHARS = Number(process.env.OCR_MIN_PAGE_CHARS || 20);
const MIN_DOC_CHARS = Number(process.env.OCR_MIN_DOC_CHARS || 200);

const MAX_PAGE_ATTEMPTS = Number(process.env.OCR_PAGE_ATTEMPTS || 5);
const ABORT_AFTER_CONSECUTIVE_FAILS = Number(process.env.OCR_ABORT_AFTER || 5);

// Backend preference: default to Ollama (its llama.cpp sampler honours repeat_penalty, so
// the anti-loop options in tryOllama actually work). mlx-vlm 0.4.4 IGNORES repetition_penalty
// on GLM-OCR, producing catastrophic repetition loops (2026-04-14 note; 2026-11-04 Lüst-Schlüter
// page-10 `\frac{}` x63 loop). MLX is therefore opt-in only.
const ALLOW_MLX = process.env.OCR_ALLOW_MLX === "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


// ---- page-level repetition-loop guard (2026-11-23) ----
// A page "loops" when one line is enormous, or when a 120-char window recurs >= 6 times.
// Legit pages (tables, claim lists) repeat phrases, but not 120-char windows six times.
const LOOP_LINE_CHARS = Number(process.env.OCR_LOOP_LINE_CHARS || 5000);
function looksLooped(text) {
  if (!text) return false;
  if (text.split("\n").some((ln) => ln.length > LOOP_LINE_CHARS)) return true;
  const seen = new Map();
  for (let i = 0; i + 120 <= text.length; i += 40) {
    const k = text.slice(i, i + 120);
    const n = (seen.get(k) || 0) + 1;
    if (n >= 6) return true;
    seen.set(k, n);
  }
  return shortLoop(text) !== null;
}
// Short-period loops (2026-12-21, Kron 1942 scan pp.72/96): a ~25-char line x8, or a matrix
// row repeated 40x between \hline lines, never makes six repeated 120-char windows, so the
// page was accepted as clean. Same rule as convey/ocrquality.py B3.
const FILLER = new Set(["\\hline", "$$", "\\\\", "", "\\end{array}$$"]);
export function shortLoop(text) {
  const ls = text.split("\n").map((x) => x.trim()).filter((x) => !FILLER.has(x));
  let run = 1;
  for (let i = 1; i < ls.length; i++) {
    run = ls[i] === ls[i - 1] && ls[i].length >= 12 ? run + 1 : 1;
    if (run >= 4) return `line x${run}`;
  }
  const t = text.split(/\s+/).filter(Boolean);
  for (let k = 1; k <= 8; k++) {
    for (let i = 0; i + k * 10 <= t.length; i++) {
      const u = t.slice(i, i + k).join(" ");
      if (u.length < 8) continue;
      let r = 1;
      while (t.slice(i + r * k, i + (r + 1) * k).join(" ") === u) r++;
      if (r >= 10) return `unit x${r}`;
      if (r > 1) i += (r - 1) * k;
    }
  }
  return null;
}
// Last resort for a page that loops at every sampling setting: read it in horizontal strips.
// A loop usually starts inside one dense block (a matrix); a strip holding less of the page
// gives the model less to repeat. Cuts are placed in the whitest row near 1/3 and 2/3 height.
export async function splitBands(base64Data, nBands = 3) {
  const img = await loadImage(Buffer.from(base64Data, "base64"));
  const W = img.width, H = img.height;
  const c = createCanvas(W, H); const ctx = c.getContext("2d"); ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, W, H).data;
  const rowInk = (y) => { let v = 0; for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (px[i] + px[i + 1] + px[i + 2] < 384) v++; } return v; };
  const cuts = [0];
  for (let b = 1; b < nBands; b++) {
    const target = Math.floor((H * b) / nBands), win = Math.floor(H * 0.08);
    let best = target, bestInk = Infinity;
    for (let y = Math.max(1, target - win); y < Math.min(H - 1, target + win); y++) {
      const ink = rowInk(y); if (ink < bestInk) { bestInk = ink; best = y; }
    }
    cuts.push(best);
  }
  cuts.push(H);
  const out = [];
  for (let b = 0; b < nBands; b++) {
    const y = cuts[b], h = cuts[b + 1] - y; if (h < 20) continue;
    const k = createCanvas(W, h); k.getContext("2d").drawImage(c, 0, y, W, h, 0, 0, W, h);
    out.push(k.toBuffer("image/png").toString("base64"));
  }
  return out;
}
// Cut the text where the repeated window first recurs (keeps everything read before the loop).
function truncateLoop(text) {
  const first = new Map();
  for (let i = 0; i + 120 <= text.length; i += 40) {
    const k = text.slice(i, i + 120);
    if (first.has(k)) return text.slice(0, i);
    first.set(k, i);
  }
  return text;
}
// Escalating anti-repetition sampling, tried ONLY for a page that looped.
const LOOP_ESCALATION = [
  { repeat_penalty: 1.5, temperature: 0.3, num_predict: 3072 },
  { repeat_penalty: 1.8, temperature: 0.5, top_k: 40, num_predict: 2048 },
];


// ---- two-column split (2026-12-05) ----
// GLM-OCR reads a two-column page (US patents, journals) straight ACROSS both columns,
// interleaving them line by line (US 5,149,407: 11 of 16 test sentences unrecoverable).
// Detect a vertical white gutter near the page centre; if present, OCR left then right column.
// Disable with OCR_COLUMN_SPLIT=0.
const COLUMN_SPLIT = process.env.OCR_COLUMN_SPLIT !== "0";
export async function splitTwoColumns(base64Data) {
  const img = await loadImage(Buffer.from(base64Data, "base64"));
  const W = img.width, H = img.height;
  const c = createCanvas(W, H); const ctx = c.getContext("2d"); ctx.drawImage(img, 0, 0);
  const y0 = Math.floor(H * 0.12), y1 = Math.floor(H * 0.95);
  const px = ctx.getImageData(0, y0, W, y1 - y0).data;
  const rows = y1 - y0, ink = new Float64Array(W);
  for (let y = 0; y < rows; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4; if (px[i] + px[i + 1] + px[i + 2] < 384) ink[x]++;
  }
  for (let x = 0; x < W; x++) ink[x] /= rows;
  const lo = Math.floor(W * 0.38), hi = Math.floor(W * 0.62), minRun = Math.max(6, Math.floor(W * 0.006));
  let best = null, s = -1;
  for (let x = lo; x <= hi; x++) {
    const clear = ink[x] < 0.02;
    if (clear && s < 0) s = x;
    if ((!clear || x === hi) && s >= 0) { const e = clear ? x : x - 1; if (e - s + 1 >= minRun && (!best || e - s > best[1] - best[0])) best = [s, e]; s = -1; }
  }
  if (!best) return null;
  const sum = (a, b) => { let v = 0; for (let x = a; x < b; x++) v += ink[x]; return v / (b - a); };
  if (sum(0, best[0]) < 0.03 || sum(best[1] + 1, W) < 0.03) return null; // one side empty: not two columns
  const cut = Math.floor((best[0] + best[1]) / 2);
  const crop = (x, w) => { const k = createCanvas(w, H); k.getContext("2d").drawImage(c, x, 0, w, H, 0, 0, w, H); return k.toBuffer("image/png").toString("base64"); };
  return [crop(0, cut), crop(cut, W - cut)];
}

async function ocrPage(base64Data) {
  let lastError = "unknown";
  for (let attempt = 1; attempt <= MAX_PAGE_ATTEMPTS; attempt++) {
    // Ollama first (loop-safe). MLX only when explicitly opted in (it ignores repeat penalty).
    let mlxErr = "skipped (MLX disabled; set OCR_ALLOW_MLX=1 to enable)";
    if (ALLOW_MLX) {
      const mlx = await tryMlx(base64Data);
      if (mlx.text) return { text: mlx.text, backend: "mlx", attempts: attempt };
      mlxErr = mlx.error;
    }

    const ollama = await tryOllama(base64Data);
    if (ollama.text) {
      // 2026-11-23 page-level loop guard: a looped page used to be accepted as "OK", and the only
      // remedy was re-OCRing the whole document — which, at near-greedy sampling, loops on the SAME
      // page again (Logan US2078880 p.15, US2689328 p.3, US2260146 p.19). Now each page is checked
      // and ONLY a looped page is retried, with progressively stronger anti-repetition sampling.
      if (!looksLooped(ollama.text)) return { text: ollama.text, backend: "ollama", attempts: attempt };
      process.stdout.write(` [loop detected — escalating]`);
      let best = ollama.text;
      for (const esc of LOOP_ESCALATION) {
        const r = await tryOllama(base64Data, esc);
        if (r.text && !looksLooped(r.text)) {
          return { text: r.text, backend: "ollama", attempts: attempt, loopRepaired: esc };
        }
        if (r.text && r.text.length < best.length) best = r.text;
      }
      // Strip fallback (2026-12-21): read the page in three horizontal bands.
      try {
        const bands = await splitBands(base64Data, 3);
        const parts = [];
        for (const b of bands) {
          let r = await tryOllama(b);
          if (r.text && looksLooped(r.text)) r = await tryOllama(b, LOOP_ESCALATION[0]);
          if (!r.text || looksLooped(r.text)) { parts.length = 0; break; }
          parts.push(r.text);
        }
        if (parts.length) {
          process.stdout.write(` [loop repaired by ${parts.length}-strip read]`);
          return { text: parts.join("\n"), backend: "ollama", attempts: attempt, loopRepaired: "strips" };
        }
      } catch (e) { process.stdout.write(` [strip fallback failed: ${e.message}]`); }
      // Every escalation still looped: keep the text up to the start of the loop and MARK it, so
      // downstream (convey ocrquality / ocr-repair) knows exactly which page still needs a witness.
      return { text: truncateLoop(best) + "\n[OCR-LOOP-UNRESOLVED: page text truncated at repetition]",
               backend: "ollama", attempts: attempt, loopUnresolved: true };
    }

    lastError = `mlx: ${mlxErr} | ollama: ${ollama.error}`;
    // Back off a little between attempts — a model still loading, or a transient
    // out-of-memory, is worth waiting for; hammering it instantly is not.
    if (attempt < MAX_PAGE_ATTEMPTS) await sleep(1000 * attempt);
  }
  return { text: null, error: lastError, attempts: MAX_PAGE_ATTEMPTS };
}

async function buildOcrPdf(pdfBytes, pages) {
  // Build the searchable PDF with PyMuPDF (fitz), NOT pdf-lib copyPages.
  // pdf-lib copyPages corrupts CCITTFax-G4 image streams -> blank _ocr.pdf on
  // fax-scanned books (Tensors/GEET/etc.). fitz preserves the page images and
  // only adds an invisible OCR text layer (render mode 3). Fix 2026-06-01;
  // companion: apple/bin/ocr-pdf-rebuild + wiki/operations/blank-ocr-pdfs.md.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocrpdf-"));
  try {
    const srcPath = path.join(tmp, "src.pdf");
    const jsonPath = path.join(tmp, "pages.json");
    const outPath = path.join(tmp, "out.pdf");
    fs.writeFileSync(srcPath, Buffer.from(pdfBytes));
    fs.writeFileSync(jsonPath, JSON.stringify(pages.map((pg) => pg.ocrText || "")));
    const builder = path.join(path.dirname(fileURLToPath(import.meta.url)), "build_ocr_pdf.py");
    execSync(
      `python3 ${JSON.stringify(builder)} ${JSON.stringify(srcPath)} ${JSON.stringify(jsonPath)} ${JSON.stringify(outPath)}`,
      EXEC_OPTS
    );
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// --- Main ---
// Large PDF threshold: skip .pdfws (base64-embedded) for files over this size
const LARGE_PDF_BYTES = 50 * 1024 * 1024; // 50 MB

// execSync with proper PATH and PYTHONPATH (nohup workers may lack site-packages)
const HOME = process.env.HOME || "/Users/esaruoho";
const EXEC_OPTS = {
  env: {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ""}`,
    PYTHONPATH: `${HOME}/Library/Python/3.9/lib/python/site-packages:${process.env.PYTHONPATH || ""}`,
  },
};

// Check if PyMuPDF is available for fallback rendering
function hasPyMuPDF() {
  try {
    execSync('python3 -c "import fitz"', { ...EXEC_OPTS, stdio: "ignore" });
    return true;
  } catch {
    try {
      execSync('python3 -c "import pymupdf"', { ...EXEC_OPTS, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
}

// Render pages to images using PyMuPDF (fallback when pdfjs canvas fails)
function renderPagesWithPyMuPDF(pdfPath, tmpDir) {
  const scriptPath = path.join(path.dirname(new URL(import.meta.url).pathname), "pdf-to-images.py");
  const output = execSync(`python3 "${scriptPath}" "${pdfPath}" "${tmpDir}" --dpi 200`, {
    ...EXEC_OPTS,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const lines = output.trim().split("\n");
  const numPages = parseInt(lines[0], 10);
  const pageImages = [];
  for (let i = 1; i < lines.length; i++) {
    const [pageNum, imgPath] = lines[i].split("|");
    pageImages.push({ pageNum: parseInt(pageNum, 10), imgPath });
  }
  return { numPages, pageImages };
}

async function processPdf(pdfPath, outputDir) {
  const baseName = path.basename(pdfPath, ".pdf");
  const fileSize = fs.statSync(pdfPath).size;
  const isLarge = fileSize > LARGE_PDF_BYTES;
  const startedAt = new Date();

  if (isLarge) {
    console.log(`\n--- ${baseName}.pdf --- (${(fileSize / 1024 / 1024).toFixed(0)} MB — large PDF mode)`);
    OCR_AT.file = `${baseName}.pdf`;
  } else {
    console.log(`\n--- ${baseName}.pdf ---`);
    OCR_AT.file = `${baseName}.pdf`;
  }

  // Initial heartbeat so watchers know we've picked up this file
  writeHeartbeat({
    ts: new Date().toISOString(),
    status: "rendering",
    current_job: `${baseName}.pdf`,
    file_size_bytes: fileSize,
    current_page: 0,
    total_pages: 0,
    backend: null,
    started_at: startedAt.toISOString(),
  });

  // Try pdfjs first, fall back to PyMuPDF if canvas rendering fails
  let numPages = 0;
  let usePyMuPDF = false;
  let pdfjsDoc = null;
  const tmpImgDir = path.join(outputDir, "_page_images");
  const pdfBuffer = fs.readFileSync(pdfPath);

  try {
    const pdfDataForPdfjs = Uint8Array.from(pdfBuffer);
    pdfjsDoc = await getDocument({ data: pdfDataForPdfjs, useSystemFonts: true }).promise;
    numPages = pdfjsDoc.numPages;
    OCR_AT.of = numPages;
    console.log(`  ${numPages} pages`);

    // Test render page 1 to detect canvas issues early
    await renderPageToBase64(pdfjsDoc, 1);
  } catch (err) {
    if (pdfjsDoc) { try { pdfjsDoc.destroy(); } catch {} }
    pdfjsDoc = null;
    console.log(`  pdfjs rendering failed: ${err.message.split("\n")[0]}`);

    if (hasPyMuPDF()) {
      console.log(`  Falling back to PyMuPDF for page rendering...`);
      usePyMuPDF = true;
      const result = renderPagesWithPyMuPDF(pdfPath, tmpImgDir);
      numPages = result.numPages;
      console.log(`  ${numPages} pages (via PyMuPDF)`);
    } else {
      console.error("  ERROR: PyMuPDF not available. Install: pip3 install pymupdf");
      throw err;
    }
  }

  const pages = [];
  // --- PAGE CHECKPOINT (2026-12-11): an interrupted book resumes at the next page, not page 1. ---
  // Each finished page is appended to ocr-checkpoints/<baseName>-<bytes>.jsonl the moment it is
  // read. A restarted job (the worker moves interrupted jobs back to priority/) reloads it and
  // skips every page it already has. Deleted once the outputs are written.
  const CKPT_DIR = process.env.OCR_CHECKPOINT_DIR ||
    path.join(path.dirname(fileURLToPath(import.meta.url)), "ocr-checkpoints");
  fs.mkdirSync(CKPT_DIR, { recursive: true });
  const ckptPath = path.join(CKPT_DIR, `${baseName.replace(/^\d{8}-\d{6}-/, "")}-${fileSize}.jsonl`);
  const done = new Map();
  if (fs.existsSync(ckptPath)) {
    for (const ln of fs.readFileSync(ckptPath, "utf8").split("\n")) {
      try { const r = JSON.parse(ln); if (r && r.text) done.set(r.page, r); } catch {}
    }
    if (done.size) console.log(`  RESUMING: ${done.size} page(s) already read (checkpoint ${path.basename(ckptPath)})`);
  }
  let backend = null;
  let consecutiveFails = 0;
  // 2026-12-08 DOCUMENT LOOP GUARD: a page whose every escalation still looped is marked and the run
  // went on — so a book glm-ocr cannot read at all (Devanagari Rig-Veda) burned 23 h, each page paying
  // 1 + escalations full-length calls. Abort when the BOOK is unreadable, not just a page.
  const LOOP_ABORT_EARLY = Number(process.env.OCR_LOOP_ABORT_EARLY || 5);    // of the first 10 pages
  const LOOP_ABORT_CONSEC = Number(process.env.OCR_LOOP_ABORT_CONSEC || 8);
  let loopedPages = 0, consecutiveLooped = 0;

  for (let i = 1; i <= numPages; i++) {
    if (done.has(i)) {                      // already read before the interruption
      const r = done.get(i);
      pages.push({ pageNumber: i, ocrText: r.text, source: "glm-ocr", history: [] });
      if (!backend && r.backend) backend = r.backend;
      continue;
    }
    process.stdout.write(`  Page ${i}/${numPages}...`);
    OCR_AT.page = i; OCR_AT.of = numPages; OCR_AT.step = "page";
    await gpuYield();

    let base64;
    if (usePyMuPDF) {
      // Read the pre-rendered PNG from PyMuPDF
      const imgPath = path.join(tmpImgDir, `page_${String(i).padStart(4, "0")}.png`);
      if (fs.existsSync(imgPath)) {
        base64 = fs.readFileSync(imgPath).toString("base64");
      } else {
        process.stdout.write(` MISSING IMAGE\n`);
        pages.push({ pageNumber: i, ocrText: "", source: null, history: [] });
        continue;
      }
    } else {
      try {
        base64 = await renderPageToBase64(pdfjsDoc, i);
      } catch (err) {
        // If pdfjs fails mid-way, switch to PyMuPDF for remaining pages
        if (!usePyMuPDF && hasPyMuPDF()) {
          console.log(`\n  pdfjs failed on page ${i}, switching to PyMuPDF...`);
          if (pdfjsDoc) { try { pdfjsDoc.destroy(); } catch {} pdfjsDoc = null; }
          usePyMuPDF = true;
          renderPagesWithPyMuPDF(pdfPath, tmpImgDir);
          const imgPath = path.join(tmpImgDir, `page_${String(i).padStart(4, "0")}.png`);
          base64 = fs.existsSync(imgPath) ? fs.readFileSync(imgPath).toString("base64") : null;
        }
        if (!base64) {
          process.stdout.write(` RENDER FAILED\n`);
          pages.push({ pageNumber: i, ocrText: "", source: null, history: [] });
          continue;
        }
      }
    }

    let result;
    const cols = COLUMN_SPLIT ? await splitTwoColumns(base64).catch(() => null) : null;
    if (cols) {
      process.stdout.write(` [2-col]`);
      const L = await ocrPage(cols[0]), R = await ocrPage(cols[1]);
      result = (L && L.text) || (R && R.text)
        ? { ...(L && L.text ? L : R), text: [L && L.text, R && R.text].filter(Boolean).join("\n\n"), columns: 2 }
        : (L || R);
    } else {
      result = await ocrPage(base64);
    }

    if (result && result.text) {
      if (!backend) backend = result.backend;
      const chars = result.text.length;
      const retried = result.attempts > 1 ? ` after ${result.attempts} attempts` : "";
      process.stdout.write(` ${chars} chars (${result.backend})${retried}\n`);
      consecutiveFails = 0;
      if (result.loopUnresolved) { loopedPages++; consecutiveLooped++; } else consecutiveLooped = 0;
      if ((i <= 10 && loopedPages >= LOOP_ABORT_EARLY) || consecutiveLooped >= LOOP_ABORT_CONSEC) {
        const msg = `ABORTING: ${loopedPages} page(s) looped past every escalation (${consecutiveLooped} in a row, ` +
          `page ${i}/${numPages}). glm-ocr cannot read this book (wrong script/language?) — not burning the ` +
          `remaining ${numPages - i} page(s). Route it to another engine (needs-tesseract).`;
        process.stdout.write(`\n${msg}\n`);
        throw new Error(msg);
      }
      pages.push({
        pageNumber: i,
        ocrText: result.text,
        source: "glm-ocr",
        history: [],
      });
      try { fs.appendFileSync(ckptPath, JSON.stringify({ page: i, text: result.text, backend: result.backend }) + "\n"); } catch {}
    } else {
      consecutiveFails++;
      // Say WHY. A bare "FAILED" is what let a wholly broken backend run for hours.
      process.stdout.write(` FAILED after ${result?.attempts ?? 1} attempts — ${result?.error ?? "unknown"}\n`);
      pages.push({ pageNumber: i, ocrText: "", source: null, history: [] });

      if (consecutiveFails >= ABORT_AFTER_CONSECUTIVE_FAILS) {
        const msg =
          `ABORTING: ${consecutiveFails} consecutive pages failed all ${MAX_PAGE_ATTEMPTS} attempts ` +
          `(~${consecutiveFails * MAX_PAGE_ATTEMPTS} failed backend calls). The OCR backend is not ` +
          `working — fix it rather than burning the remaining ${numPages - i} page(s). ` +
          `Last error — ${result?.error ?? "unknown"}`;
        process.stdout.write(`\n${msg}\n`);
        throw new Error(msg);
      }
    }

    // Per-page heartbeat for off-network visibility (survives Syncthing)
    const charsSoFar = pages.reduce((sum, p) => sum + (p.ocrText?.length || 0), 0);
    const elapsedMs = Date.now() - startedAt.getTime();
    const etaMs = i > 0 ? Math.round((elapsedMs / i) * (numPages - i)) : null;
    writeHeartbeat({
      ts: new Date().toISOString(),
      status: "processing",
      current_job: `${baseName}.pdf`,
      file_size_bytes: fileSize,
      current_page: i,
      total_pages: numPages,
      backend: backend || "unknown",
      started_at: startedAt.toISOString(),
      elapsed_ms: elapsedMs,
      eta_ms: etaMs,
      chars_total: charsSoFar,
    });
  }

  if (pdfjsDoc) pdfjsDoc.destroy();

  // Clean up temp images
  if (fs.existsSync(tmpImgDir)) {
    fs.rmSync(tmpImgDir, { recursive: true, force: true });
  }

  // ───── ORDER OF SAVES IS LOAD-BEARING ─────
  // Save .txt FIRST. The OCR'd pages array lives in process memory only
  // until written to disk; if the OCR-PDF assembly step (pdf-lib) throws
  // — for example on encrypted source PDFs — the entire processPdf()
  // function unwinds and the pages array is garbage-collected. Writing
  // .txt first guarantees we never lose hours of OCR work to a failure
  // in the cosmetic last-mile PDF assembly.
  // History: 2026-05-01 Wiley 1939 + Dover 1959 OCR runs (664 + 270 pages,
  // ~3.5h + ~1h) were destroyed by EncryptedPDFError at the buildOcrPdf
  // step despite every page having OCR'd successfully. The .txt-first
  // reorder + buildOcrPdf ignoreEncryption: true together prevent recurrence.

  // ---- EMPTY-RESULT GATE (2026-08-12) ----
  // A result is only a result if it has TEXT. Without this gate the writer below emits
  // "=== Page 1 ===\n\n=== Page 2 ===\n\n…" for a wholly failed run: a file that is several
  // KB, looks like output, gets HOMED beside the original, gets enrolled as
  // to-be-analyzed, and is then handed to the soft/email legs as if it were a document.
  // Real cases on 2026-08-11: heaviside-1889 (144 page markers, ZERO characters) and a
  // 160-page book (160 markers, zero). Both were recorded as successful OCR.
  // "Has bytes" is not "has text" — so measure text with the markers stripped, and FAIL
  // the job instead of writing a skeleton. Failing re-queues it; a skeleton silently
  // poisons the archive.
  const pagesWithText = pages.filter(
    (pg) => (pg.ocrText || "").replace(/\s+/g, "").length > MIN_PAGE_CHARS
  ).length;
  const totalRealChars = pages.reduce(
    (n, pg) => n + (pg.ocrText || "").replace(/\s+/g, "").length, 0
  );
  if (pagesWithText === 0 || totalRealChars < MIN_DOC_CHARS) {
    const msg =
      `EMPTY RESULT — refusing to write output for ${baseName}: ` +
      `${pages.length} page(s), ${pagesWithText} with text, ${totalRealChars} real characters ` +
      `(need >=1 page and >=${MIN_DOC_CHARS} chars). The OCR backend produced nothing usable; ` +
      `writing a "=== Page N ===" skeleton would look like success and be homed as a real result. ` +
      `Fix the backend and re-run — nothing has been written.`;
    console.error(`\n${msg}\n`);
    throw new Error(msg);
  }
  if (pagesWithText < pages.length) {
    console.log(`  NOTE: ${pages.length - pagesWithText} of ${pages.length} page(s) came back empty`);
  }

  // 1) Always save plain text extract — never depends on pdf-lib succeeding
  const txtPath = path.join(outputDir, `${baseName}.txt`);
  const txt = pages
    .map((pg) => `=== Page ${pg.pageNumber} ===\n${pg.ocrText || ""}`)
    .join("\n\n");
  fs.writeFileSync(txtPath, txt);
  console.log(`  Saved: ${txtPath}  (${pagesWithText}/${pages.length} pages with text, ${totalRealChars.toLocaleString()} chars)`);

  // 2) Save .pdfws project (skip for large PDFs — base64 embedding would be too big)
  if (!isLarge) {
    const project = {
      version: 1,
      fileName: `${baseName}.pdf`,
      totalPages: numPages,
      pages,
      ocrLanguages: ["eng"],
      pdfBase64: arrayBufferToBase64(pdfBuffer),
      savedAt: new Date().toISOString(),
    };
    const projectPath = path.join(outputDir, `${baseName}.pdfws`);
    fs.writeFileSync(projectPath, JSON.stringify(project));
    console.log(`  Saved: ${projectPath}`);
  } else {
    console.log(`  Skipped .pdfws (file too large for base64 embedding)`);
  }

  // 3) Save OCR PDF (re-read the file fresh for pdf-lib — avoids detached buffer)
  // If this step throws (e.g. encryption, malformed PDF), .txt and .pdfws
  // are already on disk so the OCR work is preserved and the failure is
  // recoverable by re-assembling the PDF from the .pdfws project.
  try {
    const ocrPdfPath = path.join(outputDir, `${baseName}_ocr.pdf`);
    const freshPdfBytes = Uint8Array.from(fs.readFileSync(pdfPath));
    const ocrPdfBytes = await buildOcrPdf(freshPdfBytes, pages);
    fs.writeFileSync(ocrPdfPath, ocrPdfBytes);
    console.log(`  Saved: ${ocrPdfPath}`);
  } catch (err) {
    console.warn(`  WARNING: OCR-PDF assembly failed: ${err.message.split("\n")[0]}`);
    console.warn(`  .txt and .pdfws were saved successfully; _ocr.pdf can be re-assembled later.`);
  }
  try { fs.unlinkSync(ckptPath); } catch {}   // .txt/.pdfws are on disk: the page checkpoint has done its job
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: ./ocr <file.pdf | folder> [--output <output-folder>]");
    process.exit(1);
  }

  const input = path.resolve(args[0]);
  const outIdx = args.indexOf("--output");
  let outputDir = outIdx !== -1 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : null;

  if (!fs.existsSync(input)) {
    console.error(`Not found: ${input}`);
    process.exit(1);
  }

  const stat = fs.statSync(input);
  let pdfFiles;

  if (stat.isFile()) {
    if (!input.toLowerCase().endsWith(".pdf")) {
      console.error("Not a PDF file:", input);
      process.exit(1);
    }
    pdfFiles = [input];
    if (!outputDir) outputDir = path.dirname(input);
  } else {
    pdfFiles = fs.readdirSync(input)
      .filter((f) => f.toLowerCase().endsWith(".pdf"))
      .sort()
      .map((f) => path.join(input, f));
    if (!outputDir) outputDir = input;
  }

  if (pdfFiles.length === 0) {
    console.error("No PDF files found.");
    process.exit(1);
  }

  fs.mkdirSync(outputDir, { recursive: true });

  // Check GLM-OCR server availability (lightweight health checks). Ollama is the
  // preferred/loop-safe backend AND ocrPage()'s runtime engine; probe it regardless.
  // The mlx vision server (MLX_URL, :8081 — NOT the :8080 text server the old preflight
  // wrongly probed) is checked only when opted in (OCR_ALLOW_MLX=1), because mlx-vlm 0.4.4
  // ignores repeat_penalty and loops on equation pages.
  const mlxHealth = new URL(MLX_URL);
  const MLX_HEALTH_URL = `${mlxHealth.protocol}//${mlxHealth.host}/v1/models`;

  let testMlx = false;
  let testOllama = false;
  try {
    const r = await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const d = await r.json();
      testOllama = d.models?.some(m => m.name?.includes("glm-ocr")) ?? false;
    }
  } catch {}
  if (ALLOW_MLX) {
    try {
      const r = await fetch(MLX_HEALTH_URL, { signal: AbortSignal.timeout(5000) });
      testMlx = r.ok;
    } catch {}
  }

  if (!testMlx && !testOllama) {
    console.error(`No GLM-OCR server found. Start MLX vision (${MLX_HEALTH_URL}) or Ollama (:11434) first.`);
    console.error("  MLX:    ./start.sh (auto-starts the mlx_vlm vision server on :8081)");
    console.error("  Ollama: ollama pull glm-ocr:latest && ollama serve");
    process.exit(1);
  }

  const primary = testMlx ? `MLX vision (:${mlxHealth.port}, Metal GPU)` : "Ollama (:11434, CPU)";
  const fallback = testMlx
    ? (testOllama ? "Ollama (:11434, CPU)" : "NONE — MLX failures will fail the page")
    : "none";
  console.log(`GLM-OCR primary:  ${primary}`);
  console.log(`GLM-OCR fallback: ${fallback}`);
  if (!testMlx) {
    console.log("WARNING: MLX vision is DOWN — running on the CPU fallback. This is");
    console.log("         roughly an order of magnitude slower; expect hours, not minutes.");
  }
  console.log(`Input:  ${stat.isFile() ? input : input + "/"}`);
  console.log(`Output: ${outputDir}`);
  console.log(`Found ${pdfFiles.length} PDF(s)`);

  for (const pdf of pdfFiles) {
    await processPdf(pdf, outputDir);
  }

  console.log(`\nDone! Processed ${pdfFiles.length} PDF(s).`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
