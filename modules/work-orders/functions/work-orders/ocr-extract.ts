import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { TextractClient, AnalyzeDocumentCommand } from '@aws-sdk/client-textract';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import * as fs from 'fs';
import * as path from 'path';
import Jimp from 'jimp';

const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-2';
const textractClient = new TextractClient({ region });
const s3Client = new S3Client({ region });

/** Supported image MIME types for preprocessing (Jimp cannot process PDF) */
const ENHANCEABLE_TYPES = ['image/png', 'image/jpeg', 'image/jpg'];

interface ExtractedData {
  headers: string[];
  items: Array<{
    serialNumber?: string;
    description?: string;
    unit?: string;
    quantity?: string;
    rate?: string;
    amount?: string;
    [key: string]: string | undefined;
  }>;
  metadata: {
    documentType?: string;
    totalAmount?: string;
    projectName?: string;
    pageNumber?: number;
    totalPages?: number;
    rawBlocks?: number;
  };
}

/** Normalize to array - supports single value or array for backward compatibility */
function toArray<T>(v: T | T[] | undefined): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

async function getProjectRoot(): Promise<string> {
  let currentDir = process.cwd();
  for (let i = 0; i < 10; i++) {
    // Prefer serverless config or test-documents (actual project root); skip .esbuild build dirs
    const hasServerless = fs.existsSync(path.join(currentDir, 'serverless-work-orders.yml'));
    const hasTestDocs = fs.existsSync(path.join(currentDir, 'test-documents'));
    if ((hasServerless || hasTestDocs) && !currentDir.includes('.esbuild')) {
      return currentDir;
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }
  // Fallback: use cwd (for deployed Lambda, cwd may be /var/task)
  return process.cwd();
}

interface LoadDocsInput {
  localFilePaths: string[];
  localFilePathBase?: string;
  pageCount?: number;
  extension?: string;
  s3Bucket?: string;
  s3Keys: string[];
  documentBytesArray: Array<string | { base64?: string; documentBytes?: string; fileName?: string; filename?: string }>;
}

/** Extract page number from filename (e.g. "1.jpeg" -> 1, "page2.jpg" -> 2) for sorting */
function extractPageNumberFromFileName(fileName: string): number {
  const m = (fileName || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 999999;
}

/** Parse documentBytesArray: strings or {base64/documentBytes, fileName/filename}; sort by page number from filename */
function parseAndSortDocumentBytesArray(
  arr: (string | { base64?: string; documentBytes?: string; fileName?: string; filename?: string })[]
): { base64: string; source?: string; pageNum: number }[] {
  const parsed: { base64: string; source?: string; pageNum: number }[] = [];
  arr.forEach((item, idx) => {
    if (item == null) return;
    let base64: string;
    let fileName: string | undefined;
    if (typeof item === 'string') {
      base64 = item;
    } else {
      base64 = (item.base64 ?? item.documentBytes ?? '') as string;
      fileName = (item.fileName ?? item.filename ?? '') as string;
    }
    if (!base64 || typeof base64 !== 'string') return;
    const pageNum = fileName ? extractPageNumberFromFileName(fileName) : idx + 1;
    parsed.push({ base64, source: fileName, pageNum });
  });
  parsed.sort((a, b) => a.pageNum - b.pageNum);
  return parsed;
}

/** Load numbered images: base/1.ext, base/2.ext, ... (first page has headers, rest are data-only) */
async function loadNumberedImages(
  base: string,
  pageCount: number,
  ext: string
): Promise<{ Bytes: Uint8Array; source?: string }[]> {
  const docs: { Bytes: Uint8Array; source?: string }[] = [];
  const projectRoot = await getProjectRoot();
  const extWithDot = ext.startsWith('.') ? ext : `.${ext}`;
  for (let n = 1; n <= pageCount; n++) {
    const name = `${n}${extWithDot}`;
    const fp = base ? `${base.replace(/\/$/, '')}/${name}` : name;
    const filePath = path.isAbsolute(fp) ? fp : path.resolve(projectRoot, fp);
    if (!fs.existsSync(filePath)) continue;
    const buf = fs.readFileSync(filePath);
    docs.push({ Bytes: new Uint8Array(buf), source: fp });
  }
  return docs;
}

async function loadDocuments(input: LoadDocsInput): Promise<{ Bytes: Uint8Array; source?: string }[]> {
  const docs: { Bytes: Uint8Array; source?: string }[] = [];

  // Numbered pattern: localFilePathBase + pageCount + extension (1.ext, 2.ext, 3.ext...)
  if (input.localFilePathBase && input.pageCount && input.pageCount >= 1) {
    const ext = (input.extension || 'jpeg').replace(/^\./, '');
    const numbered = await loadNumberedImages(
      input.localFilePathBase,
      input.pageCount,
      ext
    );
    docs.push(...numbered);
  }

  for (const fp of input.localFilePaths) {
    if (!fp || typeof fp !== 'string') continue;
    const projectRoot = await getProjectRoot();
    const filePath = path.isAbsolute(fp) ? fp : path.resolve(projectRoot, fp);
    if (!fs.existsSync(filePath)) continue;
    const buf = fs.readFileSync(filePath);
    docs.push({ Bytes: new Uint8Array(buf), source: fp });
  }

  if (input.s3Bucket && input.s3Keys.length > 0) {
    for (const key of input.s3Keys) {
      if (!key || typeof key !== 'string') continue;
      try {
        const resp = await s3Client.send(
          new GetObjectCommand({ Bucket: input.s3Bucket, Key: key })
        );
        if (resp.Body) {
          const buf = await resp.Body.transformToByteArray();
          docs.push({ Bytes: buf, source: key });
        }
      } catch {
        // Skip failed S3 fetches
      }
    }
  }

  const parsedB64 = parseAndSortDocumentBytesArray(input.documentBytesArray);
  for (const { base64, source } of parsedB64) {
    try {
      const buf = Buffer.from(base64, 'base64');
      docs.push({ Bytes: new Uint8Array(buf), source });
    } catch {
      // Skip invalid base64
    }
  }

  return docs;
}

/** Extract data rows only (no header row) - for pages 2+ where headers are on page 1 */
function extractDataRowsOnly(blocks: any[], knownHeaders: string[]): any[] {
  const tables = blocks.filter((b: any) => b.BlockType === 'TABLE');
  const blockMap = new Map(blocks.map((b: any) => [b.Id, b]));
  const items: any[] = [];
  const numHeaders = knownHeaders.length;
  const keysByLogicalCol = [
    'serialNumber',
    ...knownHeaders.slice(1).map((h) => normalizeHeaderName(h)),
  ];

  for (const table of tables) {
    const cellIds = getTableCellIds(table);
    const cells = cellIds.map((id: string) => blockMap.get(id)).filter(Boolean);
    if (cells.length === 0) continue;

    const maxRowIndex = Math.max(...cells.map((c: any) => c.RowIndex || 0), 0);
    for (let rowIndex = 1; rowIndex <= maxRowIndex; rowIndex++) {
      const rowCells = cells
        .filter((c: any) => c.RowIndex === rowIndex)
        .sort((a: any, b: any) => (a.ColumnIndex ?? 0) - (b.ColumnIndex ?? 0));
      if (rowCells.length === 0) continue;

      const valuesByCol = new Map<number, string>();
      rowCells.forEach((cell: any) => {
        const colIdx = cell.ColumnIndex ?? 1;
        valuesByCol.set(colIdx, (getCellText(cell, blocks) || '').trim());
      });
      const cols = [...valuesByCol.keys()].sort((a, b) => a - b);
      const minCol = cols[0] ?? 1;
      const maxCol = cols[cols.length - 1] ?? 1;

      // Detect offset: page 2 may have extra leading column(s); col1 empty and col2 = serial
      let offset = 0;
      const v1 = valuesByCol.get(minCol) ?? '';
      const v2 = valuesByCol.get(minCol + 1) ?? '';
      if (!v1 && v2 && /^\d+$/.test(v2) && maxCol - minCol + 1 >= numHeaders) {
        offset = 1;
      }

      const item: any = {};
      for (let i = 0; i < numHeaders; i++) {
        const physicalCol = minCol + offset + i;
        const key = keysByLogicalCol[i];
        item[key] = valuesByCol.get(physicalCol) ?? '';
      }
      if (Object.values(item).some((v) => v && String(v).trim())) {
        items.push(item);
      }
    }
  }

  return items.filter((item) => !isFooterOrSeparatorRow(item) && !isSubheaderRow(item));
}

async function processMultipleDocuments(
  documents: { Bytes: Uint8Array; source?: string }[],
  body: Record<string, unknown>,
  enhanceImage: boolean
): Promise<ExtractedData> {
  const mergedHeaders: string[] = [];
  const mergedItems: any[] = [];
  const mergedMetadata: ExtractedData['metadata'] = {};
  let totalBlocks = 0;

  for (let i = 0; i < documents.length; i++) {
    let doc = documents[i];
    if (enhanceImage) {
      const enhanced = await enhanceImageForTableOCR(
        doc,
        { localFilePath: doc.source, s3Key: doc.source }
      );
      if (enhanced) doc = enhanced;
    }

    const command = new AnalyzeDocumentCommand({
      Document: doc,
      FeatureTypes: ['TABLES', 'FORMS'],
    });
    const response = await textractClient.send(command);
    if (!response.Blocks || response.Blocks.length === 0) continue;

    totalBlocks += response.Blocks.length;

    // Page 1 (index 0): has headers; pages 2+ (index 1,2,3...): data rows only
    if (i === 0) {
      const pageResult = extractStructuredData(response.Blocks);
      if (pageResult.headers.length > 0) mergedHeaders.push(...pageResult.headers);
      mergedItems.push(...pageResult.items);
      if (pageResult.metadata.projectName) mergedMetadata.projectName = pageResult.metadata.projectName;
      if (pageResult.metadata.totalAmount) mergedMetadata.totalAmount = pageResult.metadata.totalAmount;
    } else if (mergedHeaders.length > 0) {
      const items = extractDataRowsOnly(response.Blocks, mergedHeaders);
      mergedItems.push(...items);
    }
  }

  mergedMetadata.totalPages = documents.length;
  mergedMetadata.rawBlocks = totalBlocks;

  // Extract serial from description/unit when empty; fix page-2 column shift
  const setDesc = (it: any, val: string) => {
    it.description = val;
    it.description_of_items_earth = val;
  };
  for (const item of mergedItems) {
    const sn = (item.serialNumber || '').trim();
    const desc = (item.description ?? item.description_of_items_earth ?? '').trim();
    const unit = (item.unit || '').trim();

    if (!sn && desc) {
      if (/^\d+\s/.test(desc)) {
        const m = desc.match(/^(\d+)\s+(.*)$/);
        if (m) {
          item.serialNumber = m[1];
          setDesc(item, m[2].trim());
        }
      } else if (/^\d+$/.test(desc)) {
        item.serialNumber = desc;
        if (unit && unit.length > 20) {
          setDesc(item, unit);
          item.unit = item.quantity ?? '';
          item.quantity = item.rate ?? '';
          item.rate = item.amount ?? '';
          item.amount = '';
        } else {
          setDesc(item, '');
        }
      }
    } else if (!sn && !desc && unit) {
      // Serial + description merged in unit (e.g. "39 100mm dia..." or "200x200x... 46 2016F")
      let m = unit.match(/^(\d+)\s+(.+)$/) || unit.match(/^(\d+)\.\s*(.+)$/);
      if (m) {
        item.serialNumber = m[1];
        setDesc(item, m[2].trim());
        item.unit = item.quantity ?? '';
        item.quantity = item.rate ?? '';
        item.rate = item.amount ?? '';
        item.amount = '';
      } else if (unit.length > 10) {
        const trail = unit.match(/\s(\d{1,3})\s+\d{4}[A-Z]?$/);
        const closing = unit.match(/\s(\d{2})\s+opening/i);
        if (trail) {
          item.serialNumber = trail[1];
          setDesc(item, unit.replace(/\s\d{1,3}\s+\d{4}[A-Z]?$/, '').trim());
        } else if (closing) {
          item.serialNumber = closing[1];
          setDesc(item, unit.replace(/\s\d{2}\s+opening/i, ' opening').trim());
        }
        if (trail || closing) {
          item.unit = item.quantity ?? '';
          item.quantity = item.rate ?? '';
          item.rate = item.amount ?? '';
          item.amount = '';
        }
      }
    }
  }

  return {
    headers: mergedHeaders,
    items: mergedItems,
    metadata: mergedMetadata,
  };
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const rawBody = event.body;
    if (rawBody == null || rawBody === '') {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : (rawBody as Record<string, unknown>);
    const {
      s3Bucket,
      s3Key,
      s3Keys,
      documentBytes,
      documentBytesArray,
      localFilePath,
      localFilePaths,
      localFilePathBase,
      pageCount,
      extension,
      enhanceImage = false,
    } = body;

    // Collect documents - support single, array, or numbered pattern (1.ext, 2.ext, 3.ext...)
    const documents = await loadDocuments({
      localFilePaths: toArray(localFilePaths).length ? toArray(localFilePaths) : toArray(localFilePath),
      localFilePathBase: localFilePathBase as string | undefined,
      pageCount: typeof pageCount === 'number' ? pageCount : undefined,
      extension: extension as string | undefined,
      s3Bucket: s3Bucket as string | undefined,
      s3Keys: toArray(s3Keys).length ? toArray(s3Keys) : toArray(s3Key),
      documentBytesArray: toArray(documentBytesArray).length
        ? toArray(documentBytesArray)
        : toArray(documentBytes),
    });

    if (documents.length === 0) {
      const projectRoot = await getProjectRoot();
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          error: 'No documents provided or files not found',
          received: {
            localFilePaths: toArray(localFilePaths).length ? toArray(localFilePaths) : toArray(localFilePath),
            localFilePathBase,
            pageCount,
            s3KeysCount: toArray(s3Keys).length || toArray(s3Key).length,
            documentBytesCount: toArray(documentBytesArray).length || toArray(documentBytes).length,
          },
          projectRootResolved: projectRoot,
          hint: 'For local paths, use paths relative to project root (e.g. test-documents/page1.jpg)',
        }),
      };
    }

    // Process each document and merge results
    const extractedData = await processMultipleDocuments(documents, body, enhanceImage);

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        success: true,
        data: extractedData,
        totalPages: extractedData.metadata.totalPages ?? 1,
        rawBlocks: extractedData.metadata.rawBlocks ?? 0,
      }),
    };
  } catch (error: any) {
    console.error('Error extracting OCR data:', error);
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({ 
        error: 'Internal server error',
        message: error.message || 'Unknown error',
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      }),
    };
  }
};

