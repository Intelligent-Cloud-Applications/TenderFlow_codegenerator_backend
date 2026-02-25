/**
 * Script to configure S3 bucket CORS for document uploads
 * 
 * Usage:
 *   node scripts/configure-s3-cors.js <bucket-name> <region>
 * 
 * Example:
 *   node scripts/configure-s3-cors.js tenderflow-documents-dev us-east-2
 */

const { S3Client, PutBucketCorsCommand } = require('@aws-sdk/client-s3');

const bucketName = process.argv[2];
const region = process.argv[3] || 'us-east-2';

if (!bucketName) {
  console.error('Error: Bucket name is required');
  console.log('Usage: node scripts/configure-s3-cors.js <bucket-name> [region]');
  process.exit(1);
}

const s3Client = new S3Client({ region });

const corsConfiguration = {
  CORSRules: [
    {
      AllowedHeaders: [
        '*', // Allow all headers
      ],
      AllowedMethods: [
        'PUT',
        'POST',
        'GET',
        'HEAD',
      ],
      AllowedOrigins: [
        '*', // In production, replace with your frontend domain(s)
        // Example: 'https://yourdomain.com', 'https://www.yourdomain.com'
      ],
      ExposeHeaders: [
        'ETag',
        'x-amz-server-side-encryption',
        'x-amz-request-id',
        'x-amz-id-2',
      ],
      MaxAgeSeconds: 3000,
    },
  ],
};

async function configureCORS() {
  try {
    console.log(`Configuring CORS for bucket: ${bucketName} in region: ${region}`);
    
    await s3Client.send(
      new PutBucketCorsCommand({
        Bucket: bucketName,
        CORSConfiguration: corsConfiguration,
      })
    );

    console.log('✅ CORS configuration applied successfully!');
    console.log('\n⚠️  Note: For production, update AllowedOrigins to your specific domain(s)');
  } catch (error) {
    console.error('❌ Error configuring CORS:', error.message);
    if (error.name === 'NoSuchBucket') {
      console.error(`   Bucket "${bucketName}" does not exist in region "${region}"`);
    } else if (error.name === 'AccessDenied') {
      console.error('   Access denied. Ensure you have s3:PutBucketCors permission.');
    }
    process.exit(1);
  }
}

configureCORS();
