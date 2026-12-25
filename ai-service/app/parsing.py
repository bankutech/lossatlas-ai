from __future__ import annotations

import hashlib
import re
import shutil
from functools import lru_cache
from pathlib import Path

from app.schemas import ParsedBlock, ParsedDocument, PermanentIngestionError

_TOKEN_RE = re.compile(r"[a-z0-9]+")
_HORIZ_WS_RE = re.compile(r"[ \t]+")
_MULTI_NL_RE = re.compile(r"\n{2,}")
_SECTION_HEADING_RE = re.compile(r"^\d+(\.\d+)*\.?\s+[A-Z]")
_LIST_ITEM_RE = re.compile(r"^\d+\)\s+")

_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_SSN_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_PHONE_RE = re.compile(r"(?<!\d)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}(?!\d)")
_BADGE_ID_RE = re.compile(r"\b(?:badge(?:\s*id)?|employee\s*id|emp\s*id|worker\s*id)\s*[#:]?\s*[A-Z0-9-]{4,}\b", re.IGNORECASE)

_DANGEROUS_PDF_KEYS = ("JS", "JavaScript", "OpenAction", "AA", "Launch", "RichMedia", "SubmitForm", "GoToR")


def is_ocr_available() -> bool:
    return shutil.which("tesseract") is not None


def redact_pii(text: str) -> str:
    cleaned = _EMAIL_RE.sub("[REDACTED_EMAIL]", text)
    cleaned = _SSN_RE.sub("[REDACTED_SSN]", cleaned)
    cleaned = _PHONE_RE.sub("[REDACTED_PHONE]", cleaned)
    cleaned = _BADGE_ID_RE.sub("[REDACTED_ID]", cleaned)
    return cleaned


def sanitize_pdf_active_content(raw_bytes: bytes) -> tuple[bytes, int]:
    import pymupdf as fitz

    doc = fitz.open(stream=raw_bytes, filetype="pdf")
    stripped = 0
    try:
        for xref in range(1, doc.xref_length()):
            try:
                if not doc.xref_is_stream(xref) and "<<" not in doc.xref_object(xref, compressed=True):
                    continue
                for key in _DANGEROUS_PDF_KEYS:
                    val_type, val = doc.xref_get_key(xref, key)
                    if val_type != "null":
                        doc.xref_set_key(xref, key, "null")
                        stripped += 1
                s_type, s_val = doc.xref_get_key(xref, "S")
                if s_type == "name" and s_val in ("/JavaScript", "/Launch", "/SubmitForm", "/RichMedia"):
                    doc.xref_set_key(xref, "S", "/Null")
                    stripped += 1
            except Exception:
                continue

        try:
            names_type, names_val = doc.xref_get_key(doc.pdf_catalog(), "Names")
            if names_type == "dict" or (names_type == "xref" and names_val):
                doc.xref_set_key(doc.pdf_catalog(), "OpenAction", "null")
        except Exception:
            pass

        if stripped == 0:
            return raw_bytes, 0
        clean_bytes = doc.tobytes(garbage=3, deflate=True)
        return clean_bytes, stripped
    finally:
        doc.close()


@lru_cache(maxsize=8192)
def _token_hash64(tok: str) -> int:
    return int.from_bytes(hashlib.blake2b(tok.encode("utf-8"), digest_size=8).digest(), "big")


def compute_simhash64(text: str) -> int:
    tokens = _TOKEN_RE.findall(text.lower())[:5000]
    if not tokens:
        return 0
    weights = [0] * 64
    for tok in tokens:
        h = _token_hash64(tok)
        for bit in range(64):
            if (h >> bit) & 1:
                weights[bit] += 1
            else:
                weights[bit] -= 1
    result = 0
    for bit, w in enumerate(weights):
        if w > 0:
            result |= 1 << bit
    if result >= (1 << 63):
        result -= 1 << 64
    return result


def hamming_distance64(a: int, b: int) -> int:
    return bin((a ^ b) & ((1 << 64) - 1)).count("1")


def _clean_text(raw: str) -> str:
    return _MULTI_NL_RE.sub("\n", _HORIZ_WS_RE.sub(" ", raw)).strip()


def _looks_like_heading(text: str) -> bool:
    stripped = text.strip()
    if len(stripped) < 3 or len(stripped) > 100 or stripped.endswith("."):
        return False
    if _SECTION_HEADING_RE.match(stripped):
        return True
    words = stripped.split()
    return len(words) <= 10 and (stripped.isupper() or stripped.istitle())


