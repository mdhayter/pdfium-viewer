import { init } from './vendor/pdfium/index.browser.js';

const FPDFBitmap_BGRA = 4;
const FPDF_ANNOT = 0x01;
const FPDF_LCD_TEXT = 0x02;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const FPDF_ERR_PASSWORD = 4;

const RENDER_FLAGS = FPDF_ANNOT | FPDF_LCD_TEXT | FPDF_REVERSE_BYTE_ORDER;
const MAX_BITMAP_DIM = 4096;
const MAX_DPR = 2.5;

let pdfium = null;
let initPromise = null;

let currentDocId = 0;
let currentDocPtr = 0;
let currentFilePtr = 0;
let currentFormInfoPtr = 0;
let currentFormHandle = 0;
let currentPageCount = 0;

async function ensurePdfium() {
  if (pdfium) return pdfium;
  if (!initPromise) {
    initPromise = (async () => {
      const wasmUrl = new URL('./vendor/pdfium/pdfium.wasm', import.meta.url);
      const response = await fetch(wasmUrl);
      if (!response.ok) {
        throw new Error(`Failed to fetch pdfium.wasm (${response.status})`);
      }
      const wasmBinary = await response.arrayBuffer();
      const instance = await init({ wasmBinary });
      instance.PDFiumExt_Init();
      pdfium = instance;
      return instance;
    })();
  }
  return initPromise;
}

function closeCurrentDocument() {
  if (!pdfium) return;

  if (currentFormHandle) {
    try {
      pdfium.PDFiumExt_ExitFormFillEnvironment(currentFormHandle);
    } catch {
      // Ignore form teardown errors
    }
    currentFormHandle = 0;
  }

  if (currentFormInfoPtr) {
    try {
      pdfium.PDFiumExt_CloseFormFillInfo(currentFormInfoPtr);
    } catch {
      // Ignore form info teardown errors
    }
    currentFormInfoPtr = 0;
  }

  if (currentDocPtr) {
    try {
      pdfium.FPDF_CloseDocument(currentDocPtr);
    } catch {
      // Ignore close errors
    }
    currentDocPtr = 0;
  }

  if (currentFilePtr) {
    try {
      pdfium.pdfium.wasmExports.free(currentFilePtr);
    } catch {
      // Ignore free errors
    }
    currentFilePtr = 0;
  }

  currentPageCount = 0;
}

function getLastErrorMessage(code) {
  switch (code) {
    case 1: return 'Unknown PDFium error.';
    case 2: return 'File not found or could not be opened.';
    case 3: return 'File is not a valid PDF or is corrupted.';
    case 4: return 'Password required or incorrect password.';
    case 5: return 'Unsupported PDF security scheme.';
    case 6: return 'Page not found or content error.';
    default: return `Failed to open PDF (PDFium error ${code}).`;
  }
}

async function handleOpen(msg) {
  const { requestId, docId, buffer, password = '' } = msg;
  const mod = await ensurePdfium();

  closeCurrentDocument();
  currentDocId = docId;

  const bytes = new Uint8Array(buffer);
  const filePtr = mod.pdfium.wasmExports.malloc(bytes.length);
  if (!filePtr) {
    throw new Error('Out of WASM memory while loading PDF.');
  }

  mod.pdfium.HEAPU8.set(bytes, filePtr);
  const docPtr = mod.FPDF_LoadMemDocument(filePtr, bytes.length, password);

  if (!docPtr) {
    const errCode = mod.FPDF_GetLastError();
    mod.pdfium.wasmExports.free(filePtr);
    self.postMessage({
      type: 'error',
      requestId,
      docId,
      code: errCode === FPDF_ERR_PASSWORD ? 'PASSWORD_REQUIRED' : 'LOAD_FAILED',
      message: getLastErrorMessage(errCode),
    });
    return;
  }

  currentFilePtr = filePtr;
  currentDocPtr = docPtr;
  currentPageCount = mod.FPDF_GetPageCount(docPtr);

  // Enable AcroForm rendering if supported by the document
  try {
    const formInfoPtr = mod.PDFiumExt_OpenFormFillInfo();
    if (formInfoPtr) {
      const formHandle = mod.PDFiumExt_InitFormFillEnvironment(docPtr, formInfoPtr);
      currentFormInfoPtr = formInfoPtr;
      currentFormHandle = formHandle || 0;
    }
  } catch {
    currentFormInfoPtr = 0;
    currentFormHandle = 0;
  }

  self.postMessage({
    type: 'opened',
    requestId,
    docId,
    pageCount: currentPageCount,
  });
}

