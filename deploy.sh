#!/bin/bash

# TenderFlow Deployment Script
# Usage: ./deploy.sh [module] [stage]
# Examples:
#   ./deploy.sh all dev        # Deploy all modules to dev
#   ./deploy.sh work-orders prod   # Deploy work-orders module to prod
#   ./deploy.sh all prod       # Deploy all modules to prod

MODULE=${1:-all}
STAGE=${2:-dev}

echo "🚀 Starting deployment..."
echo "Module: $MODULE"
echo "Stage: $STAGE"
echo ""

deploy_module() {
    local module=$1
    local stage=$2
    local config_file="serverless-${module}.yml"
    
    if [ ! -f "$config_file" ]; then
        echo "❌ Error: $config_file not found!"
        return 1
    fi
    
    echo "📦 Deploying $module module to $stage..."
    npx serverless deploy --config "$config_file" --stage "$stage"
    
    if [ $? -eq 0 ]; then
        echo "✅ Successfully deployed $module module"
    else
        echo "❌ Failed to deploy $module module"
        return 1
    fi
    echo ""
}

case $MODULE in
    all)
        echo "Deploying all modules..."
        deploy_module "work-orders" "$STAGE"
        deploy_module "procurement" "$STAGE"
        deploy_module "inventory" "$STAGE"
        echo "🎉 All modules deployed successfully!"
        ;;
    work-orders|procurement|inventory)
        deploy_module "$MODULE" "$STAGE"
        ;;
    *)
        echo "❌ Invalid module: $MODULE"
        echo "Valid modules: all, work-orders, procurement, inventory"
        exit 1
        ;;
esac
