(function () {
  "use strict";

  const PDF_URL = "PrathmeshResume.pdf";
  const WORKER_URL =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

  const pagesEl = document.getElementById("pdf-pages");
  const placeholderEl = document.getElementById("pdf-placeholder");
  const fallbackEl = document.getElementById("resume-fallback");
  const sheetEl = document.getElementById("resume-sheet");
  const sheetStageEl = document.querySelector(".sheet-stage");
  const scrollerEl = document.getElementById("sheet-scroller");
  const zoomWrapEl = document.getElementById("sheet-zoom-wrap");
  const zoomInEl = document.getElementById("zoom-in");
  const zoomOutEl = document.getElementById("zoom-out");
  const zoomResetEl = document.getElementById("zoom-reset");
  const pillToggleEl = document.getElementById("pill-toggle");
  const pillMenuEl = document.getElementById("pill-menu");

  const MIN_ZOOM = 0.75;
  const MAX_ZOOM = 2.8;
  const ZOOM_STOPS = [0.75, 1, 1.3, 1.6, 2, 2.4, 2.8];
  const DETENT_STOPS = [1, 1.6];

  let pdfDoc = null;
  let lastRenderWidth = 0;
  let resizeTimer = null;
  let currentZoom = 1;
  let targetZoom = 1;
  let zoomAnchorX = 0.5;
  let zoomRafId = null;
  let detentHoldUntil = 0;
  let wheelSnapTimer = null;

  function showFallback() {
    if (placeholderEl) placeholderEl.remove();
    if (pagesEl) pagesEl.hidden = true;
    if (fallbackEl) fallbackEl.hidden = false;
  }

  function sanitizeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
      const parsed = new URL(rawUrl, window.location.href);
      if (!SAFE_PROTOCOLS.has(parsed.protocol)) return null;
      return parsed.href;
    } catch (_err) {
      return null;
    }
  }

  function addLinkAnnotations(annotations, baseViewport, container) {
    const layer = document.createElement("div");
    layer.className = "annotationLayer";

    const pageW = baseViewport.width;
    const pageH = baseViewport.height;

    annotations.forEach((annot) => {
      if (annot.subtype !== "Link") return;
      const href = sanitizeUrl(annot.url || annot.unsafeUrl);
      if (!href || !Array.isArray(annot.rect)) return;

      const rect = baseViewport.convertToViewportRectangle(annot.rect);
      const left = Math.min(rect[0], rect[2]);
      const right = Math.max(rect[0], rect[2]);
      const top = Math.min(rect[1], rect[3]);
      const bottom = Math.max(rect[1], rect[3]);

      const a = document.createElement("a");
      a.className = "pdf-link";
      a.href = href;
      a.style.left = `${(left / pageW) * 100}%`;
      a.style.top = `${(top / pageH) * 100}%`;
      a.style.width = `${((right - left) / pageW) * 100}%`;
      a.style.height = `${((bottom - top) / pageH) * 100}%`;

      if (href.startsWith("http://") || href.startsWith("https://")) {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }

      a.title = href.replace(/^mailto:/i, "");
      a.setAttribute("aria-label", `Open link: ${a.title}`);
      layer.appendChild(a);
    });

    container.appendChild(layer);
  }

  async function renderAllPages() {
    if (!pdfDoc || !pagesEl || !sheetEl) return;

    const cssWidth = Math.max(300, Math.round(sheetEl.clientWidth || 820));
    lastRenderWidth = cssWidth;

    // Render sharp on HiDPI displays and when zoomed on phones, capped for iOS canvas safety.
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const minMultiplier = cssWidth < 600 ? 2.5 : Math.max(dpr, 2);
    const maxCanvasWidth = 2600;
    const fragment = document.createDocumentFragment();

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const rawScale = (cssWidth * minMultiplier) / baseViewport.width;
      const cappedScale = Math.min(rawScale, maxCanvasWidth / baseViewport.width);
      const renderViewport = page.getViewport({ scale: cappedScale });
      const displayViewport = page.getViewport({ scale: cssWidth / baseViewport.width });

      const pageWrap = document.createElement("div");
      pageWrap.className = "pdf-page";
      pageWrap.style.aspectRatio = `${baseViewport.width} / ${baseViewport.height}`;

      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { alpha: false });
      canvas.width = Math.floor(renderViewport.width);
      canvas.height = Math.floor(renderViewport.height);
      pageWrap.appendChild(canvas);

      await page.render({
        canvasContext: ctx,
        viewport: renderViewport,
      }).promise;

      // Selectable text layer for copying email / phone / searching with Ctrl+F
      if (typeof window.pdfjsLib.renderTextLayer === "function") {
        const textLayerDiv = document.createElement("div");
        textLayerDiv.className = "textLayer";
        textLayerDiv.style.setProperty("--scale-factor", String(displayViewport.scale));
        pageWrap.appendChild(textLayerDiv);

        try {
          const textContent = await page.getTextContent();
          await window.pdfjsLib.renderTextLayer({
            textContentSource: textContent,
            container: textLayerDiv,
            viewport: displayViewport,
            textDivs: [],
          }).promise;
        } catch (_textErr) {
          textLayerDiv.remove();
        }
      }

      // Clickable links scaled in % so they stay aligned at any screen width or zoom
      const annotations = await page.getAnnotations();
      addLinkAnnotations(annotations, baseViewport, pageWrap);

      fragment.appendChild(pageWrap);
    }

    pagesEl.innerHTML = "";
    pagesEl.appendChild(fragment);
  }

  async function initPdf() {
    if (!window.pdfjsLib) {
      showFallback();
      return;
    }

    try {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_URL;
      const loadingTask = window.pdfjsLib.getDocument(PDF_URL);
      pdfDoc = await loadingTask.promise;
      await renderAllPages();
    } catch (_err) {
      showFallback();
    }
  }

  // Independent, smooth resume zoom with gentle detents (stops)
  function applyZoomFrame(scale) {
    if (!zoomWrapEl || !scrollerEl || !sheetStageEl) return;

    const prevScrollWidth = scrollerEl.scrollWidth;
    const prevScrollLeft = scrollerEl.scrollLeft;

    currentZoom = scale;
    zoomWrapEl.style.setProperty("--zoom-scale", String(scale));
    sheetStageEl.classList.toggle("is-zoomed", Math.abs(scale - 1) > 0.008);

    if (zoomResetEl) {
      zoomResetEl.textContent = `${Math.round(scale * 100)}%`;
    }

    if (scale > 1.005) {
      const nextScrollWidth = scrollerEl.scrollWidth;
      if (prevScrollWidth > 0 && nextScrollWidth !== prevScrollWidth) {
        const anchorContentX =
          (prevScrollLeft + scrollerEl.clientWidth * zoomAnchorX) *
          (nextScrollWidth / prevScrollWidth);
        scrollerEl.scrollLeft = Math.max(
          0,
          anchorContentX - scrollerEl.clientWidth * zoomAnchorX
        );
      }
    } else {
      scrollerEl.scrollLeft = 0;
    }
  }

  function animateZoom() {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const diff = targetZoom - currentZoom;

    if (reduced || Math.abs(diff) < 0.002) {
      applyZoomFrame(Math.round(targetZoom * 1000) / 1000);
      zoomRafId = null;
      return;
    }

    applyZoomFrame(currentZoom + diff * 0.22);
    zoomRafId = window.requestAnimationFrame(animateZoom);
  }

  function setZoom(nextScale, focusRatioX) {
    targetZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(nextScale) || 1));
    if (typeof focusRatioX === "number") {
      zoomAnchorX = Math.min(1, Math.max(0, focusRatioX));
    }
    if (!zoomRafId) {
      zoomRafId = window.requestAnimationFrame(animateZoom);
    }
  }

  function stepZoom(direction) {
    const eps = 0.02;
    if (direction > 0) {
      const next = ZOOM_STOPS.find((s) => s > targetZoom + eps);
      setZoom(next !== undefined ? next : MAX_ZOOM, 0.5);
    } else {
      const prev = [...ZOOM_STOPS].reverse().find((s) => s < targetZoom - eps);
      setZoom(prev !== undefined ? prev : MIN_ZOOM, 0.5);
    }
  }

  if (zoomInEl) {
    zoomInEl.addEventListener("click", () => stepZoom(1));
  }

  if (zoomOutEl) {
    zoomOutEl.addEventListener("click", () => stepZoom(-1));
  }

  if (zoomResetEl) {
    zoomResetEl.addEventListener("click", () => setZoom(1, 0.5));
  }

  // Trackpad pinch or Ctrl/Cmd + mouse wheel anywhere on the page zooms only the resume sheet
  document.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();

      const now = performance.now();
      if (now < detentHoldUntil) return;

      // Responsive proportional delta with calm cap
      const delta =
        -Math.sign(e.deltaY) * Math.min(0.085, Math.abs(e.deltaY) * 0.0034);
      if (delta === 0) return;

      let ratioX = 0.5;
      if (scrollerEl && e.target instanceof Node && scrollerEl.contains(e.target)) {
        const rect = scrollerEl.getBoundingClientRect();
        if (rect.width > 0) {
          ratioX = (e.clientX - rect.left) / rect.width;
        }
      }

      let next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, targetZoom + delta));

      // Soft detent stop when crossing 100% or 160%
      for (const stop of DETENT_STOPS) {
        const crossed =
          (targetZoom < stop && next >= stop) ||
          (targetZoom > stop && next <= stop);
        if (crossed) {
          next = stop;
          detentHoldUntil = now + 150;
          break;
        }
      }

      setZoom(next, ratioX);

      // Snap cleanly to 100% if user pauses very close to it
      window.clearTimeout(wheelSnapTimer);
      wheelSnapTimer = window.setTimeout(() => {
        if (Math.abs(targetZoom - 1) < 0.035) {
          setZoom(1, ratioX);
        }
      }, 120);
    },
    { passive: false }
  );

  if (sheetEl) {
    let pointerStart = null;

    sheetEl.addEventListener("pointerdown", (e) => {
      pointerStart = { x: e.clientX, y: e.clientY };
    });

    sheetEl.addEventListener("click", (e) => {
      if (!window.matchMedia("(max-width: 768px)").matches) return;
      if (e.target.closest("a") || e.target.closest("button")) return;

      // Ignore drag/scroll releases
      if (pointerStart) {
        const moved = Math.hypot(e.clientX - pointerStart.x, e.clientY - pointerStart.y);
        if (moved > 10) return;
      }

      // Ignore if the user is selecting text
      const selection = window.getSelection();
      if (selection && selection.toString().trim().length > 0) return;

      const rect = sheetEl.getBoundingClientRect();
      const tapRatioX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
      setZoom(targetZoom > 1.05 ? 1 : 1.75, tapRatioX);
    });
  }

  // Re-render text layer scale on meaningful viewport resize
  window.addEventListener("resize", () => {
    if (!pdfDoc || !sheetEl) return;

    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      const nextWidth = Math.round(sheetEl.clientWidth / (currentZoom || 1));
      if (nextWidth > 0 && Math.abs(nextWidth - lastRenderWidth) > 24) {
        renderAllPages().catch(() => {});
      }
    }, 180);
  });

  // Floating pill menu toggle
  if (pillToggleEl && pillMenuEl) {
    const closeMenu = () => {
      pillMenuEl.hidden = true;
      pillToggleEl.setAttribute("aria-expanded", "false");
    };

    pillToggleEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const opening = pillMenuEl.hidden;
      pillMenuEl.hidden = !opening;
      pillToggleEl.setAttribute("aria-expanded", String(opening));
    });

    pillMenuEl.addEventListener("click", (e) => {
      if (e.target.closest("a")) {
        closeMenu();
      }
    });

    document.addEventListener("click", (e) => {
      if (!pillMenuEl.hidden && !e.target.closest(".pill-nav")) {
        closeMenu();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !pillMenuEl.hidden) {
        closeMenu();
        pillToggleEl.focus();
      }
    });
  }

  // Subtle fade-in and up scroll animation for footer elements + Prathmesh wordmark
  function initFooterReveal() {
    const footer = document.querySelector(".site-footer");
    if (!footer) return;

    const targets = footer.querySelectorAll(
      ".footer-tagline, .footer-col, .footer-wordmark"
    );
    if (!targets.length) return;

    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    if (reducedMotion || !("IntersectionObserver" in window)) {
      return;
    }

    targets.forEach((el, index) => {
      el.classList.add("footer-reveal");
      el.style.setProperty("--reveal-delay", `${index * 65}ms`);
    });

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -24px 0px" }
    );

    targets.forEach((el) => observer.observe(el));
  }

  // Copy contact email button
  const copyBtnEl = document.getElementById("copy-contact");
  if (copyBtnEl) {
    let copyTimer = null;
    const copyIcon = copyBtnEl.querySelector(".icon-copy");
    const checkIcon = copyBtnEl.querySelector(".icon-check");

    copyBtnEl.addEventListener("click", async () => {
      const phone = "+91 7697181092";
      try {
        await navigator.clipboard.writeText(phone);
      } catch (_err) {
        const ta = document.createElement("textarea");
        ta.value = phone;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }

      if (copyIcon && checkIcon) {
        copyIcon.hidden = true;
        checkIcon.hidden = false;
        copyBtnEl.setAttribute("data-tooltip", "Copied!");
        window.clearTimeout(copyTimer);
        copyTimer = window.setTimeout(() => {
          copyIcon.hidden = false;
          checkIcon.hidden = true;
          copyBtnEl.setAttribute("data-tooltip", "Copy number");
        }, 1600);
      }
    });
  }

  initFooterReveal();
  initPdf();
})();
