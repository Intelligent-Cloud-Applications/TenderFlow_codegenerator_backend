import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { TextractClient, AnalyzeDocumentCommand, DetectDocumentTextCommand } from '@aws-sdk/client-textract';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import * as fs from 'fs';
import * as path from 'path';

const textractClient = new TextractClient({});
const s3Client = new S3Client({});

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
    const { s3Bucket, s3Key, documentBytes, localFilePath } = body;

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

    // Use AnalyzeDocument for forms and tables (better for structured data)
    const command = new AnalyzeDocumentCommand({
      Document: document,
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

  // Find table blocks
  const tables = blocks.filter(block => block.BlockType === 'TABLE');
  const cells = blocks.filter(block => block.BlockType === 'CELL');

  // Extract headers from first row of tables
  const headerCells = cells.filter(cell => cell.RowIndex === 1);
  headerCells.forEach(cell => {
    const text = getCellText(cell, blocks);
    if (text && text.trim()) {
      headers.push(text.trim());
    }
  });

  // Extract data rows
  const maxRowIndex = Math.max(...cells.map(cell => cell.RowIndex || 0), 0);
  
  for (let rowIndex = 2; rowIndex <= maxRowIndex; rowIndex++) {
    const rowCells = cells.filter(cell => cell.RowIndex === rowIndex);
    if (rowCells.length === 0) continue;

    const item: any = {};
    rowCells.forEach((cell, index) => {
      const text = getCellText(cell, blocks);
      const headerName = headers[index] || `column_${index + 1}`;
      
      // Normalize header names
      const normalizedHeader = normalizeHeaderName(headerName);
      item[normalizedHeader] = text?.trim() || '';
    });

    // Only add item if it has meaningful data
    if (Object.values(item).some(val => val && val.toString().trim())) {
      items.push(item);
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
  const normalized = header.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, '_')
    .trim();

  // Map common variations
  const mappings: Record<string, string> = {
    'si_no': 'serialNumber',
    'sr_no': 'serialNumber',
    's_no': 'serialNumber',
    'description': 'description',
    'item_description': 'description',
    'qty': 'quantity',
    'quantity': 'quantity',
    'qnty': 'quantity',
    'rate': 'rate',
    'rate_in_rs': 'rate',
    'amount': 'amount',
    'amount_in_rs': 'amount',
    'unit': 'unit',
  };

  return mappings[normalized] || normalized;
}
