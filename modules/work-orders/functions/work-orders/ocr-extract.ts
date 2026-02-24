import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { TextractClient, AnalyzeDocumentCommand } from '@aws-sdk/client-textract';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import * as fs from 'fs';
import * as path from 'path';
import Jimp from 'jimp';

const textractClient = new TextractClient({});
const s3Client = new S3Client({});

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
  };
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const body = JSON.parse(event.body);
    const { s3Bucket, s3Key, documentBytes, localFilePath, enhanceImage = false } = body;

    let document: { Bytes?: Uint8Array; S3Object?: { Bucket: string; Name: string } };

    // Support local file path for testing
    if (localFilePath) {
      // Resolve path relative to project root (not build directory)
      let filePath: string;
      
      // If absolute path, use as is
      if (path.isAbsolute(localFilePath)) {
        filePath = localFilePath;
      } else {
        // Find project root by walking up from current working directory
        // Serverless local runs from .esbuild/.build, so we need to go up to project root
        let currentDir = process.cwd();
        let projectRoot = currentDir;
        const maxDepth = 10; // Prevent infinite loop
        let depth = 0;
        
        // Walk up directories to find project root (where package.json or serverless.yml exists)
        while (currentDir !== path.dirname(currentDir) && depth < maxDepth) {
          const hasPackageJson = fs.existsSync(path.join(currentDir, 'package.json'));
          const hasServerlessYml = fs.existsSync(path.join(currentDir, 'serverless.yml'));
          const hasServerlessWorkOrders = fs.existsSync(path.join(currentDir, 'serverless-work-orders.yml'));
          const hasTestDocuments = fs.existsSync(path.join(currentDir, 'test-documents'));
          
          if (hasPackageJson || hasServerlessYml || hasServerlessWorkOrders || hasTestDocuments) {
            projectRoot = currentDir;
            // If we found test-documents folder, this is definitely the project root
            if (hasTestDocuments) {
              break;
            }
          }
          currentDir = path.dirname(currentDir);
          depth++;
        }
        
        filePath = path.resolve(projectRoot, localFilePath);
      }
      
      // Check if file exists
      if (!fs.existsSync(filePath)) {
        return {
          statusCode: 400,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ 
            error: 'File not found',
            requestedPath: localFilePath,
            resolvedPath: filePath,
            currentWorkingDir: process.cwd(),
            hint: 'Use path relative to project root (e.g., test-documents/image.jpg) or absolute path'
          }),
        };
      }

      const fileBuffer = fs.readFileSync(filePath);
      document = { Bytes: new Uint8Array(fileBuffer) };
    }
    // Support S3 object
    else if (s3Bucket && s3Key) {
      const s3Response = await s3Client.send(new GetObjectCommand({
        Bucket: s3Bucket,
        Key: s3Key,
      }));

      if (!s3Response.Body) {
        return {
          statusCode: 400,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Failed to retrieve document from S3' }),
        };
      }

      const arrayBuffer = await s3Response.Body.transformToByteArray();
      document = { Bytes: arrayBuffer };
    }
    // Support base64 encoded document
    else if (documentBytes) {
      const buffer = Buffer.from(documentBytes, 'base64');
      document = { Bytes: new Uint8Array(buffer) };
    } else {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ 
          error: 'One of the following is required: localFilePath, s3Bucket/s3Key, or documentBytes',
          options: {
            localFilePath: 'Path to local file (for testing)',
            s3Bucket: 'S3 bucket name',
            s3Key: 'S3 object key',
            documentBytes: 'Base64 encoded document'
          }
        }),
      };
    }

    // Optional: enhance image before OCR (off by default - can degrade header detection)
    const docToAnalyze = enhanceImage
      ? (await enhanceImageForTableOCR(document, body)) ?? document
      : document;

    // Use AnalyzeDocument for forms and tables (better for structured data)
    const command = new AnalyzeDocumentCommand({
      Document: docToAnalyze,
      FeatureTypes: ['TABLES', 'FORMS'],
    });

    const response = await textractClient.send(command);

    if (!response.Blocks) {
      return {
        statusCode: 500,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'No data extracted from document' }),
      };
    }

    // Extract structured data
    const extractedData = extractStructuredData(response.Blocks);

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        success: true,
        data: extractedData,
        rawBlocks: response.Blocks.length,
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
    bestResult = extractTableData(cells, blocks);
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
  // First header is always "Sl No" when it matches Sl/SI/Sr No
  if (headers.length > 0) {
    const first = headers[0].toLowerCase().replace(/\s/g, '');
    if (/^(sl|si|sr)no\.?$/.test(first) || first === 'slno' || /slno|sino|srno/.test(first)) {
      headers[0] = 'Sl No';
    }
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

    // Initialize item with ALL columns (1..maxColIndex) so column2 is always present
    const item: any = {};
    for (let col = 1; col <= maxColIndex; col++) {
      const headerName = headerNamesByCol.get(col) || `column_${col}`;
      const normalizedHeader = normalizeHeaderName(headerName);
      item[normalizedHeader] = '';
    }

    // Map each cell to its column by ColumnIndex - prevents serial number going to column2
    rowCells.forEach((cell: any) => {
      const colIdx = cell.ColumnIndex ?? 1;
      const text = getCellText(cell, blocks);
      const headerName = headerNamesByCol.get(colIdx) || `column_${colIdx}`;
      const normalizedHeader = normalizeHeaderName(headerName);
      item[normalizedHeader] = text?.trim() ?? '';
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
    'description': 'description', 'item_description': 'description',
    'material_code_description_details_specifications': 'description',
    'qty': 'quantity', 'quantity': 'quantity', 'qnty': 'quantity',
    'rate': 'rate', 'rate_in_rs': 'rate', 'amount': 'amount',
    'amount_in_rs': 'amount', 'amount_inr': 'amount', 'unit': 'unit',
    'hsn_sac_code': 'hsnSacCode',
  };
  return mappings[normalized] || normalized;
}
