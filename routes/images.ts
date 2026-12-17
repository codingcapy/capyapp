import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import z from "zod";
import { db } from "../db";
import { messages as messagesTable } from "../schemas/messages";
import { images as imagesTable } from "../schemas/images";
import { mightFail } from "might-fail";
import { and, eq, getTableColumns, isNotNull, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createInsertSchema } from "drizzle-zod";
import { requireUser } from "./utils";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { assertChatMember, notBlockedFor } from "./access";

const s3Client = new S3Client({
  region: process.env.AWS_IMAGE_BUCKET_REGION!,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
});

const ALLOWED_FILE_TYPES = ["jpeg", "jpg", "png", "gif", "webp", "svg"];
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

// Signed URLs are valid for 12h and reused until <1h remains. Keeping the URL
// stable matters: the client refetches images on every incoming message, and a
// new URL each time would make the browser re-download every image.
const SIGNED_URL_TTL_SECONDS = 12 * 60 * 60;
const SIGNED_URL_REFRESH_MARGIN_MS = 60 * 60 * 1000;
const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

// Stored imageUrl is "<host>/<key>". The host no longer matters, so this
// works for old CloudFront-style rows and new S3-style rows alike.
function keyFromImageUrl(imageUrl: string) {
  const withoutProtocol = imageUrl.replace(/^https?:\/\//, "");
  return withoutProtocol.slice(withoutProtocol.indexOf("/") + 1);
}

async function signImageUrl(imageUrl: string) {
  const key = keyFromImageUrl(imageUrl);
  const cached = signedUrlCache.get(key);
  if (cached && cached.expiresAt - Date.now() > SIGNED_URL_REFRESH_MARGIN_MS) {
    return cached.url;
  }
  const url = await getSignedUrl(
    s3Client,
    new GetObjectCommand({
      Bucket: process.env.AWS_IMAGE_BUCKET_NAME!,
      Key: key,
    }),
    { expiresIn: SIGNED_URL_TTL_SECONDS },
  );
  signedUrlCache.set(key, {
    url,
    expiresAt: Date.now() + SIGNED_URL_TTL_SECONDS * 1000,
  });
  return url;
}

type UploadResponse =
  | {
      success: true;
      cloudFrontUrl: string;
    }
  | {
      success: false;
      error: string;
    };

const deleteImageSchema = z.object({
  imageId: z.number(),
});

export const imagesRouter = new Hono()
  .post(
    "/upload",
    zValidator(
      "form",
      z.object({
        userId: z.string(),
        chatId: z.string(),
        messageId: z.string(),
        file: z.instanceof(File),
      }),
    ),
    async (c) => {
      const decodedUser = requireUser(c);
      const { file, userId, chatId, messageId } = c.req.valid("form");
      if (decodedUser.id !== userId) {
        throw new HTTPException(403, { message: "Forbidden" });
      }
      if (
        !process.env.AWS_IMAGE_BUCKET_NAME ||
        !process.env.AWS_IMAGE_BUCKET_REGION ||
        !process.env.AWS_ACCESS_KEY ||
        !process.env.AWS_SECRET_ACCESS_KEY
      ) {
        return c.json<UploadResponse>(
          {
            success: false,
            error: "Image uploads are not configured on this server.",
          },
          503,
        );
      }
      try {
        const fileType = file.type;
        let extension: string;
        if (fileType === "image/svg+xml") {
          extension = "svg";
        } else {
          extension = fileType.split("/")[1];
        }
        if (!ALLOWED_FILE_TYPES.includes(extension)) {
          return c.json<UploadResponse>(
            {
              success: false,
              error: "Invalid file type",
            },
            400,
          );
        }
        // Validate file size
        if (file.size > MAX_FILE_SIZE) {
          return c.json<UploadResponse>(
            {
              success: false,
              error: "File too large",
            },
            400,
          );
        }
        // Use timestamp in the key itself for time-versioned images
        // Enables to avoid the cache (CloudFront) when image is updated
        const timestamp = Date.now();
        const env = process.env.NODE_ENV || "dev";
        // Sanitize the user-controlled filename: spaces, #, ? etc. break URLs,
        // and file.name already carries an extension we re-append below.
        const baseName =
          file.name
            .replace(/\.[^.]+$/, "")
            .replace(/[^a-zA-Z0-9_-]+/g, "_")
            .slice(0, 80) || "image";
        const key = `${env}/images/${baseName}-${timestamp}-${crypto.randomUUID().slice(0, 8)}.${extension}`;
        const arrayBuffer = await file.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        // Upload to S3
        const putObjectCommand = new PutObjectCommand({
          Bucket: process.env.AWS_IMAGE_BUCKET_NAME!,
          Key: key,
          Body: buffer,
          ContentType: fileType,
        });
        await s3Client.send(putObjectCommand);
        // "Generate" CloudFront URL
        const cloudFrontUrl = `${process.env.AWS_IMAGE_BUCKET_NAME}.s3.${process.env.AWS_IMAGE_BUCKET_REGION}.amazonaws.com/${key}`;
        // Update the shape with the CloudFront URL
        // messageId is only known once the message itself has been created
        // (e.g. attaching an image before sending) — Number("") coerces to 0,
        // which violates the FK to messages, so treat empty as unset.
        await db.insert(imagesTable).values({
          imageUrl: cloudFrontUrl,
          userId: userId,
          messageId: messageId ? Number(messageId) : null,
          chatId: Number(chatId),
        });
        return c.json<UploadResponse>({
          success: true,
          cloudFrontUrl,
        });
      } catch (error) {
        console.error("Error uploading file:", error);
        return c.json<UploadResponse>(
          {
            success: false,
            error: "Failed to upload file",
          },
          500,
        );
      }
    },
  )
  .get("/:chatId", async (c) => {
    const decodedUser = requireUser(c);
    const chatId = c.req.param("chatId");
    if (!chatId || Number.isNaN(Number(chatId))) {
      return c.json({ error: "chatId parameter is required." }, 400);
    }
    await assertChatMember(decodedUser.id, Number(chatId));
    // Images have no timestamp of their own, so they follow their message:
    // hidden if the message is hidden. Unposted drafts are only ever the
    // uploader's own.
    const { result: imagesQueryResult, error: imagesQueryError } =
      await mightFail(
        db
          .select(getTableColumns(imagesTable))
          .from(imagesTable)
          .leftJoin(
            messagesTable,
            eq(imagesTable.messageId, messagesTable.messageId),
          )
          .where(
            and(
              eq(imagesTable.chatId, Number(chatId)),
              notBlockedFor(
                decodedUser.id,
                imagesTable.userId,
                messagesTable.createdAt,
              ),
              or(
                isNotNull(imagesTable.messageId),
                eq(imagesTable.userId, decodedUser.id),
              ),
            ),
          ),
      );
    if (imagesQueryError) {
      throw new HTTPException(500, {
        message: "Error occurred when fetching images",
        cause: imagesQueryError,
      });
    }
    const signedImages = await Promise.all(
      imagesQueryResult.map(async (image) => ({
        ...image,
        imageUrl: await signImageUrl(image.imageUrl),
      })),
    );
    return c.json({ images: signedImages });
  })
  .post("/delete", zValidator("json", deleteImageSchema), async (c) => {
    const decodedUser = requireUser(c);
    const { imageId } = c.req.valid("json");
    const { error: imageDeleteError, result: imageDeleteResult } =
      await mightFail(
        db
          .delete(imagesTable)
          .where(
            and(
              eq(imagesTable.imageId, imageId),
              eq(imagesTable.userId, decodedUser.id),
            ),
          )
          .returning(),
      );
    if (imageDeleteError) {
      throw new HTTPException(500, {
        message: "Error while deleting image",
        cause: imageDeleteError,
      });
    }
    const deletedImage = imageDeleteResult[0];
    if (!deletedImage) {
      throw new HTTPException(404, { message: "Image not found" });
    }
    await deleteImageFromS3(deletedImage.imageUrl);
    return c.json({ newImage: deletedImage }, 200);
  })
  .post(
    "/update",
    zValidator(
      "json",
      z.object({ imageId: z.number(), messageId: z.number() }),
    ),
    async (c) => {
      const decodedUser = requireUser(c);
      const { imageId, messageId } = c.req.valid("json");
      const { error: imageUpdateError, result: imageUpdateResult } =
        await mightFail(
          db
            .update(imagesTable)
            .set({ messageId, posted: true })
            .where(
              and(
                eq(imagesTable.imageId, imageId),
                eq(imagesTable.userId, decodedUser.id),
              ),
            )
            .returning(),
        );
      if (imageUpdateError) {
        throw new HTTPException(500, {
          message: "Error while updating image",
          cause: imageUpdateError,
        });
      }
      if (!imageUpdateResult[0]) {
        throw new HTTPException(404, { message: "Image not found" });
      }
      return c.json({ newImage: imageUpdateResult[0] }, 200);
    },
  );

export async function deleteImageFromS3(imageUrl: string) {
  if (!imageUrl) return;
  const key = keyFromImageUrl(imageUrl);
  signedUrlCache.delete(key);
  const deleteCommand = new DeleteObjectsCommand({
    Bucket: process.env.AWS_IMAGE_BUCKET_NAME!,
    Delete: {
      Objects: [{ Key: key }],
    },
  });
  try {
    await s3Client.send(deleteCommand);
    console.log(`Deleted image from S3: ${key}`);
  } catch (err) {
    console.error("Failed to delete image from S3", err);
  }
}
