# Creates TenderFlow DynamoDB tables in us-east-1 (prod names from .env) if they do not exist.
# Requires: AWS CLI v2, credentials with dynamodb:CreateTable, and same account/region as prod.
# Run: pwsh -File scripts/create-prod-dynamodb-tables-us-east-1.ps1

$ErrorActionPreference = 'Stop'
$Region = 'us-east-1'

function Ensure-Table {
    param(
        [Parameter(Mandatory = $true)][string]$TableName,
        [Parameter(Mandatory = $true)][string]$CliInputJson
    )
    $exists = $false
    try {
        aws dynamodb describe-table --region $Region --table-name $TableName 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { $exists = $true }
    } catch { $exists = $false }

    if ($exists) {
        Write-Host "[skip] $TableName already exists"
        return
    }

    Write-Host "[create] $TableName"
    $tmp = [System.IO.Path]::GetTempFileName() + '.json'
    try {
        # UTF-8 without BOM — BOM breaks `aws dynamodb create-table --cli-input-json file://...`
        $utf8NoBom = New-Object System.Text.UTF8Encoding $false
        [System.IO.File]::WriteAllText($tmp, $CliInputJson, $utf8NoBom)
        # Windows AWS CLI: use file://C:/... (two slashes). file:///C:/... becomes /C:/... and fails.
        $fileUri = 'file://' + ($tmp -replace '\\', '/')
        aws dynamodb create-table --region $Region --cli-input-json $fileUri
        if ($LASTEXITCODE -ne 0) { throw "create-table failed for $TableName" }
    }
    finally {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
    }
}

# --- Core (work-orders) ---
Ensure-Table 'tenderflow_work_orders' @'
{
  "TableName": "tenderflow_work_orders",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "work_order_number", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "work_order_number", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_boq_items' @'
{
  "TableName": "tenderflow_boq_items",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "boq_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "boq_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_purchase_orders' @'
{
  "TableName": "tenderflow_purchase_orders",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "po_number", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "po_number", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_vendors' @'
{
  "TableName": "tenderflow_vendors",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "vendor_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "vendor_id", "KeyType": "RANGE" }
  ]
}
'@

# Vendors management: env exists in serverless but no TS usage found — PK/SK guess; adjust if your data differs.
Ensure-Table 'vendors_management' @'
{
  "TableName": "vendors_management",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "record_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "record_id", "KeyType": "RANGE" }
  ]
}
'@

# --- Inventory ---
Ensure-Table 'tenderflow_items' @'
{
  "TableName": "tenderflow_items",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "item_id", "AttributeType": "S" },
    { "AttributeName": "item_name", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "item_id", "KeyType": "RANGE" }
  ],
  "GlobalSecondaryIndexes": [
    {
      "IndexName": "item_name",
      "KeySchema": [ { "AttributeName": "item_name", "KeyType": "HASH" } ],
      "Projection": { "ProjectionType": "ALL" }
    },
    {
      "IndexName": "institutionId-item_name",
      "KeySchema": [
        { "AttributeName": "institutionId", "KeyType": "HASH" },
        { "AttributeName": "item_name", "KeyType": "RANGE" }
      ],
      "Projection": { "ProjectionType": "ALL" }
    }
  ]
}
'@

Ensure-Table 'tenderflow_items_group' @'
{
  "TableName": "tenderflow_items_group",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "group_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "group_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_stocks' @'
{
  "TableName": "tenderflow_stocks",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "stock_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "stock_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_actions' @'
{
  "TableName": "tenderflow_actions",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "action_id", "AttributeType": "S" },
    { "AttributeName": "action_type", "AttributeType": "S" },
    { "AttributeName": "work_order_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "action_id", "KeyType": "RANGE" }
  ],
  "GlobalSecondaryIndexes": [
    {
      "IndexName": "actiontype",
      "KeySchema": [ { "AttributeName": "action_type", "KeyType": "HASH" } ],
      "Projection": { "ProjectionType": "ALL" }
    },
    {
      "IndexName": "work_order_id",
      "KeySchema": [ { "AttributeName": "work_order_id", "KeyType": "HASH" } ],
      "Projection": { "ProjectionType": "ALL" }
    }
  ]
}
'@

Ensure-Table 'tenderflow_store_management' @'
{
  "TableName": "tenderflow_store_management",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "store_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "store_id", "KeyType": "RANGE" }
  ]
}
'@

# --- Stock ops ---
Ensure-Table 'tenderflow_stock_requisition' @'
{
  "TableName": "tenderflow_stock_requisition",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "requisition_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "requisition_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_reconciliation' @'
{
  "TableName": "tenderflow_reconciliation",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "reconciliation_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "reconciliation_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_stock_issue' @'
{
  "TableName": "tenderflow_stock_issue",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "issue_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "issue_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_stock_return' @'
{
  "TableName": "tenderflow_stock_return",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "return_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "return_id", "KeyType": "RANGE" }
  ]
}
'@

Ensure-Table 'tenderflow_stock_adjustment' @'
{
  "TableName": "tenderflow_stock_adjustment",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institutionId", "AttributeType": "S" },
    { "AttributeName": "adjustment_id", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institutionId", "KeyType": "HASH" },
    { "AttributeName": "adjustment_id", "KeyType": "RANGE" }
  ]
}
'@

# --- Profile (work-orders stack; keys from functions/profile/get.ts) ---
Ensure-Table 'user_profile' @'
{
  "TableName": "user_profile",
  "BillingMode": "PAY_PER_REQUEST",
  "AttributeDefinitions": [
    { "AttributeName": "institution", "AttributeType": "S" },
    { "AttributeName": "cognitoId", "AttributeType": "S" }
  ],
  "KeySchema": [
    { "AttributeName": "institution", "KeyType": "HASH" },
    { "AttributeName": "cognitoId", "KeyType": "RANGE" }
  ]
}
'@

Write-Host "Done. Wait for tables to become ACTIVE (AWS console or: aws dynamodb wait table-exists --region $Region --table-name <name>)."
