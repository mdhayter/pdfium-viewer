import { attachNavigationHandlers } from './gestures.js';

const openBtn = document.getElementById('openBtn');
const emptyOpenBtn = document.getElementById('emptyOpenBtn');
const docTitleEl = document.getElementById('docTitle');
const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');
const pageInput = document.getElementById('pageInput');
const pageTotalEl = document.getElementById('pageTotal');
const stageEl = document.getElementById('stage');
const canvasEl = document.getElementById('pageCanvas');
const ctx = canvasEl.getContext('2d', { alpha: false });
const emptyStateEl = document.getElementById('emptyState');
const engineStatusEl = document.getElementById('engineStatus');
const fileInput = document.getElementById('fileInput');
const dropOverlayEl = document.getElementById('dropOverlay');
const statusToastEl = document.getElementById('statusToast');
const passwordDialog = document.getElementById('passwordDialog');
const passwordForm = document.getElementById('passwordForm');
const passwordInput = document.getElementById('passwordInput');
const passwordErrorEl = document.getElementById('passwordError');
const passwordCancelBtn = document.getElementById('passwordCancelBtn');

// --- State ---
const worker = new Worker('./pdfium-worker.js', { type: 'module' });
let workerReady = false;
let nextRequestId = 1;
let docId = 0;
let docName = '';
let pageCount = 0;
let currentPage = 0; // 0-based
let pendingPasswordFile = null;

// Viewport tracking
let viewportW = Math.max(1, stageEl.clientWidth);
let viewportH = Math.max(1, stageEl.clientHeight);
let currentDpr = window.devicePixelRatio || 1;

// Render cache: Map<cacheKey, { bitmap, pixels, cssWidth, cssHeight, pixelWidth, pixelHeight }>
const MAX_CACHE_ENTRIES = 5;
const pageCache = new Map();

// 1-slot worker render scheduler so rapid page flips never queue behind stale prefetches
let inFlightRequest = null; // { requestId, docId, pageIndex, key, isActive }
let pendingOpenResolve = null;
let pendingOpenReject = null;
let toastTimer = null;
let resizeTimer = null;

function getCacheKey(dId, pageIdx, w, h, dpr) {
  return `${dId}:${pageIdx}:${Math.round(w)}x${Math.round(h)}@${Math.round(dpr * 100)}`;
}

function clearPageCache() {
  for (const entry of pageCache.values()) {
    entry.bitmap?.close?.();
  }
  pageCache.clear();
}

function putPageCache(key, entry) {
  if (pageCache.has(key)) {
    const old = pageCache.get(key);
    if (old !== entry) old.bitmap?.close?.();
    pageCache.delete(key);
  }
  pageCache.set(key, entry);

  while (pageCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = pageCache.keys().next().value;
    const oldest = pageCache.get(oldestKey);
    oldest?.bitmap?.close?.();
    pageCache.delete(oldestKey);
  }
}

function showToast(message, isError = false, durationMs = 2400) {
  if (toastTimer) clearTimeout(toastTimer);
  statusToastEl.textContent = message;
  statusToastEl.classList.toggle('is-error', isError);
  statusToastEl.classList.add('is-visible');
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      statusToastEl.classList.remove('is-visible');
    }, durationMs);
  }
}

function hideToast() {
  if (toastTimer) clearTimeout(toastTimer);
  statusToastEl.classList.remove('is-visible');
}

function updateTopbar() {
  const hasDoc = pageCount > 0;
  docTitleEl.textContent = hasDoc ? docName : 'No PDF open';
  docTitleEl.title = hasDoc ? `${docName} — Click to open another PDF` : 'Click to open a PDF';
  docTitleEl.classList.toggle('is-empty', !hasDoc);
  document.title = hasDoc ? `${docName} — PDFium Viewer` : 'PDFium Viewer';

  pageInput.disabled = !hasDoc;
  pageInput.max = hasDoc ? String(pageCount) : '1';
  pageInput.value = hasDoc ? String(currentPage + 1) : '';
  pageTotalEl.textContent = hasDoc ? String(pageCount) : '–';

  prevBtn.disabled = !hasDoc || currentPage <= 0;
  nextBtn.disabled = !hasDoc || currentPage >= pageCount - 1;

  emptyStateEl.classList.toggle('is-hidden', hasDoc);
  canvasEl.classList.toggle('is-hidden', !hasDoc);
}

