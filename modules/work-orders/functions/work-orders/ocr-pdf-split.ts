import { PDFDocument } from 'pdf-lib';

/** PDF magic: %PDF */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  );
}

/**
 * Split a PDF into one single-page PDF per page (AWS Textract sync AnalyzeDocument
 * only accepts single-page PDFs; multi-page PDFs return UnsupportedDocumentException).
 */
export async function splitPdfIntoSinglePagePdfs(pdfBytes: Uint8Array): Promise<Uint8Array[]> {
  const src = await PDFDocument.load(pdfBytes);
  const n = src.getPageCount();
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const dst = await PDFDocument.create();
    const [page] = await dst.copyPages(src, [i]);
    dst.addPage(page);
    const saved = await dst.save();
    out.push(saved);
  }
  return out;
}

/**
 * Expand each input document: PDFs become N single-page PDFs; images pass through.
 * Used by bulk `/work-orders/ocr/extract`.
 */
export async function expandDocumentsForBulkOcr(
  documents: { Bytes: Uint8Array; source?: string }[],
): Promise<{ Bytes: Uint8Array; source?: string }[]> {
  const flat: { Bytes: Uint8Array; source?: string }[] = [];
  for (const doc of documents) {
    if (!isPdfBytes(doc.Bytes)) {
      flat.push(doc);
      continue;
    }
    try {
      const pages = await splitPdfIntoSinglePagePdfs(doc.Bytes);
      pages.forEach((bytes, idx) => {
        flat.push({
          Bytes: bytes,
          source: doc.source ? `${doc.source}#p${idx + 1}` : undefined,
        });
      });
    } catch {
      flat.push(doc);
    }
  }
  return flat;
}

/**
 * Resolve one document for `/ocr/extract-page`: pick a single sync-Textract-safe page.
 * Non-PDF: only pageIndex 0 is valid.
 */
export async function resolveDocumentPageForExtractPage(
  doc: { Bytes: Uint8Array; source?: string },
  pageIndex: number,
): Promise<{ doc: { Bytes: Uint8Array; source?: string } } | { error: string }> {
  if (!isPdfBytes(doc.Bytes)) {
    if (pageIndex !== 0) {
      return { error: 'pageIndex must be 0 when the file is not a PDF' };
    }
    return { doc };
  }
  try {
    const pages = await splitPdfIntoSinglePagePdfs(doc.Bytes);
    if (pages.length === 0) {
      return { error: 'PDF has no pages' };
    }
    if (pageIndex < 0 || pageIndex >= pages.length) {
      return {
        error: `PDF has ${pages.length} page(s); pageIndex ${pageIndex} is out of range (0–${pages.length - 1})`,
      };
    }
    return {
      doc: {
        Bytes: pages[pageIndex],
        source: doc.source ? `${doc.source}#p${pageIndex + 1}` : undefined,
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { error: `Could not read PDF: ${msg}` };
  }
}
