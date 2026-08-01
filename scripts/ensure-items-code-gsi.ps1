# Adds GSI institutionId-item_code (HASH institutionId, RANGE item_code) for code-order item paging.
# Safe to re-run: skips tables where the index already exists.
# Requires: AWS CLI v2 + credentials. Rows must have string attribute item_code.
#
# Dev (beta, us-east-2):
#   powershell -File scripts/ensure-items-code-gsi.ps1
# Prod (us-east-1) — only after approval:
#   powershell -File scripts/ensure-items-code-gsi.ps1 -Region us-east-1 -Tables tenderflow_items

param(
    [string]$Region = 'us-east-2',
    [string[]]$Tables = @('beta_tenderflow_items')
)

$ErrorActionPreference = 'Stop'
$IndexName = 'institutionId-item_code'

$GsiUpdateJson = @"
[
  {
    "Create": {
      "IndexName": "$IndexName",
      "KeySchema": [
        { "AttributeName": "institutionId", "KeyType": "HASH" },
        { "AttributeName": "item_code", "KeyType": "RANGE" }
      ],
      "Projection": { "ProjectionType": "ALL" }
    }
  }
]
"@

function Ensure-CodeGsi {
    param([Parameter(Mandatory = $true)][string]$TableName)

    Write-Host "--- $TableName ($Region) ---"
    $descJson = aws dynamodb describe-table --region $Region --table-name $TableName --output json
    if ($LASTEXITCODE -ne 0) { throw "describe-table failed for $TableName" }
    $desc = $descJson | ConvertFrom-Json
    $existing = @($desc.Table.GlobalSecondaryIndexes | ForEach-Object { $_.IndexName })
    if ($existing -contains $IndexName) {
        $status = ($desc.Table.GlobalSecondaryIndexes | Where-Object { $_.IndexName -eq $IndexName }).IndexStatus
        Write-Host "[skip] $IndexName already present (status=$status)"
        return
    }

    Write-Host "[create] $IndexName on $TableName"
    $tmp = [System.IO.Path]::GetTempFileName() + '.json'
    try {
        $utf8NoBom = New-Object System.Text.UTF8Encoding $false
        [System.IO.File]::WriteAllText($tmp, $GsiUpdateJson.Trim(), $utf8NoBom)
        $fileUri = 'file://' + ($tmp -replace '\\', '/')
        aws dynamodb update-table --region $Region --table-name $TableName --attribute-definitions AttributeName=institutionId,AttributeType=S AttributeName=item_code,AttributeType=S --global-secondary-index-updates $fileUri
        if ($LASTEXITCODE -ne 0) { throw "update-table failed for $TableName" }
        Write-Host "[ok] Index create started. Wait until IndexStatus=ACTIVE (often a few minutes)."
    }
    finally {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
    }
}

foreach ($t in $Tables) {
    Ensure-CodeGsi -TableName $t
}

Write-Host ''
Write-Host 'Poll with:'
Write-Host ("  aws dynamodb describe-table --region {0} --table-name {1} --query ""Table.GlobalSecondaryIndexes[?IndexName=='{2}'].IndexStatus""" -f $Region, $Tables[0], $IndexName)
