# Test Documents Directory

Place your test images (PNG, JPEG, JPG) in this directory for local OCR testing.

## Supported Image Formats
- PNG (.png)
- JPEG (.jpg, .jpeg)
- PDF (.pdf) - also supported

## Example Files
You can use BOQ documents, specification sheets, or any image with tables that you want to extract data from.

## Usage

1. Place your image file in this folder (e.g., `boq-specification.jpg` or `boq-specification.png`)
2. Use the test event file: `test-events/ocr-extract-local.json`
3. Update the `localFilePath` in the test event to match your image filename
4. Run: `npx serverless invoke local -f extractOCR --config serverless-work-orders.yml --path test-events/ocr-extract-local.json`

## Image Requirements
- **Format**: PNG, JPEG, or JPG
- **Size**: Maximum 5MB per image
- **Resolution**: Higher resolution = better OCR accuracy
- **Quality**: Clear, readable text and tables work best