function extractStructuredData(blocks: any[]): ExtractedData {
  const headers: string[] = [];
  const items: any[] = [];
  const metadata: any = {};

  const tables = blocks.filter((b: any) => b.BlockType === 'TABLE');
  const blockMap = new Map(blocks.map((b: any) => [b.Id, b]));

  // Process each table separately to avoid mixing cells from different tables
  let bestResult = { headers: [] as string[], items: [] as any[], score: -1 };

  for (const table of tables) {
    const tableCellIds = getTableCellIds(table);
    const cells = tableCellIds
      .map((id: string) => blockMap.get(id))
      .filter(Boolean);

    if (cells.length === 0) continue;

    const result = extractTableData(cells, blocks);
    const hasBoqHeaders = result.headers.some((h: string) =>
      /qty|rate|amount|unit|sl\s*no|si\s*no|sr\s*no|hsn|description|material|column/i.test(h)
    );
    const score = (result.items.length * 100) + result.headers.length;

    // Prefer BOQ-like tables; if none match, take table with most data
    if (score > bestResult.score) {
      if (hasBoqHeaders || result.headers.length >= 3) {
        bestResult = { ...result, score };
      } else if (bestResult.headers.length === 0 && result.headers.length > 0) {
        bestResult = { ...result, score }; // Fallback: use any table with headers
      }
    }
  }

  // Fallback: if no table found with child cells, use all cells (legacy behavior)
  if (bestResult.headers.length === 0) {
    const cells = blocks.filter((b: any) => b.BlockType === 'CELL');
    const fallback = extractTableData(cells, blocks);
    bestResult = { ...fallback, score: fallback.items.length * 100 + fallback.headers.length };
  }

  Object.assign(headers, bestResult.headers);
  items.push(...bestResult.items);

  // When serialNumber is empty but description starts with a number (e.g. "17 Priming..."), extract it
  for (const item of items) {
    const sn = (item.serialNumber || '').trim();
    const desc = (item.description || '').trim();
    if (!sn && desc && /^\d+\s/.test(desc)) {
      const match = desc.match(/^(\d+)\s+(.*)$/);
      if (match) {
        item.serialNumber = match[1];
        item.description = match[2].trim();
      }
    }
  }

  // Headers must not contain numbers - strip digits, trim, collapse spaces
  for (let i = 0; i < headers.length; i++) {
    let h = (headers[i] || '').replace(/\d/g, '').replace(/\s+/g, ' ').trim();
    if (!h) h = `Column ${i + 1}`; // Keep placeholder if stripping made empty
    headers[i] = h;
  }
  // First header is always "Sl No" (BOQ convention)
  if (headers.length > 0) {
    headers[0] = 'Sl No';
  }

  // Extract metadata from document text
  const words = blocks.filter(block => block.BlockType === 'WORD');
  const allText = words.map(block => block.Text || '').join(' ');

  // Try to extract project name, total amount, etc.
  const totalMatch = allText.match(/total[:\s]+([\d,]+\.?\d*)/i);
  if (totalMatch) {
    metadata.totalAmount = totalMatch[1];
  }

  const projectMatch = allText.match(/(?:project|work|specification)[:\s]+([^\n]+)/i);
  if (projectMatch) {
    metadata.projectName = projectMatch[1].trim();
  }

  return {
    headers,
    items,
    metadata,
  };
}

