# Serverless Deploy Troubleshooting

## Error: "EBUSY: resource busy or locked, rmdir '.esbuild\.build'"

The serverless-esbuild plugin uses `.esbuild-build` as the work folder (avoids conflicts with default `.esbuild`).

If you still see this error:

1. **Close all terminals** that ran `serverless invoke local` or `serverless offline`
2. **Close Cursor/VS Code** or any editor with files from `.esbuild` open
3. **Manually delete** the `.esbuild` folder, then retry:
   ```powershell
   Remove-Item -Recurse -Force .esbuild -ErrorAction SilentlyContinue
   serverless deploy -f extractOCR --config serverless-work-orders.yml --stage dev
   ```

---

## Error: "getaddrinfo ENOTFOUND textract.us-east-1.amazonaws.com"

**Cause:** DNS cannot resolve the AWS Textract endpoint. Usually due to network/proxy/firewall.

**Fixes:**
1. **Check internet** – Ensure you have internet access.
2. **Corporate proxy** – If behind a proxy, set `NO_PROXY` to bypass AWS:
   ```powershell
   $env:NO_PROXY = "*.amazonaws.com,*.aws.amazon.com"
   serverless invoke local -f extractOCR --config serverless-work-orders.yml --path test-events/ocr-extract-numbered.json
   ```
3. **Region** – The code now uses `AWS_REGION` (us-east-2 for dev). If your AWS config uses a different region, ensure it matches.
4. **Test AWS connectivity:**
   ```powershell
   aws textract detect-document-text --document Bytes=test-documents/1.jpeg --region us-east-2
   ```
   If this fails, the issue is with AWS/network, not the OCR code.

---

## Error: "Inaccessible host: lambda.us-east-2.amazonaws.com at port undefined"

This error typically occurs when **proxy environment variables** are set with malformed values, causing the AWS SDK to use `port: undefined` when connecting.

### Fix 1: Temporarily disable proxy for deploy (PowerShell)

```powershell
# Unset proxy vars, then deploy
$env:HTTP_PROXY = $null
$env:HTTPS_PROXY = $null
$env:NO_PROXY = $null
serverless deploy -f extractOCR --config serverless-work-orders.yml --stage dev
```

### Fix 2: Bypass proxy for AWS (if you need proxy for other tools)

```powershell
# Add AWS endpoints to NO_PROXY so they bypass the proxy
$env:NO_PROXY = "*.amazonaws.com,*.aws.amazon.com,localhost,127.0.0.1"
serverless deploy -f extractOCR --config serverless-work-orders.yml --stage dev
```

### Fix 3: Fix proxy URL (if proxy lacks port)

If your `HTTP_PROXY` or `HTTPS_PROXY` is something like `http://proxy.company.com` (no port), add the port:

```powershell
# Example: use port 8080 for proxy
$env:HTTPS_PROXY = "http://proxy.company.com:8080"
$env:HTTP_PROXY = "http://proxy.company.com:8080"
```

### Fix 4: Check current proxy settings

```powershell
echo $env:HTTP_PROXY
echo $env:HTTPS_PROXY
echo $env:NO_PROXY
```

If any are set and pointing to a proxy without a port, that can cause this error.

### Fix 5: Try a different region

If `us-east-2` is blocked by your network, try `us-east-1`:

```powershell
serverless deploy -f extractOCR --config serverless-work-orders.yml --stage prod
```

(Your config uses `dev` → `us-east-2`, `prod` → `us-east-1`.)

### Fix 6: Verify AWS credentials and connectivity

```powershell
aws sts get-caller-identity
aws lambda list-functions --region us-east-2
```

If these fail with similar errors, the issue is with AWS/network config, not Serverless.
