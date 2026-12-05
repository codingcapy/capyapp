import {
  test,
  expect,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { users as usersTable } from "../schemas/users";
import { userChats as userChatsTable } from "../schemas/userchats";
import { messages as messagesTable } from "../schemas/messages";

const USER_A = { email: "test5@t.t", username: "test5", password: "tttttttt" };
const USER_B = { email: "test6@t.t", username: "test6", password: "tttttttt" };

const uniqueId = () => `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "LOGIN" }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

// The chat partner's username also shows up in the friend list / friend
// profile header, so this pins down the chat-list-item element specifically.
function chatListEntry(page: Page, username: string) {
  return page.locator('div[class="ml-2 py-2 truncate"]', { hasText: username });
}

// Rows are addressed by messageId, so the locator keeps pointing at the same
// message no matter how its content changes.
function messageRow(page: Page, messageId: number) {
  return page.locator(
    `[data-testid="message-row"][data-message-id="${messageId}"]`,
  );
}

// Both users log in, then both open their shared chat so each Messages view
// is mounted and listening for the "message" socket event.
async function openChatForBoth(browser: Browser) {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await login(pageA, USER_A.email, USER_A.password);
  await login(pageB, USER_B.email, USER_B.password);
  await chatListEntry(pageA, USER_B.username).click();
  await chatListEntry(pageB, USER_A.username).click();
  return { contextA, contextB, pageA, pageB };
}

// Sends through the UI. The id is pushed to `created` as soon as it's known
// so the test's finally block can always clean it up.
async function sendMessage(page: Page, content: string, created: number[]) {
  const input = page.locator('input[name="messagecontent"]');
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/v0/messages" &&
        res.request().method() === "POST",
    ),
    (async () => {
      await input.fill(content);
      await input.press("Enter");
    })(),
  ]);
  const { message } = await response.json();
  created.push(message.messageId as number);
  return {
    messageId: message.messageId as number,
    chatId: message.chatId as number,
  };
}

// Own messages open the editor from the right-click context menu
async function openEditor(page: Page, row: Locator) {
  await row.click({ button: "right" });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
}

async function getMessage(messageId: number) {
  const [row] = await db
    .select()
    .from(messagesTable)
    .where(eq(messagesTable.messageId, messageId));
  return row;
}

async function getUserId(email: string) {
  const [user] = await db
    .select({ userId: usersTable.userId })
    .from(usersTable)
    .where(eq(usersTable.email, email));
  if (!user) throw new Error(`Seed user ${email} not found`);
  return user.userId;
}

async function getLastReadMessageId(userId: string, chatId: number) {
  const [row] = await db
    .select({ lastReadMessageId: userChatsTable.lastReadMessageId })
    .from(userChatsTable)
    .where(
      and(eq(userChatsTable.userId, userId), eq(userChatsTable.chatId, chatId)),
    );
  return row?.lastReadMessageId ?? null;
}

test("editing a message updates it live for the other user without moving their read position", async ({
  browser,
}) => {
  const { contextA, contextB, pageA, pageB } = await openChatForBoth(browser);
  const created: number[] = [];
  const id = uniqueId();
  const originalContent = `e2e edit test original ${id}`;
  const editedContent = `e2e edit test edited ${id}`;
  const followUpContent = `e2e edit test follow-up ${id}`;

  try {
    // Two messages: the one we edit, then a newer one. test6's read position
    // should sit on the newer one, and editing the older one must not move it.
    const { messageId, chatId } = await sendMessage(
      pageA,
      originalContent,
      created,
    );
    const followUp = await sendMessage(pageA, followUpContent, created);

    const rowA = messageRow(pageA, messageId);
    const rowB = messageRow(pageB, messageId);
    await expect(rowA).toContainText(originalContent);
    await expect(rowB).toContainText(originalContent);
    await expect(messageRow(pageB, followUp.messageId)).toContainText(
      followUpContent,
    );
    await expect(rowA.getByTestId("message-edited")).toHaveCount(0);

    const userBId = await getUserId(USER_B.email);
    await expect
      .poll(() => getLastReadMessageId(userBId, chatId), { timeout: 10_000 })
      .toBe(followUp.messageId);

    // test5 edits the first message from the context menu
    await openEditor(pageA, rowA);
    const editInput = rowA.getByTestId("edit-message-input");
    await expect(editInput).toHaveValue(originalContent);
    await editInput.fill(editedContent);
    const [updateResponse] = await Promise.all([
      pageA.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/v0/messages/update" &&
          res.request().method() === "POST",
      ),
      editInput.press("Enter"),
    ]);
    expect(updateResponse.ok()).toBeTruthy();

    // test5's own view: new content, "(edited)" label, form closed
    await expect(rowA).toContainText(editedContent);
    await expect(rowA).not.toContainText(originalContent);
    await expect(rowA.getByTestId("message-edited")).toBeVisible();
    await expect(editInput).toHaveCount(0);

    // test6 sees the same without reloading, via the "message" socket event
    await expect(rowB).toContainText(editedContent, { timeout: 10_000 });
    await expect(rowB).not.toContainText(originalContent);
    await expect(rowB.getByTestId("message-edited")).toBeVisible();

    // The edit reached test6 as an update, not as a new message: their read
    // position must still be the newest message. A wrong mark-as-read would
    // fire in the same handler that rendered the edit, so a short settle
    // time is enough to catch it.
    await pageB.waitForTimeout(500);
    expect(await getLastReadMessageId(userBId, chatId)).toBe(
      followUp.messageId,
    );

    const row = await getMessage(messageId);
    expect(row?.content).toBe(editedContent);
    expect(row?.editedAt).not.toBeNull();
    expect(row?.status).not.toBe("deleted");
  } finally {
    if (created.length > 0) {
      await db
        .delete(messagesTable)
        .where(inArray(messagesTable.messageId, created));
    }
    await contextA.close();
    await contextB.close();
  }
});

test("cancelling, escaping, saving unchanged or blank content never edits the message", async ({
  browser,
}) => {
  const { contextA, contextB, pageA, pageB } = await openChatForBoth(browser);
  const created: number[] = [];
  const content = `e2e edit cancel test ${uniqueId()}`;

  try {
    const { messageId } = await sendMessage(pageA, content, created);
    const rowA = messageRow(pageA, messageId);
    const rowB = messageRow(pageB, messageId);
    await expect(rowA).toContainText(content);
    await expect(rowB).toContainText(content);

    const editInput = rowA.getByTestId("edit-message-input");

    // 1. The cancel button discards the draft and closes the form
    await openEditor(pageA, rowA);
    await editInput.fill("a draft that gets cancelled");
    await rowA.getByRole("button", { name: "cancel", exact: true }).click();
    await expect(editInput).toHaveCount(0);
    await expect(rowA).toContainText(content);

    // 2. Reopening starts from the real content, not the abandoned draft,
    //    and Escape closes the form
    await openEditor(pageA, rowA);
    await expect(editInput).toHaveValue(content);
    await pageA.keyboard.press("Escape");
    await expect(editInput).toHaveCount(0);

    // 3. Submitting unchanged content just closes the form
    await openEditor(pageA, rowA);
    await editInput.press("Enter");
    await expect(editInput).toHaveCount(0);

    // 4. Blank content is not submitted: the form stays open until closed
    await openEditor(pageA, rowA);
    await editInput.fill("   ");
    await editInput.press("Enter");
    await expect(editInput).toBeVisible();
    await pageA.keyboard.press("Escape");
    await expect(editInput).toHaveCount(0);

    // Nothing was persisted, and nobody sees the message as edited
    const row = await getMessage(messageId);
    expect(row?.content).toBe(content);
    expect(row?.editedAt).toBeNull();
    await expect(rowA.getByTestId("message-edited")).toHaveCount(0);
    await expect(rowB.getByTestId("message-edited")).toHaveCount(0);
    await expect(rowB).toContainText(content);
  } finally {
    if (created.length > 0) {
      await db
        .delete(messagesTable)
        .where(inArray(messagesTable.messageId, created));
    }
    await contextA.close();
    await contextB.close();
  }
});