/**
 * Enhance image for tabular OCR - reduces row overlap and improves table extraction.
 * Applies: normalize (auto-contrast), contrast boost, greyscale, optional upscale.
 * Only processes PNG/JPEG; PDF is passed through unchanged.
 */
async function enhanceImageForTableOCR(
  document: { Bytes?: Uint8Array },
  body: { localFilePath?: string; s3Key?: string }
): Promise<{ Bytes: Uint8Array } | null> {
  const bytes = document.Bytes;
  if (!bytes || bytes.length === 0) return null;

  const ext = (body.localFilePath || body.s3Key || '').toLowerCase();
  const isImage = /\.(png|jpe?g|jfif)$/i.test(ext) ||
    (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) || // PNG
    (bytes[0] === 0xff && bytes[1] === 0xd8); // JPEG
  if (!isImage) return null;

  try {
    const jimp = await Jimp.read(Buffer.from(bytes));
    const w = jimp.getWidth();
    const h = jimp.getHeight();

    jimp
      .normalize()
      .contrast(0.15)
      .greyscale();

    // Upscale small images for better table/row detection (Textract prefers ~150+ DPI)
    if (w < 1200 || h < 1200) {
      const scale = Math.min(2, 1500 / Math.min(w, h));
      jimp.scale(scale);
    }

    const outBuffer = await jimp.getBufferAsync(Jimp.MIME_PNG);
    return { Bytes: new Uint8Array(outBuffer) };
  } catch {
    return null;
  }
}

