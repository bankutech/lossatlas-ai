import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { fetchAuthorizedPdfBytes } from '../api/client';
import type { Bbox } from '../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

interface Props {
  documentId: string;
  versionId: string;
  pageNo: number;
  bbox?: Bbox | null;
  quote?: string;
}

export function PdfEvidenceViewer({ documentId, versionId, pageNo, bbox, quote }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const textTaskRef = useRef<pdfjsLib.TextLayer | null>(null);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [activePage, setActivePage] = useState(pageNo || 1);
  const [pageInput, setPageInput] = useState(String(pageNo || 1));
  const [containerWidth, setContainerWidth] = useState(640);
  const [zoomFactor, setZoomFactor] = useState(1.0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overlayStyle, setOverlayStyle] = useState<React.CSSProperties | null>(null);
  const [pageTranscript, setPageTranscript] = useState('');
  const [findTerm, setFindTerm] = useState('');
  const [findMatches, setFindMatches] = useState<number[]>([]);
  const [searchingPdf, setSearchingPdf] = useState(false);

  useEffect(() => {
    const target = pageNo || 1;
    setActivePage(target);
    setPageInput(String(target));
  }, [pageNo, versionId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setContainerWidth(el.clientWidth || 640);
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 120) setContainerWidth(Math.floor(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, error]);

  useEffect(() => {
    const controller = new AbortController();
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    setLoading(true);
    setError(null);
    setFindMatches([]);

    fetchAuthorizedPdfBytes(documentId, versionId, controller.signal)
      .then((buf) => pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise)
      .then((doc) => {
        if (controller.signal.aborted) {
          void doc.destroy();
          return;
        }
        loadedDoc = doc;
        setPdfDoc((prev) => {
          if (prev && prev !== doc) void prev.destroy();
          return doc;
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to load source PDF.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      if (loadedDoc) void loadedDoc.destroy();
    };
  }, [documentId, versionId]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let cancelled = false;
    const clampedPage = Math.max(1, Math.min(activePage, pdfDoc.numPages));
    setPageInput(String(clampedPage));

    pdfDoc.getPage(clampedPage).then(async (page) => {
      if (cancelled || !canvasRef.current) return;
      const baseViewport = page.getViewport({ scale: 1.0 });
      const usableWidth = Math.max(240, containerWidth - 28);
      const scale = Math.max(0.4, Math.min(2.2, (usableWidth / baseViewport.width) * zoomFactor));
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);

      renderTaskRef.current?.cancel();
      const task = page.render({ canvasContext: ctx, viewport });
      renderTaskRef.current = task;
      task.promise.catch(() => undefined);

      if (textLayerRef.current) {
        textTaskRef.current?.cancel();
        textLayerRef.current.replaceChildren();
        textLayerRef.current.style.width = `${canvas.width}px`;
        textLayerRef.current.style.height = `${canvas.height}px`;
        try {
          const tc = await page.getTextContent();
          if (cancelled) return;
          const plain = tc.items
            .map((item) => ('str' in item ? item.str : ''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          setPageTranscript(plain);

          const tl = new pdfjsLib.TextLayer({
            textContentSource: tc,
            container: textLayerRef.current,
            viewport,
          });
          textTaskRef.current = tl;
          void tl.render().catch(() => undefined);
        } catch {
          setPageTranscript('');
        }
      }

      if (bbox && clampedPage === pageNo && bbox.x1 > bbox.x0 && bbox.y1 > bbox.y0) {
        const pdfW = bbox.page_width || baseViewport.width;
        const pdfH = bbox.page_height || baseViewport.height;
        const sx = canvas.width / pdfW;
        const sy = canvas.height / pdfH;
        setOverlayStyle({
          left: `${bbox.x0 * sx}px`,
          top: `${bbox.y0 * sy}px`,
          width: `${Math.max(12, (bbox.x1 - bbox.x0) * sx)}px`,
          height: `${Math.max(12, (bbox.y1 - bbox.y0) * sy)}px`,
        });
      } else {
        setOverlayStyle(null);
      }
    });

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      textTaskRef.current?.cancel();
    };
  }, [pdfDoc, activePage, bbox, pageNo, containerWidth, zoomFactor]);

  async function handleFindInPdf(e: React.FormEvent) {
    e.preventDefault();
    if (!pdfDoc || !findTerm.trim()) {
      setFindMatches([]);
      return;
    }
    const needle = findTerm.trim().toLowerCase();
    setSearchingPdf(true);
    try {
      const matched: number[] = [];
      const limit = Math.min(pdfDoc.numPages, 120);
      for (let p = 1; p <= limit; p++) {
        const pg = await pdfDoc.getPage(p);
        const tc = await pg.getTextContent();
        const text = tc.items.map((it) => ('str' in it ? it.str : '')).join(' ').toLowerCase();
        if (text.includes(needle)) matched.push(p);
      }
      setFindMatches(matched);
      if (matched.length > 0) {
        setActivePage(matched[0]);
      }
    } finally {
      setSearchingPdf(false);
    }
  }

  function jumpToPage(e: React.FormEvent) {
    e.preventDefault();
    if (!pdfDoc) return;
    const parsed = Number.parseInt(pageInput, 10);
    if (!Number.isNaN(parsed)) {
      setActivePage(Math.max(1, Math.min(parsed, pdfDoc.numPages)));
    }
  }

  function handleContainerKeyDown(e: React.KeyboardEvent) {
    if (!pdfDoc) return;
    if (e.key === 'PageDown') {
      e.preventDefault();
      setActivePage((p) => Math.min(pdfDoc.numPages, p + 1));
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      setActivePage((p) => Math.max(1, p - 1));
    }
  }

  return (
    <div className="card">
      <div className="card-header-row">
        <h3 style={{ margin: 0 }}>Source PDF Evidence</h3>
        {pdfDoc && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" aria-label="Zoom out PDF" onClick={() => setZoomFactor((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}>
              −
            </button>
            <select
              aria-label="PDF Zoom Preset"
              value={String(zoomFactor)}
              onChange={(e) => setZoomFactor(Number.parseFloat(e.target.value))}
              style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.78rem' }}
            >
              <option value="1">Fit ({Math.round(zoomFactor * 100)}%)</option>
              <option value="0.85">85%</option>
              <option value="1.25">125%</option>
              <option value="1.5">150%</option>
            </select>
            <button type="button" className="btn btn-sm" aria-label="Zoom in PDF" onClick={() => setZoomFactor((z) => Math.min(2.0, +(z + 0.15).toFixed(2)))}>
              +
            </button>
            <button type="button" className="btn btn-sm" disabled={activePage <= 1} onClick={() => setActivePage((p) => p - 1)}>
              Prev
            </button>
            <form onSubmit={jumpToPage} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                aria-label="Current PDF page number"
                type="number"
                min={1}
                max={pdfDoc.numPages}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => {
                  const n = Number.parseInt(pageInput, 10);
                  if (!Number.isNaN(n)) setActivePage(Math.max(1, Math.min(n, pdfDoc.numPages)));
                }}
                style={{ width: 54, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.78rem', textAlign: 'center' }}
              />
              <span className="mono" style={{ fontSize: '0.78rem' }}>/ {pdfDoc.numPages}</span>
            </form>
            <button type="button" className="btn btn-sm" disabled={activePage >= pdfDoc.numPages} onClick={() => setActivePage((p) => p + 1)}>
              Next
            </button>
          </div>
        )}
      </div>

      {pdfDoc && (
        <form onSubmit={handleFindInPdf} className="input-row" style={{ marginBottom: 10 }}>
          <input
            aria-label="Find keyword inside PDF"
            type="search"
            placeholder="Find text in PDF (e.g., relief valve, bypass)…"
            value={findTerm}
            onChange={(e) => setFindTerm(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.82rem' }}
          />
          <button type="submit" className="btn btn-sm" disabled={searchingPdf}>
            {searchingPdf ? 'Searching…' : 'Find'}
          </button>
          {findMatches.length > 0 && (
            <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
              <span className="mono" style={{ fontSize: '0.74rem' }}>Matches:</span>
              {findMatches.slice(0, 8).map((pg) => (
                <button
                  key={pg}
                  type="button"
                  className={`btn btn-sm ${activePage === pg ? 'btn-primary' : ''}`}
                  onClick={() => setActivePage(pg)}
                >
                  p.{pg}
                </button>
              ))}
            </div>
          )}
        </form>
      )}

      {quote && (
        <div className="quote" style={{ marginBottom: 10 }}>
          “{quote}”
        </div>
      )}

      {loading && <div className="empty" role="status">Loading authorized PDF stream…</div>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {!loading && !error && (
        <details open>
          <summary style={{ cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600, color: 'var(--muted)', marginBottom: 8 }}>
            PDF Canvas &amp; Selectable Text Layer (Page {activePage})
          </summary>
          <div
            className="pdf-container"
            ref={containerRef}
            tabIndex={0}
            aria-label={`PDF page ${activePage} viewer. Use PageUp and PageDown to navigate pages.`}
            onKeyDown={handleContainerKeyDown}
          >
            <div className="pdf-page-wrap">
              <canvas ref={canvasRef} />
              <div ref={textLayerRef} className="pdf-text-layer" aria-hidden="true" />
              {overlayStyle && <div className="pdf-highlight" style={overlayStyle} title="Extracted citation bounding box" />}
            </div>
          </div>

          <section aria-label="Accessible PDF page text transcript" style={{ marginTop: 10 }}>
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '0.78rem', fontWeight: 600, color: 'var(--primary)' }}>
                Accessible Plain-Text Transcript (Page {activePage})
              </summary>
              <div className="quote" style={{ maxHeight: 200, overflowY: 'auto', marginTop: 6 }}>
                {pageTranscript || 'No extractable text layer detected on this page.'}
              </div>
            </details>
          </section>
        </details>
      )}
    </div>
  );
}
