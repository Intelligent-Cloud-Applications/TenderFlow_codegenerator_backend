"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// modules/work-orders/functions/work-orders/ocr-extract.ts
var ocr_extract_exports = {};
__export(ocr_extract_exports, {
  main: () => main
});
module.exports = __toCommonJS(ocr_extract_exports);
var import_client_textract = require("@aws-sdk/client-textract");
var import_client_s3 = require("@aws-sdk/client-s3");
var fs = __toESM(require("fs"));
var path = __toESM(require("path"));
var textractClient = new import_client_textract.TextractClient({});
var s3Client = new import_client_s3.S3Client({});
var main = async (event) => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({ error: "Request body is required" })
      };
    }
    const body = JSON.parse(event.body);
    const { s3Bucket, s3Key, documentBytes, localFilePath } = body;
    let document;
    if (localFilePath) {
      let filePath;
      if (path.isAbsolute(localFilePath)) {
        filePath = localFilePath;
      } else {
        let currentDir = process.cwd();
        let projectRoot = currentDir;
        const maxDepth = 10;
        let depth = 0;
        while (currentDir !== path.dirname(currentDir) && depth < maxDepth) {
          const hasPackageJson = fs.existsSync(path.join(currentDir, "package.json"));
          const hasServerlessYml = fs.existsSync(path.join(currentDir, "serverless.yml"));
          const hasServerlessWorkOrders = fs.existsSync(path.join(currentDir, "serverless-work-orders.yml"));
          const hasTestDocuments = fs.existsSync(path.join(currentDir, "test-documents"));
          if (hasPackageJson || hasServerlessYml || hasServerlessWorkOrders || hasTestDocuments) {
            projectRoot = currentDir;
            if (hasTestDocuments) {
              break;
            }
          }
          currentDir = path.dirname(currentDir);
          depth++;
        }
        filePath = path.resolve(projectRoot, localFilePath);
      }
      if (!fs.existsSync(filePath)) {
        return {
          statusCode: 400,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          },
          body: JSON.stringify({
            error: "File not found",
            requestedPath: localFilePath,
            resolvedPath: filePath,
            currentWorkingDir: process.cwd(),
            hint: "Use path relative to project root (e.g., test-documents/image.jpg) or absolute path"
          })
        };
      }
      const fileBuffer = fs.readFileSync(filePath);
      document = { Bytes: new Uint8Array(fileBuffer) };
    } else if (s3Bucket && s3Key) {
      const s3Response = await s3Client.send(new import_client_s3.GetObjectCommand({
        Bucket: s3Bucket,
        Key: s3Key
      }));
      if (!s3Response.Body) {
        return {
          statusCode: 400,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          },
          body: JSON.stringify({ error: "Failed to retrieve document from S3" })
        };
      }
      const arrayBuffer = await s3Response.Body.transformToByteArray();
      document = { Bytes: arrayBuffer };
    } else if (documentBytes) {
      const buffer = Buffer.from(documentBytes, "base64");
      document = { Bytes: new Uint8Array(buffer) };
    } else {
      return {
        statusCode: 400,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({
          error: "One of the following is required: localFilePath, s3Bucket/s3Key, or documentBytes",
          options: {
            localFilePath: "Path to local file (for testing)",
            s3Bucket: "S3 bucket name",
            s3Key: "S3 object key",
            documentBytes: "Base64 encoded document"
          }
        })
      };
    }
    const command = new import_client_textract.AnalyzeDocumentCommand({
      Document: document,
      FeatureTypes: ["TABLES", "FORMS"]
    });
    const response = await textractClient.send(command);
    if (!response.Blocks) {
      return {
        statusCode: 500,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({ error: "No data extracted from document" })
      };
    }
    const extractedData = extractStructuredData(response.Blocks);
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify({
        success: true,
        data: extractedData,
        rawBlocks: response.Blocks.length
      })
    };
  } catch (error) {
    console.error("Error extracting OCR data:", error);
    return {
      statusCode: 500,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify({
        error: "Internal server error",
        message: error.message || "Unknown error",
        stack: process.env.NODE_ENV === "development" ? error.stack : void 0
      })
    };
  }
};
function extractStructuredData(blocks) {
  const headers = [];
  const items = [];
  const metadata = {};
  const tables = blocks.filter((block) => block.BlockType === "TABLE");
  const cells = blocks.filter((block) => block.BlockType === "CELL");
  const headerCells = cells.filter((cell) => cell.RowIndex === 1);
  headerCells.forEach((cell) => {
    const text = getCellText(cell, blocks);
    if (text && text.trim()) {
      headers.push(text.trim());
    }
  });
  const maxRowIndex = Math.max(...cells.map((cell) => cell.RowIndex || 0), 0);
  for (let rowIndex = 2; rowIndex <= maxRowIndex; rowIndex++) {
    const rowCells = cells.filter((cell) => cell.RowIndex === rowIndex);
    if (rowCells.length === 0) continue;
    const item = {};
    rowCells.forEach((cell, index) => {
      const text = getCellText(cell, blocks);
      const headerName = headers[index] || `column_${index + 1}`;
      const normalizedHeader = normalizeHeaderName(headerName);
      item[normalizedHeader] = text?.trim() || "";
    });
    if (Object.values(item).some((val) => val && val.toString().trim())) {
      items.push(item);
    }
  }
  const words = blocks.filter((block) => block.BlockType === "WORD");
  const allText = words.map((block) => block.Text || "").join(" ");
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
    metadata
  };
}
function getCellText(cell, blocks) {
  if (!cell.Relationships || !cell.Relationships[0]) {
    return "";
  }
  const wordIds = cell.Relationships[0].Ids || [];
  const words = wordIds.map((id) => blocks.find((block) => block.Id === id)).filter(Boolean).map((block) => block.Text).join(" ");
  return words;
}
function normalizeHeaderName(header) {
  const normalized = header.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "_").trim();
  const mappings = {
    "si_no": "serialNumber",
    "sr_no": "serialNumber",
    "s_no": "serialNumber",
    "description": "description",
    "item_description": "description",
    "qty": "quantity",
    "quantity": "quantity",
    "qnty": "quantity",
    "rate": "rate",
    "rate_in_rs": "rate",
    "amount": "amount",
    "amount_in_rs": "amount",
    "unit": "unit"
  };
  return mappings[normalized] || normalized;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  main
});
//# sourceMappingURL=ocr-extract.js.map
