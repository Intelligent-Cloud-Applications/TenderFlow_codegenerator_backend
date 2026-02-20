# Work Orders Module - OCR Extraction API

## OCR Extraction Endpoint

### POST `/work-orders/ocr/extract`

Extracts structured data from BOQ (Bill of Quantities) and specification documents using AWS Textract.

#### Request Body

**Option 1: Using Local File Path (for testing)**
```json
{
  "localFilePath": "test-documents/boq-specification.jpg"
}
```

**Option 2: Using S3 Object**
```json
{
  "s3Bucket": "your-bucket-name",
  "s3Key": "path/to/document.jpg"
}
```

**Option 3: Using Base64 Encoded Image**
```json
{
  "documentBytes": "base64-encoded-image-string"
}
```

#### Response

```json
{
  "success": true,
  "data": {
    "headers": [
      "SI No",
      "Description of Items",
      "Unit",
      "Qnty",
      "Rate (in Rs)",
      "Amount in Rs"
    ],
    "items": [
      {
        "serialNumber": "1",
        "description": "Earth work excavation in foundation...",
        "unit": "cum",
        "quantity": "108.396",
        "rate": "276.89",
        "amount": "30013.77"
      },
      {
        "serialNumber": "2",
        "description": "Filling foundation and plinth...",
        "unit": "Cum",
        "quantity": "45.142",
        "rate": "401.17",
        "amount": "18109.62"
      }
    ],
    "metadata": {
      "projectName": "INSTALLATION, ELECTRIFICATION & ENERGISATION...",
      "totalAmount": "537854.69",
      "pageNumber": 1
    }
  },
  "rawBlocks": 1250
}
```

#### Features

- ✅ Extracts table data with headers
- ✅ Normalizes column names (SI No → serialNumber, Qnty → quantity, etc.)
- ✅ Extracts metadata (project name, total amounts)
- ✅ Supports both S3 objects and base64 encoded documents
- ✅ Handles multiple document formats (PDF, PNG, JPEG)
- ✅ Returns structured JSON data ready for database insertion

#### Example Usage

**Using cURL:**
```bash
curl -X POST https://your-api-url/work-orders/ocr/extract \
  -H "Content-Type: application/json" \
  -d '{
    "s3Bucket": "tenderflow-documents",
    "s3Key": "boq/specification.jpg"
  }'
```

**Using JavaScript:**
```javascript
const response = await fetch('/work-orders/ocr/extract', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    s3Bucket: 'tenderflow-documents',
    s3Key: 'boq/specification.jpg'
  })
});

const result = await response.json();
console.log(result.data.items); // Array of extracted items
```

**Local Testing with Image:**
```powershell
# Place your image in test-documents/ folder
# Then run:
.\test-ocr.ps1 boq-specification.jpg
```

#### Error Responses

**400 Bad Request:**
```json
{
  "error": "Either s3Bucket/s3Key or documentBytes is required"
}
```

**500 Internal Server Error:**
```json
{
  "error": "Internal server error",
  "message": "Error details"
}
```

#### Notes

- The function has a 60-second timeout and 1024MB memory allocation
- **Supported Image Formats**: PNG, JPEG, JPG (PDF also supported)
- **Maximum image size**: 5MB per image
- **Recommended**: Use high-resolution images for better OCR accuracy
- Extracted data is normalized for easy database insertion
- Headers are automatically detected from the first table row
- For local testing, use the `localFilePath` parameter with image files