/** Get cell IDs that belong to a TABLE (via CHILD relationships) */
function getTableCellIds(table: any): string[] {
  const rel = table.Relationships?.find((r: any) => r.Type === 'CHILD');
  return rel?.Ids || [];
}

/** Typical BOQ header keywords (case-insensitive) */
const HEADER_KEYWORDS = /sl\s*no|si\s*no|sr\s*no|qty|quantity|rate|amount|unit|description|hsn|sac|material|specification/i;

/** Score how header-like a row's content is */
function scoreHeaderLikelihood(cells: any[], blocks: any[], rowIndex: number): number {
  const rowCells = cells.filter((c: any) => c.RowIndex === rowIndex);
  let score = 0;
  for (const cell of rowCells) {
    const text = getCellText(cell, blocks).toLowerCase();
    if (HEADER_KEYWORDS.test(text)) score += 2;
    if (text.length < 50 && /^[a-z\s\/\-]+$/i.test(text)) score += 1; // Short, alpha
  }
  return score;
}

/** Extract headers and items from a single table's cells */
function extractTableData(cells: any[], blocks: any[]): { headers: string[]; items: any[] } {
  const headers: { index: number; name: string }[] = [];
  const items: any[] = [];

  // Find header row: 1) COLUMN_HEADER, 2) RowIndex 1, 3) Row with best header-like content
  let headerRowIndex = 1;
  const colHeaderCells = cells.filter((c: any) => c.EntityType === 'COLUMN_HEADER');
  if (colHeaderCells.length > 0) {
    headerRowIndex = Math.min(...colHeaderCells.map((c: any) => c.RowIndex || 1));
  } else {
    const maxRow = Math.max(...cells.map((c: any) => c.RowIndex || 0), 1);
    let bestScore = scoreHeaderLikelihood(cells, blocks, 1);
    for (let r = 2; r <= Math.min(maxRow, 5); r++) {
      const s = scoreHeaderLikelihood(cells, blocks, r);
      if (s > bestScore) {
        bestScore = s;
        headerRowIndex = r;
      }
    }
  }

  const headerCells = cells
    .filter((c: any) => c.RowIndex === headerRowIndex)
    .sort((a: any, b: any) => (a.ColumnIndex ?? 0) - (b.ColumnIndex ?? 0));

  // Build headers by ColumnIndex - use ColumnIndex as key for correct mapping
  headerCells.forEach((cell: any) => {
    const colIdx = cell.ColumnIndex ?? headers.length + 1;
    const text = getCellText(cell, blocks);
    const name = (text?.trim()) ? text.trim() : `column_${colIdx}`;
    headers.push({ index: colIdx, name });
  });

  const maxColIndex = Math.max(...headers.map((h) => h.index), ...cells.map((c: any) => c.ColumnIndex ?? 0));
  const headerNamesByCol = new Map<number, string>();
  headers.forEach((h) => headerNamesByCol.set(h.index, h.name));

  const maxRowIndex = Math.max(...cells.map((c: any) => c.RowIndex || 0), 0);

  for (let rowIndex = headerRowIndex + 1; rowIndex <= maxRowIndex; rowIndex++) {
    const rowCells = cells.filter((c: any) => c.RowIndex === rowIndex);
    if (rowCells.length === 0) continue;

    // Initialize item with ALL columns (1..maxColIndex); column 1 is always serialNumber
    const item: any = {};
    for (let col = 1; col <= maxColIndex; col++) {
      const key = col === 1 ? 'serialNumber' : normalizeHeaderName(headerNamesByCol.get(col) || `column_${col}`);
      item[key] = '';
    }

    // Map each cell to its column by ColumnIndex; column 1 -> serialNumber always
    rowCells.forEach((cell: any) => {
      const colIdx = cell.ColumnIndex ?? 1;
      const text = getCellText(cell, blocks);
      const key = colIdx === 1 ? 'serialNumber' : normalizeHeaderName(headerNamesByCol.get(colIdx) || `column_${colIdx}`);
      item[key] = text?.trim() ?? '';
    });

    if (Object.values(item).some((val) => val && String(val).trim())) {
      items.push(item);
    }
  }

  const sortedHeaders = headers.sort((a, b) => a.index - b.index).map((h) => h.name);
  const filteredItems = items.filter(
    (item) => !isFooterOrSeparatorRow(item) && !isSubheaderRow(item)
  );
  return collapseMaterialCodeColumns(sortedHeaders, filteredItems);
}

