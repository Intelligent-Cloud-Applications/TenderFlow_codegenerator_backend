# Quick OCR Test Script for Windows
# Usage: .\test-ocr.ps1 [image-filename]
# Example: .\test-ocr.ps1 boq-specification.jpg

param(
    [string]$ImageFile = "boq-specification.jpg"
)

$imagePath = "test-documents/$ImageFile"

if (-not (Test-Path $imagePath)) {
    Write-Host "❌ Image not found: $imagePath" -ForegroundColor Red
    Write-Host "Available images in test-documents/:" -ForegroundColor Yellow
    Get-ChildItem test-documents\*.jpg, test-documents\*.png, test-documents\*.jpeg -ErrorAction SilentlyContinue | ForEach-Object {
        Write-Host "  - $($_.Name)" -ForegroundColor Cyan
    }
    exit 1
}

Write-Host "🖼️  Testing OCR extraction with: $imagePath" -ForegroundColor Cyan
Write-Host ""

$event = @{
    body = "{`"localFilePath`": `"$imagePath`"}"
} | ConvertTo-Json -Compress

$eventFile = "test-events/temp-event.json"
@{ body = $event } | ConvertTo-Json | Out-File $eventFile -Encoding UTF8

Write-Host "🚀 Invoking OCR function..." -ForegroundColor Yellow
Write-Host ""

npx serverless invoke local -f extractOCR --config serverless-work-orders.yml --path $eventFile

# Cleanup
Remove-Item $eventFile -ErrorAction SilentlyContinue