function paintRenderedPage(entry) {
  if (canvasEl.width !== entry.pixelWidth || canvasEl.height !== entry.pixelHeight) {
    canvasEl.width = entry.pixelWidth;
    canvasEl.height = entry.pixelHeight;
  }
  canvasEl.style.width = `${entry.cssWidth}px`;
  canvasEl.style.height = `${entry.cssHeight}px`;

  if (entry.bitmap) {
    ctx.drawImage(entry.bitmap, 0, 0, entry.pixelWidth, entry.pixelHeight);
  } else if (entry.pixels) {
    const imgData = new ImageData(
      new Uint8ClampedArray(entry.pixels),
      entry.pixelWidth,
      entry.pixelHeight
    );
    ctx.putImageData(imgData, 0, 0);
  }
}

function scheduleNextWork() {
  if (!pageCount || inFlightRequest) return;

  // Priority order: active page first, then next page, then previous page
  const candidates = [currentPage];
  if (currentPage + 1 < pageCount) candidates.push(currentPage + 1);
  if (currentPage - 1 >= 0) candidates.push(currentPage - 1);

  for (const pageIdx of candidates) {
    const key = getCacheKey(docId, pageIdx, viewportW, viewportH, currentDpr);
    if (!pageCache.has(key)) {
      const requestId = nextRequestId++;
      inFlightRequest = {
        requestId,
        docId,
        pageIndex: pageIdx,
        key,
        isActive: pageIdx === currentPage,
      };
      worker.postMessage({
        type: 'render',
        requestId,
        docId,
        pageIndex: pageIdx,
        maxCssWidth: viewportW,
        maxCssHeight: viewportH,
        dpr: currentDpr,
      });
      return;
    }
  }
}

function displayCurrentPage() {
  if (!pageCount) return;
  updateTopbar();

  const key = getCacheKey(docId, currentPage, viewportW, viewportH, currentDpr);
  const cached = pageCache.get(key);
  if (cached) {
    // Refresh LRU recency
    pageCache.delete(key);
    pageCache.set(key, cached);
    paintRenderedPage(cached);
  }
  scheduleNextWork();
}

function goToPage(targetIndex) {
  if (!pageCount) return;
  const clamped = Math.max(0, Math.min(pageCount - 1, targetIndex));
  if (clamped === currentPage) return;
  currentPage = clamped;
  displayCurrentPage();
}

function goNext() {
  if (currentPage < pageCount - 1) {
    goToPage(currentPage + 1);
  }
}

function goPrev() {
  if (currentPage > 0) {
    goToPage(currentPage - 1);
  }
}

// --- Worker message handling ---
worker.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'ready') {
    workerReady = true;
    engineStatusEl.textContent = 'PDFium ready · Drop a PDF anywhere to open';
    return;
  }

  if (msg.type === 'opened') {
    if (pendingOpenResolve) {
      const resolve = pendingOpenResolve;
      pendingOpenResolve = null;
      pendingOpenReject = null;
      resolve(msg);
    }
    return;
  }

  if (msg.type === 'rendered') {
    const req = inFlightRequest;
    if (req && req.requestId === msg.requestId) {
      inFlightRequest = null;
    }

    // Discard if document changed while rendering
    if (msg.docId !== docId) {
      msg.bitmap?.close?.();
      scheduleNextWork();
      return;
    }

    const entry = {
      bitmap: msg.bitmap || null,
      pixels: msg.pixels || null,
      cssWidth: msg.cssWidth,
      cssHeight: msg.cssHeight,
      pixelWidth: msg.pixelWidth,
      pixelHeight: msg.pixelHeight,
    };

    const key = req ? req.key : getCacheKey(msg.docId, msg.pageIndex, viewportW, viewportH, currentDpr);
    const activeKey = getCacheKey(docId, currentPage, viewportW, viewportH, currentDpr);

    // Only keep renders matching the current viewport dimensions
    const expectedKeyForPage = getCacheKey(docId, msg.pageIndex, viewportW, viewportH, currentDpr);
    if (key === expectedKeyForPage) {
      putPageCache(key, entry);
      if (msg.pageIndex === currentPage && key === activeKey) {
        paintRenderedPage(entry);
      }
    } else {
      entry.bitmap?.close?.();
    }

    scheduleNextWork();
    return;
  }

  if (msg.type === 'cancelled') {
    if (inFlightRequest && inFlightRequest.requestId === msg.requestId) {
      inFlightRequest = null;
    }
    scheduleNextWork();
    return;
  }

  if (msg.type === 'error') {
    if (pendingOpenReject && (!inFlightRequest || inFlightRequest.requestId !== msg.requestId)) {
      const reject = pendingOpenReject;
      pendingOpenResolve = null;
      pendingOpenReject = null;
      reject(msg);
      return;
    }

    if (inFlightRequest && inFlightRequest.requestId === msg.requestId) {
      inFlightRequest = null;
    }
    showToast(msg.message || 'PDFium error', true, 4000);
  }
});

