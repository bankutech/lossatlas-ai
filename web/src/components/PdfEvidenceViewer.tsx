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
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [activePage, setActivePage] = useState(pageNo || 1);
  const [containerWidth, setContainerWidth] = useState(640);
  const [zoomFactor, setZoomFactor] = useState(1.0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overlayStyle, setOverlayStyle] = useState<React.CSSProperties | null>(null);

  useEffect(() => {
    setActivePage(pageNo || 1);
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

    pdfDoc.getPage(clampedPage).then((page) => {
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

      if (bbox && activePage === pageNo && bbox.x1 > bbox.x0 && bbox.y1 > bbox.y0) {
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
    };
  }, [pdfDoc, activePage, bbox, pageNo, containerWidth, zoomFactor]);

  return (
    <div className="card">
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>Source PDF Evidence</h3>
        {pdfDoc && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" aria-label="Zoom out PDF" onClick={() => setZoomFactor((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}>
              −
            </button>
            <button type="button" className="btn btn-sm" aria-label="Fit PDF to pane width" onClick={() => setZoomFactor(1.0)}>
              Fit ({Math.round(zoomFactor * 100)}%)
            </button>
            <button type="button" className="btn btn-sm" aria-label="Zoom in PDF" onClick={() => setZoomFactor((z) => Math.min(2.0, +(z + 0.15).toFixed(2)))}>
              +
            </button>
            <button type="button" className="btn btn-sm" disabled={activePage <= 1} onClick={() => setActivePage((p) => p - 1)}>
              Prev
            </button>
            <span className="mono" style={{ fontSize: '0.8rem' }}>
              p. {activePage} / {pdfDoc.numPages}
            </span>
            <button type="button" className="btn btn-sm" disabled={activePage >= pdfDoc.numPages} onClick={() => setActivePage((p) => p + 1)}>
              Next
            </button>
          </div>
        )}
      </div>

      {quote && (
        <div className="quote" style={{ marginBottom: 10 }}>
          “{quote}”
        </div>
      )}

      {loading && <div className="empty" role="status">Loading authorized PDF stream…</div>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {!loading && !error && (
        <div className="pdf-container" ref={containerRef}>
          <div className="pdf-page-wrap">
            <canvas ref={canvasRef} />
            {overlayStyle && <div className="pdf-highlight" style={overlayStyle} title="Extracted citation bounding box" />}
          </div>
        </div>
      )}
    </div>
  );
}
