import { test, expect, type Locator, type Page } from "@playwright/test";
import { eq } from "drizzle-orm";
import { deflateSync } from "node:zlib";
import { db } from "../db";
import { messages as messagesTable } from "../schemas/messages";
import { images as imagesTable } from "../schemas/images";
import { deleteImageFromS3 } from "../routes/images";

const USER_A = { email: "test5@t.t", username: "test5", password: "tttttttt" };
const USER_B = { email: "test6@t.t", username: "test6", password: "tttttttt" };

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "LOGIN" }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

function chatListEntry(page: Page, username: string) {
  return page.locator('div[class="ml-2 py-2 truncate"]', { hasText: username });
}

// --- Minimal valid PNG generator (no fixture file needed) ---
function crc32(buf: Buffer) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function makePng(size = 8) {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0xcc)]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// "<host>/<key>" -> "<key>"
function keyFromStoredUrl(imageUrl: string) {
  return imageUrl.slice(imageUrl.indexOf("/") + 1);
}

// A broken image still renders an <img>, so visibility alone proves nothing.
// naturalWidth > 0 only when the browser actually decoded the bytes.
async function expectImageLoaded(img: Locator) {
  await expect(img).toBeVisible();
  await expect
    .poll(() =>
      img.evaluate((el) => {
        const image = el as HTMLImageElement;
        return image.complete && image.naturalWidth > 0;
      }),
    )
    .toBe(true);
  // Private bucket: the URL must be a presigned S3 URL, not a bare/CloudFront one
  await expect(img).toHaveAttribute(
    "src",
    /^https:\/\/[^/]+\.s3\.[^/]+\.amazonaws\.com\/.+X-Amz-Signature=/,
  );
}

test("an uploaded image loads for the sender, posts with a message, and loads live for the other user", async ({
  browser,
}) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  let messageId: number | undefined;
  let uploadedImageUrl: string | undefined;
  const messageContent = `e2e image message ${Date.now()}-${Math.floor(Math.random() * 10_000)}`;

  try {
    await login(pageA, USER_A.email, USER_A.password);
    await login(pageB, USER_B.email, USER_B.password);

    await chatListEntry(pageA, USER_B.username).click();
    await chatListEntry(pageB, USER_A.username).click();

    // --- Upload (sender) ---
    await pageA.getByTestId("attach-image-button").click();
    const [uploadResponse] = await Promise.all([
      pageA.waitForResponse(
        (res) =>
          res.url().includes("/api/v0/images/upload") &&
          res.request().method() === "POST",
      ),
      pageA.locator("#imageUpload").setInputFiles({
        name: "e2e test image.png", // spaces on purpose: key must be sanitized
        mimeType: "image/png",
        buffer: makePng(),
      }),
    ]);
    expect(uploadResponse.ok()).toBe(true);
    const uploadBody = await uploadResponse.json();
    expect(uploadBody.success).toBe(true);
    uploadedImageUrl = uploadBody.cloudFrontUrl as string;
    const key = keyFromStoredUrl(uploadedImageUrl);
    expect(key).toMatch(/^[^\s#?]+\.png$/);

    // The pending preview (before sending) must actually load
    const pendingImage = pageA.locator(
      `[data-testid="pending-image"][src*="${key}"]`,
    );
    await expectImageLoaded(pendingImage);

    // --- Send a message with the image attached ---
    const messageInputA = pageA.locator('input[name="messagecontent"]');
    const [createMessageResponse, updateImageResponse] = await Promise.all([
      pageA.waitForResponse(
        (res) =>
          res.url().includes("/api/v0/messages") &&
          res.request().method() === "POST",
      ),
      pageA.waitForResponse(
        (res) =>
          res.url().includes("/api/v0/images/update") &&
          res.request().method() === "POST",
      ),
      (async () => {
        await messageInputA.fill(messageContent);
        await messageInputA.press("Enter");
      })(),
    ]);
    const { message: createdMessage } = await createMessageResponse.json();
    messageId = createdMessage.messageId as number;
    expect(updateImageResponse.ok()).toBe(true);

    // The image is now attached to the message and no longer pending
    const rowSelector = `[data-testid="message-row"][data-message-id="${messageId}"]`;
    await expect(
      pageA.getByText(messageContent, { exact: true }),
    ).toBeVisible();
    await expectImageLoaded(
      pageA.locator(
        `${rowSelector} [data-testid="message-image"][src*="${key}"]`,
      ),
    );
    await expect(pendingImage).toHaveCount(0);

    // --- Receiver sees message + image live, without reloading ---
    await expect(
      pageB.getByText(messageContent, { exact: true }),
    ).toBeVisible();
    await expectImageLoaded(
      pageB.locator(
        `${rowSelector} [data-testid="message-image"][src*="${key}"]`,
      ),
    );

    // The DB row reflects the attachment
    const [row] = await db
      .select()
      .from(imagesTable)
      .where(eq(imagesTable.imageUrl, uploadedImageUrl));
    expect(row.messageId).toBe(messageId);
    expect(row.posted).toBe(true);
  } finally {
    // images first: they have an FK to messages
    if (uploadedImageUrl) {
      await db
        .delete(imagesTable)
        .where(eq(imagesTable.imageUrl, uploadedImageUrl));
      await deleteImageFromS3(uploadedImageUrl);
    }
    if (messageId !== undefined) {
      await db
        .delete(messagesTable)
        .where(eq(messagesTable.messageId, messageId));
    }
    await contextA.close();
    await contextB.close();
  }
});
