import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

// R2 configuration (lazy-initialized so lightweight queries like getR2PublicUrl avoid instantiating S3Client)
let cachedS3Client: S3Client | null = null;

function getR2BucketName(): string {
  const bucket = process.env.R2_BUCKET_NAME;
  if (!bucket) {
    throw new Error("Missing R2_BUCKET_NAME environment variable");
  }
  return bucket;
}

function getS3Client(): S3Client {
  if (cachedS3Client) return cachedS3Client;
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!accountId || !accessKeyId || !secretAccessKey || !process.env.R2_BUCKET_NAME) {
    throw new Error("Missing R2 environment variables");
  }

  cachedS3Client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });
  return cachedS3Client;
}

// Generate a presigned URL for uploading to R2
export const generateR2UploadUrl = mutation({
  args: {
    fileName: v.string(),
    contentType: v.string(),
  },
  handler: async (ctx, args) => {
    const key = `evidence/${Date.now()}-${args.fileName}`;
    
    const command = new PutObjectCommand({
      Bucket: getR2BucketName(),
      Key: key,
      ContentType: args.contentType,
    });

    try {
      const uploadUrl = await getSignedUrl(getS3Client(), command, { expiresIn: 3600 });
      return { uploadUrl, key };
    } catch (error) {
      console.error("Error generating R2 upload URL:", error);
      throw new Error("Failed to generate upload URL");
    }
  },
});

// Get a presigned URL for viewing/downloading from R2
export const getR2ViewUrl = query({
  args: {
    key: v.string(),
  },
  handler: async (ctx, args) => {
    const command = new GetObjectCommand({
      Bucket: getR2BucketName(),
      Key: args.key,
    });

    try {
      const viewUrl = await getSignedUrl(getS3Client(), command, { expiresIn: 3600 });
      return viewUrl;
    } catch (error) {
      console.error("Error generating R2 view URL:", error);
      return null;
    }
  },
});

// Get public URL for R2 object (if you have public access configured)
export const getR2PublicUrl = query({
  args: {
    key: v.string(),
  },
  handler: async (ctx, args) => {
    const r2PublicUrl = process.env.R2_PUBLIC_URL;
    if (!r2PublicUrl) {
      throw new Error("Missing R2_PUBLIC_URL environment variable");
    }
    return `${r2PublicUrl}/${args.key}`;
  },
});