def parse_pdf_pymupdf(pdf_path: str | Path, max_pages: int = 250) -> ParsedDocument:
    import pymupdf as fitz

    doc = fitz.open(str(pdf_path))
    try:
        if doc.is_encrypted:
            raise PermanentIngestionError("PDF_ENCRYPTED: Encrypted PDFs cannot be processed automatically.")
        if doc.page_count == 0:
            raise PermanentIngestionError("PDF_EMPTY: Document contains zero pages.")
        if doc.page_count > max_pages:
            raise PermanentIngestionError(f"PDF_TOO_MANY_PAGES: Document has {doc.page_count} pages (limit {max_pages}).")

        blocks: list[ParsedBlock] = []
        all_parts: list[str] = []
        current_section: str | None = None
        ocr_applied = False
        saw_images = False
        ocr_ready = is_ocr_available()

        for page_idx in range(doc.page_count):
            page = doc[page_idx]
            page_no = page_idx + 1
            page_w = round(float(page.rect.width), 2)
            page_h = round(float(page.rect.height), 2)
            raw_blocks = page.get_text("blocks")
            raw_blocks.sort(key=lambda b: (round(b[1], 1), round(b[0], 1)))

            text_count_on_page = 0
            order = 0
            for b in raw_blocks:
                x0, y0, x1, y1, raw_text, _block_no, block_kind = b
                if block_kind != 0:
                    saw_images = True
                    continue
                text = _clean_text(raw_text)
                if len(text) < 2:
                    continue

                if _looks_like_heading(text):
                    current_section = text
                    btype = "HEADING"
                elif text.startswith(("-", "•", "*")) or _LIST_ITEM_RE.match(text):
                    btype = "LIST_ITEM"
                else:
                    btype = "PARAGRAPH"

                blocks.append(
                    ParsedBlock(
                        page_no=page_no,
                        block_order=order,
                        block_type=btype,
                        section_path=current_section,
                        text_content=text,
                        bbox={
                            "x0": round(float(x0), 2),
                            "y0": round(float(y0), 2),
                            "x1": round(float(x1), 2),
                            "y1": round(float(y1), 2),
                            "page_width": page_w,
                            "page_height": page_h,
                            "unit": "pt",
                        },
                    )
                )
                all_parts.append(text)
                order += 1
                text_count_on_page += 1

            if text_count_on_page == 0 and ocr_ready:
                try:
                    tp = page.get_textpage_ocr(flags=0, full=True)
                    ocr_raw = page.get_text("blocks", textpage=tp)
                    ocr_raw.sort(key=lambda b: (round(b[1], 1), round(b[0], 1)))
                    for b in ocr_raw:
                        x0, y0, x1, y1, raw_text, _block_no, block_kind = b
                        if block_kind != 0:
                            continue
                        text = _clean_text(raw_text)
                        if len(text) < 2:
                            continue
                        ocr_applied = True
                        blocks.append(
                            ParsedBlock(
                                page_no=page_no,
                                block_order=order,
                                block_type="OCR_LINE",
                                section_path=current_section,
                                text_content=text,
                                bbox={
                                    "x0": round(float(x0), 2),
                                    "y0": round(float(y0), 2),
                                    "x1": round(float(x1), 2),
                                    "y1": round(float(y1), 2),
                                    "page_width": page_w,
                                    "page_height": page_h,
                                    "unit": "pt",
                                },
                            )
                        )
                        all_parts.append(text)
                        order += 1
                except Exception:
                    pass

        if not blocks:
            if saw_images and not ocr_ready:
                raise PermanentIngestionError(
                    "PDF_SCANNED_OCR_UNAVAILABLE: Scanned raster PDF has no text layer and Tesseract OCR is not installed."
                )
            raise PermanentIngestionError("PDF_NO_EXTRACTABLE_TEXT: No text blocks found in document.")

        return ParsedDocument(
            page_count=doc.page_count,
            is_ocr_applied=ocr_applied,
            parser_version="pymupdf-ocr-v1" if ocr_applied else "pymupdf-blocks-v1",
            blocks=blocks,
            full_text="\n\n".join(all_parts),
        )
    finally:
        doc.close()


def parse_pdf_docling(pdf_path: str | Path, max_pages: int = 250) -> ParsedDocument:
    from docling.document_converter import DocumentConverter

    converter = DocumentConverter()
    result = converter.convert(str(pdf_path))
    d_doc = result.document
    blocks: list[ParsedBlock] = []
    all_parts: list[str] = []
    order_by_page: dict[int, int] = {}
    current_section: str | None = None

    for item, _level in d_doc.iterate_items():
        text = getattr(item, "text", None)
        if not text or not text.strip():
            continue
        clean = _clean_text(text)
        prov = getattr(item, "prov", None) or []
        page_no = int(prov[0].page_no) if prov else 1
        if page_no > max_pages:
            raise PermanentIngestionError(f"PDF_TOO_MANY_PAGES: Exceeded {max_pages} pages.")

        bbox_dict = None
        if prov and getattr(prov[0], "bbox", None) is not None:
            bb = prov[0].bbox
            bbox_dict = {"x0": float(bb.l), "y0": float(bb.t), "x1": float(bb.r), "y1": float(bb.b), "unit": "pt"}

        label = str(getattr(item, "label", "")).upper()
        if "HEADER" in label or "TITLE" in label or "SECTION" in label:
            current_section = clean
            btype = "HEADING"
        elif "TABLE" in label:
            btype = "TABLE"
        elif "LIST" in label:
            btype = "LIST_ITEM"
        else:
            btype = "PARAGRAPH"

        order = order_by_page.get(page_no, 0)
        order_by_page[page_no] = order + 1
        blocks.append(
            ParsedBlock(
                page_no=page_no,
                block_order=order,
                block_type=btype,
                section_path=current_section,
                text_content=clean,
                bbox=bbox_dict,
            )
        )
        all_parts.append(clean)

    page_count = max(order_by_page.keys(), default=1)
    return ParsedDocument(
        page_count=page_count,
        is_ocr_applied=True,
        parser_version="docling-v2",
        blocks=blocks,
        full_text="\n\n".join(all_parts),
    )


def parse_pdf(pdf_path: str | Path, backend: str = "pymupdf", max_pages: int = 250) -> ParsedDocument:
    if backend == "docling":
        try:
            return parse_pdf_docling(pdf_path, max_pages=max_pages)
        except ImportError:
            return parse_pdf_pymupdf(pdf_path, max_pages=max_pages)
    return parse_pdf_pymupdf(pdf_path, max_pages=max_pages)