/** Skip subheader rows like "1 2 3 4 5 6" (column numbers) or "Earth 2","3","4","5","6" */
function isSubheaderRow(item: Record<string, string>): boolean {
  const vals = Object.values(item).map((v) => (v || '').trim()).filter(Boolean);
  if (vals.length < 3) return false;
  // Row is just single digits 1-6
  const allSingleDigits = vals.every((v) => /^[1-6]$/.test(v));
  if (allSingleDigits) return true;
  // Pattern: unit=3, qty=4, rate=5, amount=6 (column number row)
  const u = (item.unit || '').trim();
  const q = (item.quantity || '').trim();
  const r = (item.rate || '').trim();
  const a = (item.amount || '').trim();
  if (/^[1-6]$/.test(u) && /^[1-6]$/.test(q) && /^[1-6]$/.test(r) && /^[1-6]$/.test(a)) return true;
  return false;
}

/**
 * Exclude rows that are footer, separator, or non-data (like Excel - each bordered row
 * is one data entry; content after table borders should not be included).
 */
function isFooterOrSeparatorRow(item: Record<string, string>): boolean {
  const allText = Object.values(item).join(' ').toLowerCase();

  // Footer patterns: company info, page numbers, contact details
  const footerPatterns = [
    /\bpage\s+\d+\s+of\s+\d+\b/i,
    /\bregd\s*\/?\s*corp\s+office\b/i,
    /\bwebsite\s*:/i,
    /\bemail\s*:/i,
    /\bcin\s*:/i,
    /\btelephone\s+no\b/i,
    /\bfax\s+no\s*:/i,
    /\bcorporate\s+identification\b/i,
    /\bjoint\s+venture\b/i,
    /\.com\s*\.?\s*email/i,
  ];

  if (footerPatterns.some((p) => p.test(allText))) return true;

  // Separator row: mostly dashes, underscores, or very short non-numeric
  const cleanText = allText.replace(/[\s\-_]+/g, '').trim();
  if (cleanText.length <= 2 && !/\d/.test(cleanText)) return true;

  return false;
}

