# PDFium Viewer (PWA)

A fast, zero-dependency, single-page PDF viewer Progressive Web App powered by **PDFium WebAssembly** (`@embedpdf/pdfium` v2.15.1).

## Features

- **PDFium WASM in a Web Worker**: Off-main-thread rendering with adjacent-page (`prev` / `next`) pre-rendering into an `ImageBitmap` LRU cache for instant page turns.
- **Full-window, aspect-locked single-page layout**: Automatically scales each page (portrait or landscape) to fill the window while preserving exact aspect ratio and HiDPI sharpness.
- **Touch, trackpad, and keyboard navigation**:
  - **Touchscreen**: Horizontal swipe left / right with damped drag feedback.
  - **Trackpad**: Two-finger horizontal swipe with inertia filtering (1 swipe = 1 page, blocks browser back/forward overscroll).
  - **Keyboard**: `ArrowLeft` / `ArrowRight` (plus `PageUp`/`PageDown`, `Space`, `Home`/`End`, `Ctrl/Cmd+O`).
- **Minimal UI**: No sidebars—just a compact top bar with Open button, PDF filename, `page / total` (click page number to jump), and Back / Forward arrows.
- **Offline & Chromebook/Googlebook PWA ready**: Includes `manifest.webmanifest` (with `.pdf` `file_handlers` via `launchQueue`) and an offline Service Worker (`sw.js`) that precaches the app shell and `pdfium.wasm`.

## Live App (GitHub Pages)

- **Open in Chrome**: https://mdhayter.github.io/pdfium-viewer/
- **Try with sample PDF**: https://mdhayter.github.io/pdfium-viewer/?file=sample.pdf

## Installing on a Chromebook or Googlebook

1. Open https://mdhayter.github.io/pdfium-viewer/ in Chrome.
2. Click the **Install** icon in the address bar (or **⋮ → Cast, save, and share → Install page as app…**).
3. Once installed, it works completely offline and registers as a `.pdf` file handler in the ChromeOS Files app.

## Running Locally

```bash
python3 serve.py 8080
```

Then open:
- `http://localhost:8080` (empty state — click **Open PDF** or drag-and-drop any PDF)
- `http://localhost:8080/?file=sample.pdf` (loads the included 4-page portrait/landscape test PDF)

## Installing on a Chromebook or Googlebook

Chrome allows PWA installation from `http://localhost` or any **HTTPS** static host (such as GitHub Pages, Cloudflare Pages, Firebase Hosting, or Netlify).

1. Serve or deploy the `pdfium-pwa/` folder as-is (no build step required).
2. Open it in Chrome and click the **Install** icon in the address bar.
3. Once installed, it works completely offline and registers as a `.pdf` file handler in the Files app.