worker.addEventListener('error', (err) => {
  engineStatusEl.textContent = 'PDFium failed to initialize.';
  showToast(`PDFium worker error: ${err.message}`, true, 5000);
});

// Warm up PDFium WASM immediately on load
worker.postMessage({ type: 'init' });

// --- File loading ---
async function openPdfFile(file, password = '') {
  if (!file) return;

  showToast(`Opening ${file.name}…`, false, 0);

  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch (err) {
    showToast(`Could not read file: ${err.message}`, true, 4000);
    return;
  }

  const nextDocId = docId + 1;
  const requestId = nextRequestId++;

  try {
    const result = await new Promise((resolve, reject) => {
      pendingOpenResolve = resolve;
      pendingOpenReject = reject;
      worker.postMessage(
        {
          type: 'open',
          requestId,
          docId: nextDocId,
          buffer,
          password,
        },
        [buffer]
      );
    });

    pendingPasswordFile = null;
    clearPageCache();
    inFlightRequest = null;
    docId = nextDocId;
    docName = file.name;
    pageCount = result.pageCount;
    currentPage = 0;

    // Measure live stage dimensions before first render
    viewportW = Math.max(1, stageEl.clientWidth);
    viewportH = Math.max(1, stageEl.clientHeight);
    currentDpr = window.devicePixelRatio || 1;

    hideToast();
    displayCurrentPage();
    stageEl.focus({ preventScroll: true });
  } catch (err) {
    hideToast();
    if (err && err.code === 'PASSWORD_REQUIRED') {
      pendingPasswordFile = file;
      passwordErrorEl.textContent = password ? 'Incorrect password. Try again.' : '';
      passwordInput.value = '';
      if (!passwordDialog.open) {
        passwordDialog.showModal();
      }
      passwordInput.focus();
    } else {
      showToast(err?.message || 'Unable to open PDF.', true, 4500);
    }
  }
}

async function promptOpenFile() {
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const [handle] = await window.showOpenFilePicker({
        multiple: false,
        types: [
          {
            description: 'PDF Documents',
            accept: { 'application/pdf': ['.pdf'] },
          },
        ],
      });
      if (handle) {
        const file = await handle.getFile();
        await openPdfFile(file);
      }
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // Fall back to <input type="file"> if picker unavailable in current context
    }
  }
  fileInput.value = '';
  fileInput.click();
}

// --- UI Event Wiring ---
openBtn.addEventListener('click', promptOpenFile);
emptyOpenBtn.addEventListener('click', promptOpenFile);
docTitleEl.addEventListener('click', promptOpenFile);

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) openPdfFile(file);
});

prevBtn.addEventListener('click', goPrev);
nextBtn.addEventListener('click', goNext);

pageInput.addEventListener('focus', () => {
  pageInput.select();
});

pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const num = parseInt(pageInput.value, 10);
    if (!Number.isNaN(num)) {
      goToPage(num - 1);
    } else {
      pageInput.value = String(currentPage + 1);
    }
    pageInput.blur();
    stageEl.focus({ preventScroll: true });
  } else if (e.key === 'Escape') {
    pageInput.value = String(currentPage + 1);
    pageInput.blur();
    stageEl.focus({ preventScroll: true });
  }
});

