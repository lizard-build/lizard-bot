// Load PDF.js only for PDF previews. Keep one page in memory, including on a phone.
import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport } from "./pdfjs/pdf.min.js";
GlobalWorkerOptions.workerSrc = "/pwa/pdfjs/pdf.worker.min.js";

export async function showPDF(source, body, signal) {
  const options = { isEvalSupported: false, useWasm: false, useSystemFonts: true };
  let task;
  if (source.read) {
    const rangeChunkSize = 128 * 1024;
    const start = await source.read(0, Math.min(rangeChunkSize, source.size));
    const range = new PDFDataRangeTransport(source.size, start, true);
    range.requestDataRange = (begin, end) => {
      source.read(begin, end - begin).then(bytes => {
        if (!signal.aborted) range.onDataRange(begin, bytes);
      }).catch(() => task.destroy().catch(() => {}));
    };
    Object.assign(options, { range, rangeChunkSize, disableAutoFetch: true, disableStream: true });
  } else options.data = await source.arrayBuffer();
  if (signal.aborted) return;
  task = getDocument(options);
  let render, observer;
  signal.addEventListener("abort", () => {
    observer?.disconnect();
    render?.cancel();
    task.destroy().catch(() => {});
  }, { once: true });
  const pdf = await task.promise;
  if (signal.aborted) return;

  const bar = document.createElement("div");
  bar.className = "pdf-controls";
  bar.innerHTML = `<button type="button" aria-label="Previous page">‹</button>
    <span aria-live="polite"></span><button type="button" aria-label="Next page">›</button>
    <button type="button" aria-label="Zoom out">−</button><span></span>
    <button type="button" aria-label="Zoom in">+</button>`;
  const [prev, counter, next, minus, zoom, plus] = bar.children;
  const pageBox = document.createElement("div");
  pageBox.className = "pdf-page";
  body.className = "phone-viewer-body pdf";
  body.replaceChildren(bar, pageBox);
  let pageNumber = 1, scale = 1, request = 0;
  async function draw() {
    const id = ++request;
    render?.cancel();
    const stale = () => signal.aborted || request !== id;
    prev.disabled = pageNumber === 1;
    next.disabled = pageNumber === pdf.numPages;
    minus.disabled = scale <= 1;
    plus.disabled = scale >= 3;
    counter.textContent = pageNumber + " / " + pdf.numPages;
    zoom.textContent = Math.round(scale * 100) + "%";
    pageBox.setAttribute("aria-busy", "true");
    try {
      const page = await pdf.getPage(pageNumber);
      if (stale()) return;
      const unit = page.getViewport({ scale: 1 });
      const width = pageBox.clientWidth * scale;
      // Bound the backing canvas even for very tall pages and Retina displays.
      const pixels = Math.min(width * devicePixelRatio, 4096, 4096 * unit.width / unit.height,
        Math.sqrt(8000000 * unit.width / unit.height));
      const viewport = page.getViewport({ scale: pixels / unit.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.width = width + "px";
      canvas.setAttribute("aria-label", "Page " + pageNumber);
      render = page.render({ canvasContext: canvas.getContext("2d"), viewport });
      await render.promise;
      page.cleanup();
      if (!stale()) pageBox.replaceChildren(canvas);
    } catch {
      if (!stale()) pageBox.textContent = "Could not show this page. Download the PDF to open it.";
    } finally {
      if (!stale()) pageBox.removeAttribute("aria-busy");
    }
  }
  function turn(delta) {
    pageNumber += delta;
    pageBox.scrollTo(0, 0);
    draw();
  }
  prev.onclick = () => turn(-1);
  next.onclick = () => turn(1);
  minus.onclick = () => { scale -= 0.25; draw(); };
  plus.onclick = () => { scale += 0.25; draw(); };
  observer = new ResizeObserver(draw);
  observer.observe(pageBox);
}