/**
 * TPWODL/schedule format: "Material Code Description Details" is ONE column but Textract
 * often splits it into 2 (column_2 + description). Column2 contains serial/sub-item numbers
 * (1.0030, 1.0040) when Sr No is empty - put those in serialNumber, NOT in description.
 */
function collapseMaterialCodeColumns(
  headers: string[],
  items: any[]
): { headers: string[]; items: any[] } {
  const serialNumberPattern = /^[\d.]+$/; // e.g. 1.0030, 1.0040, 1.0010

  // Find column_2 index - generic header between Sr No and Material Code Description
  const col2Idx = headers.findIndex((h) =>
    /^column_\d+$/.test(h) || (h.toLowerCase().replace(/[^a-z0-9]/g, '') === 'column2')
  );

  if (col2Idx < 0) return { headers, items };

  const cleanedHeaders = headers.filter((_, i) => i !== col2Idx);
  const col2Key = normalizeHeaderName(headers[col2Idx]);
  const serialKey = 'serialNumber';

  const cleanedItems = items.map((item) => {
    const copy = { ...item };
    const col2Val = (copy[col2Key] || '').trim();
    const serialVal = (copy[serialKey] || '').trim();

    // column2 has serial/sub-item numbers (1.0030, 1.0040) when Sr No is empty - use for serialNumber
    if (serialVal === '' && col2Val && serialNumberPattern.test(col2Val)) {
      copy[serialKey] = col2Val;
    }

    delete copy[col2Key];
    return copy;
  });

  return { headers: cleanedHeaders, items: cleanedItems };
}