async function handleRender(msg) {
  const { requestId, docId, pageIndex, maxCssWidth, maxCssHeight, dpr = 1 } = msg;
  const mod = await ensurePdfium();

  if (docId !== currentDocId || !currentDocPtr) {
    self.postMessage({ type: 'cancelled', requestId, docId, pageIndex });
    return;
  }

  if (pageIndex < 0 || pageIndex >= currentPageCount) {
    self.postMessage({
      type: 'error',
      requestId,
      docId,
      code: 'INVALID_PAGE',
      message: `Page ${pageIndex + 1} is out of range.`,
    });
    return;
  }

  const pagePtr = mod.FPDF_LoadPage(currentDocPtr, pageIndex);
  if (!pagePtr) {
    self.postMessage({
      type: 'error',
      requestId,
      docId,
      code: 'PAGE_LOAD_FAILED',
      message: `Could not load page ${pageIndex + 1}.`,
    });
    return;
  }

  let bitmapPtr = 0;
  try {
    const pageW = mod.FPDF_GetPageWidthF(pagePtr) || mod.FPDF_GetPageWidth(pagePtr) || 612;
    const pageH = mod.FPDF_GetPageHeightF(pagePtr) || mod.FPDF_GetPageHeight(pagePtr) || 792;

    const availW = Math.max(1, maxCssWidth);
    const availH = Math.max(1, maxCssHeight);
    const cssScale = Math.min(availW / pageW, availH / pageH);

    const cssWidth = Math.max(1, Math.round(pageW * cssScale));
    const cssHeight = Math.max(1, Math.round(pageH * cssScale));

    const clampedDpr = Math.min(Math.max(dpr, 1), MAX_DPR);
    let pixelScale = cssScale * clampedDpr;
    if (pageW * pixelScale > MAX_BITMAP_DIM || pageH * pixelScale > MAX_BITMAP_DIM) {
      pixelScale = Math.min(MAX_BITMAP_DIM / pageW, MAX_BITMAP_DIM / pageH);
    }

    const pixelWidth = Math.max(1, Math.round(pageW * pixelScale));
    const pixelHeight = Math.max(1, Math.round(pageH * pixelScale));

    bitmapPtr = mod.FPDFBitmap_CreateEx(pixelWidth, pixelHeight, FPDFBitmap_BGRA, 0, 0);
    if (!bitmapPtr) {
      throw new Error('Failed to allocate PDFium bitmap.');
    }

    // White page paper background (0xFFFFFFFF is identical in BGRA and RGBA)
    mod.FPDFBitmap_FillRect(bitmapPtr, 0, 0, pixelWidth, pixelHeight, 0xFFFFFFFF);

    mod.FPDF_RenderPageBitmap(
      bitmapPtr,
      pagePtr,
      0,
      0,
      pixelWidth,
      pixelHeight,
      0,
      RENDER_FLAGS
    );

    if (currentFormHandle) {
      try {
        mod.FPDF_FFLDraw(
          currentFormHandle,
          bitmapPtr,
          pagePtr,
          0,
          0,
          pixelWidth,
          pixelHeight,
          0,
          RENDER_FLAGS
        );
      } catch {
        // Ignore optional form draw failure
      }
    }

    const bufferPtr = mod.FPDFBitmap_GetBuffer(bitmapPtr);
    const stride = mod.FPDFBitmap_GetStride(bitmapPtr);
    const rowBytes = pixelWidth * 4;
    const heap = mod.pdfium.HEAPU8;

    let pixels;
    if (stride === rowBytes) {
      pixels = new Uint8ClampedArray(heap.subarray(bufferPtr, bufferPtr + rowBytes * pixelHeight));
    } else {
      pixels = new Uint8ClampedArray(rowBytes * pixelHeight);
      for (let y = 0; y < pixelHeight; y++) {
        const srcStart = bufferPtr + y * stride;
        pixels.set(heap.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
      }
    }

    // Release WASM bitmap immediately now that pixels are copied out
    mod.FPDFBitmap_Destroy(bitmapPtr);
    bitmapPtr = 0;

    if (typeof createImageBitmap === 'function') {
      const imageData = new ImageData(pixels, pixelWidth, pixelHeight);
      const bitmap = await createImageBitmap(imageData);
      self.postMessage(
        {
          type: 'rendered',
          requestId,
          docId,
          pageIndex,
          cssWidth,
          cssHeight,
          pixelWidth,
          pixelHeight,
          bitmap,
        },
        [bitmap]
      );
    } else {
      self.postMessage(
        {
          type: 'rendered',
          requestId,
          docId,
          pageIndex,
          cssWidth,
          cssHeight,
          pixelWidth,
          pixelHeight,
          pixels: pixels.buffer,
        },
        [pixels.buffer]
      );
    }
  } finally {
    if (bitmapPtr) {
      mod.FPDFBitmap_Destroy(bitmapPtr);
    }
    mod.FPDF_ClosePage(pagePtr);
  }
}

let taskQueue = Promise.resolve();

async function processMessage(msg) {
  try {
    switch (msg.type) {
      case 'init':
        await ensurePdfium();
        self.postMessage({ type: 'ready' });
        break;
      case 'open':
        await handleOpen(msg);
        break;
      case 'render':
        await handleRender(msg);
        break;
      case 'close':
        closeCurrentDocument();
        self.postMessage({ type: 'closed', requestId: msg.requestId });
        break;
      default:
        break;
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      requestId: msg.requestId,
      docId: msg.docId,
      code: 'WORKER_ERROR',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;
  taskQueue = taskQueue.then(() => processMessage(msg));
});
