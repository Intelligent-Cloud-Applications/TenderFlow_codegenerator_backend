# TenderFlow Deployment Script for PowerShell
# Usage: .\deploy.ps1 [module] [stage]
# Examples:
#   .\deploy.ps1 all dev        # Deploy all modules to dev
#   .\deploy.ps1 work-orders prod   # Deploy work-orders module to prod
#   .\deploy.ps1 all prod       # Deploy all modules to prod

param(
    [string]$Module = "all",
    [string]$Stage = "dev"
)

Write-Host "🚀 Starting deployment..." -ForegroundColor Cyan
Write-Host "Module: $Module"
Write-Host "Stage: $Stage"
Write-Host ""

function Deploy-Module {
    param(
        [string]$ModuleName,
        [string]$StageName
    )
    
    $ConfigFile = "serverless-$ModuleName.yml"
    
    if (-not (Test-Path $ConfigFile)) {
        Write-Host "❌ Error: $ConfigFile not found!" -ForegroundColor Red
        return $false
    }
    
    Write-Host "📦 Deploying $ModuleName module to $StageName..." -ForegroundColor Yellow
    npx serverless deploy --config $ConfigFile --stage $StageName
    
    if ($LASTEXITCODE -eq 0) {
        Write-Host "✅ Successfully deployed $ModuleName module" -ForegroundColor Green
        return $true
    } else {
        Write-Host "❌ Failed to deploy $ModuleName module" -ForegroundColor Red
        return $false
    }
    Write-Host ""
}

switch ($Module) {
    "all" {
        Write-Host "Deploying all modules..." -ForegroundColor Cyan
        $success = $true
        $success = (Deploy-Module "work-orders" $Stage) -and $success
        $success = (Deploy-Module "procurement" $Stage) -and $success
        $success = (Deploy-Module "inventory" $Stage) -and $success
        
        if ($success) {
            Write-Host "🎉 All modules deployed successfully!" -ForegroundColor Green
        } else {
            Write-Host "⚠️ Some modules failed to deploy" -ForegroundColor Yellow
            exit 1
        }
    }
    { $_ -in @("work-orders", "procurement", "inventory") } {
        $success = Deploy-Module $Module $Stage
        if (-not $success) {
            exit 1
        }
    }
    default {
        Write-Host "❌ Invalid module: $Module" -ForegroundColor Red
        Write-Host "Valid modules: all, work-orders, procurement, inventory"
        exit 1
    }
}