pageInput.addEventListener('blur', () => {
  if (!pageCount) return;
  const num = parseInt(pageInput.value, 10);
  if (!Number.isNaN(num)) {
    const clamped = Math.max(1, Math.min(pageCount, num));
    if (clamped - 1 !== currentPage) {
      goToPage(clamped - 1);
    } else {
      pageInput.value = String(currentPage + 1);
    }
  } else {
    pageInput.value = String(currentPage + 1);
  }
});

passwordForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = passwordInput.value;
  passwordDialog.close();
  if (pendingPasswordFile) {
    await openPdfFile(pendingPasswordFile, pw);
  }
});

passwordCancelBtn.addEventListener('click', () => {
  pendingPasswordFile = null;
  passwordDialog.close();
});

// --- Drag and drop anywhere ---
let dragDepth = 0;

window.addEventListener('dragenter', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    dragDepth++;
    dropOverlayEl.classList.add('is-visible');
  }
});

window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});

window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dropOverlayEl.classList.remove('is-visible');
  }
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlayEl.classList.remove('is-visible');
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    openPdfFile(file);
  }
});

// --- Responsive fit-to-window resize handling ---
function handleViewportChange() {
  const newW = Math.max(1, stageEl.clientWidth);
  const newH = Math.max(1, stageEl.clientHeight);
  const newDpr = window.devicePixelRatio || 1;

  if (newW === viewportW && newH === viewportH && newDpr === currentDpr) {
    return;
  }

  viewportW = newW;
  viewportH = newH;
  currentDpr = newDpr;

  if (!pageCount) return;

  // Immediately scale current canvas via CSS to stay smoothly fitted while re-rendering
  if (canvasEl.width > 0 && canvasEl.height > 0) {
    const scale = Math.min(viewportW / canvasEl.width, viewportH / canvasEl.height);
    canvasEl.style.width = `${Math.max(1, Math.round(canvasEl.width * scale))}px`;
    canvasEl.style.height = `${Math.max(1, Math.round(canvasEl.height * scale))}px`;
  }

  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    clearPageCache();
    scheduleNextWork();
  }, 90);
}

const resizeObserver = new ResizeObserver(handleViewportChange);
resizeObserver.observe(stageEl);
window.addEventListener('resize', handleViewportChange);

// --- Touch, trackpad, and keyboard navigation ---
attachNavigationHandlers({
  stageEl,
  visualEl: canvasEl,
  canGoNext: () => pageCount > 0 && currentPage < pageCount - 1,
  canGoPrev: () => pageCount > 0 && currentPage > 0,
  onNext: goNext,
  onPrev: goPrev,
  onFirst: () => goToPage(0),
  onLast: () => goToPage(pageCount - 1),
  onOpenShortcut: promptOpenFile,
  isNavigationBlocked: () => passwordDialog.open || pageCount === 0,
});

// --- PWA File Handling API (ChromeOS / Googlebook Files app integration) ---
if ('launchQueue' in window && window.launchQueue) {
  window.launchQueue.setConsumer(async (launchParams) => {
    if (!launchParams?.files?.length) return;
    try {
      const file = await launchParams.files[0].getFile();
      await openPdfFile(file);
    } catch (err) {
      showToast(`Could not open launched PDF: ${err.message}`, true, 4000);
    }
  });
}

// --- Support opening a URL via ?file=... (helpful for testing/bookmarks) ---
const queryFile = new URLSearchParams(window.location.search).get('file');
if (queryFile) {
  fetch(queryFile)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => {
      const name = queryFile.split('/').pop() || 'document.pdf';
      return openPdfFile(new File([blob], name, { type: 'application/pdf' }));
    })
    .catch((err) => {
      showToast(`Failed to load ${queryFile}: ${err.message}`, true, 4000);
    });
}

// --- Service Worker registration for offline PWA support ---
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Ignore registration error in restricted contexts
    });
  });
}

updateTopbar();