function getCellText(cell: any, blocks: any[]): string {
  if (!cell.Relationships || !cell.Relationships[0]) {
    return '';
  }

  const wordIds = cell.Relationships[0].Ids || [];
  const words = wordIds
    .map((id: string) => blocks.find(block => block.Id === id))
    .filter(Boolean)
    .map((block: any) => block.Text)
    .join(' ');

  return words;
}

function normalizeHeaderName(header: string): string {
  // Strip digits from header for consistent mapping (Sl No 1 -> Sl No)
  const cleaned = (header || '').replace(/\d/g, '').replace(/\s+/g, ' ').trim();
  const normalized = cleaned.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, '_')
    .trim();

  const mappings: Record<string, string> = {
    'sl_no': 'serialNumber', 'sl_no_1': 'serialNumber',
    'si_no': 'serialNumber', 'si_no_1': 'serialNumber',
    'sr_no': 'serialNumber', 'sr_no_1': 'serialNumber',
    's_no': 'serialNumber', 'description_of_items': 'description',
    'description_of_items_earth': 'description',
    'description': 'description', 'item_description': 'description',
    'material_code_description_details_specifications': 'description',
    'qty': 'quantity', 'quantity': 'quantity', 'qnty': 'quantity',
    'rate': 'rate', 'rate_in_rs': 'rate', 'amount': 'amount',
    'amount_in_rs': 'amount', 'amount_inr': 'amount', 'unit': 'unit',
    'hsn_sac_code': 'hsnSacCode',
  };
  return mappings[normalized] || normalized;
}
