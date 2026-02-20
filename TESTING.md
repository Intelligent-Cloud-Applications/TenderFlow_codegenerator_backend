# Local Testing Guide for OCR Extraction

## Prerequisites

1. **AWS Credentials**: Make sure your AWS credentials are configured
   ```bash
   aws configure
   ```

2. **Install Dependencies**:
   ```bash
   npm install
   ```

3. **Place Test Image**: 
   - Put your test image (PNG, JPEG, or JPG) in the `test-documents/` folder
   - Example: `test-documents/boq-specification.jpg` or `test-documents/boq-specification.png`

## Testing Methods

### Method 1: Using Local File Path (Recommended for Testing)

1. **Place your image** in `test-documents/` folder:
   ```
   test-documents/
   └── boq-specification.jpg
   ```
   Or:
   ```
   test-documents/
   └── boq-specification.png
   ```

2. **Update the test event** file (`test-events/ocr-extract-local.json`):
   ```json
   {
     "body": "{\"localFilePath\": \"test-documents/boq-specification.jpg\"}"
   }
   ```
   Or for PNG:
   ```json
   {
     "body": "{\"localFilePath\": \"test-documents/boq-specification.png\"}"
   }
   ```

3. **Run the test**:
   ```bash
   serverless invoke local -f extractOCR --config serverless-work-orders.yml --path test-events/ocr-extract-local.json
   ```

   **Windows PowerShell:**
   ```powershell
   npx serverless invoke local -f extractOCR --config serverless-work-orders.yml --path test-events/ocr-extract-local.json
   ```

### Method 2: Using Absolute File Path

If your image is elsewhere, use absolute path:

```json
{
  "body": "{\"localFilePath\": \"C:/Users/YourName/Documents/boq.jpg\"}"
}
```

Or relative to project root:
```json
{
  "body": "{\"localFilePath\": \"./test-documents/boq-specification.jpg\"}"
}
```

### Method 3: Using S3 (Requires AWS Access)

1. **Upload image to S3** first
2. **Update** `test-events/ocr-extract-s3.json`:
   ```json
   {
     "body": "{\"s3Bucket\": \"your-bucket-name\", \"s3Key\": \"path/to/document.jpg\"}"
   }
   ```
3. **Run**:
   ```bash
   serverless invoke local -f extractOCR --config serverless-work-orders.yml --path test-events/ocr-extract-s3.json
   ```

### Method 4: Using Base64 Encoded Image

1. **Convert image to base64**:
   ```bash
   # Linux/Mac
   base64 -i test-documents/boq.jpg > base64-output.txt
   
   # Windows PowerShell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("test-documents/boq.jpg")) | Out-File base64-output.txt
   ```

2. **Update** `test-events/ocr-extract-base64.json` with the base64 string
3. **Run**:
   ```bash
   serverless invoke local -f extractOCR --config serverless-work-orders.yml --path test-events/ocr-extract-base64.json
   ```

## Expected Output

```json
{
  "statusCode": 200,
  "headers": {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  },
  "body": "{\"success\":true,\"data\":{\"headers\":[\"SI No\",\"Description\",\"Unit\",\"Qnty\",\"Rate\",\"Amount\"],\"items\":[{\"serialNumber\":\"1\",\"description\":\"Earth work excavation...\",\"unit\":\"cum\",\"quantity\":\"108.396\",\"rate\":\"276.89\",\"amount\":\"30013.77\"}],\"metadata\":{\"projectName\":\"...\",\"totalAmount\":\"...\"}},\"rawBlocks\":1250}"
}
```

## Troubleshooting

### Error: "File not found"
- Check the file path is correct
- Use absolute path if relative path doesn't work
- Ensure file exists in the specified location

### Error: "AWS credentials not configured"
```bash
aws configure
# Enter your Access Key ID, Secret Access Key, Region, and Output format
```

### Error: "Module not found"
```bash
npm install
```

### Error: "Textract service not available"
- Ensure you have AWS Textract access in your AWS account
- Check your IAM permissions include Textract access
- Verify you're in the correct AWS region

## Quick Test Script

Create a file `test-ocr.ps1` (Windows) or `test-ocr.sh` (Linux/Mac):

**Windows (test-ocr.ps1):**
```powershell
$image = "test-documents/boq-specification.jpg"
$event = @{
    body = "{`"localFilePath`": `"$image`"}"
} | ConvertTo-Json -Compress

$eventFile = "test-events/temp-event.json"
@{ body = $event } | ConvertTo-Json | Out-File $eventFile

npx serverless invoke local -f extractOCR --config serverless-work-orders.yml --path $eventFile
```

**Linux/Mac (test-ocr.sh):**
```bash
#!/bin/bash
IMAGE="test-documents/boq-specification.jpg"
EVENT_FILE="test-events/temp-event.json"

cat > $EVENT_FILE << EOF
{
  "body": "{\"localFilePath\": \"$IMAGE\"}"
}
EOF

serverless invoke local -f extractOCR --config serverless-work-orders.yml --path $EVENT_FILE
```

Run:
```bash
# Windows
.\test-ocr.ps1

# Linux/Mac
chmod +x test-ocr.sh
./test-ocr.sh
```
