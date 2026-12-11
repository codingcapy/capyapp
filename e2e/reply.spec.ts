import { test, expect, type Page } from "@playwright/test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { users as usersTable } from "../schemas/users";
import { userChats as userChatsTable } from "../schemas/userchats";
import { messages as messagesTable } from "../schemas/messages";

const USER_A = { email: "test8@t.t", username: "test8", password: "tttttttt" };
const USER_B = { email: "test9@t.t", username: "test9", password: "tttttttt" };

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

// Both MessageComponent (own messages) and MessageFriend (others' messages)
// wrap a message in a single `group` div, so the same locator works for
// whichever side is viewing it. Note that a reply row also contains the text
// of the message it quotes, so only use this with the original message's
// content before the reply exists.
function messageRow(page: Page, content: string) {
  return page.locator("div.group").filter({ hasText: content });
}

// The quoted-message preview rendered above a reply's own content.
function replyQuote(row: ReturnType<typeof messageRow>) {
  return row.locator("div.text-gray-400.pt-2.pl-10");
}

test("replying to a message sends it with the quoted message and shows it live for the other user over the websocket", async ({
  browser,
}) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  // Neither string contains the other, so a row can be found by one without
  // also matching on the other.
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
  const originalContent = `e2e reply target ${stamp}`;
  const replyContent = `e2e reply text ${stamp}`;
  const createdMessageIds: number[] = [];

  const [userA] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.email, USER_A.email));
  const [userB] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.email, USER_B.email));

  // Resolve the shared chat's id directly from the DB.
  const chatIdsA = (
    await db
      .select({ chatId: userChatsTable.chatId })
      .from(userChatsTable)
      .where(eq(userChatsTable.userId, userA.userId))
  ).map((row) => row.chatId);
  const chatIdsB = new Set(
    (
      await db
        .select({ chatId: userChatsTable.chatId })
        .from(userChatsTable)
        .where(eq(userChatsTable.userId, userB.userId))
    ).map((row) => row.chatId),
  );
  const chatId = chatIdsA.find((id) => chatIdsB.has(id));
  if (chatId === undefined) {
    throw new Error(
      `No shared chat found between ${USER_A.email} and ${USER_B.email}`,
    );
  }

  // Seed the message that will be replied to, written by test9 so that test8
  // replies to someone else's message.
  const [originalMessage] = await db
    .insert(messagesTable)
    .values({ chatId, userId: userB.userId, content: originalContent })
    .returning();
  createdMessageIds.push(originalMessage.messageId);

  try {
    await login(pageA, USER_A.email, USER_A.password);
    await login(pageB, USER_B.email, USER_B.password);

    // Both sides open their existing chat with one another so each one's
    // Messages view is mounted and listening for the "message" socket event
    await chatListEntry(pageA, USER_B.username).click();
    await chatListEntry(pageB, USER_A.username).click();

    // The reply icon is hidden until the row is hovered (`group-hover:flex`).
    // In a friend's message the action bar holds the emoji picker icon first
    // and the reply icon second. The original is the only row containing its
    // text at this point, since the reply doesn't exist yet.
    const originalRowA = messageRow(pageA, originalContent);
    await originalRowA.hover();
    await originalRowA.locator("svg").nth(1).click();

    // The "Replying to <username>" banner appears above the input
    const replyBanner = pageA.getByText("Replying to");
    await expect(replyBanner).toBeVisible();
    await expect(replyBanner).toContainText(USER_B.username);

    const messageInputA = pageA.locator('input[name="messagecontent"]');
    const [createMessageResponse] = await Promise.all([
      pageA.waitForResponse(
        (res) =>
          res.url().includes("/api/v0/messages") &&
          res.request().method() === "POST",
      ),
      (async () => {
        await messageInputA.fill(replyContent);
        await messageInputA.press("Enter");
      })(),
    ]);
    expect(createMessageResponse.ok()).toBeTruthy();
    const { message: createdMessage } = await createMessageResponse.json();
    createdMessageIds.push(createdMessage.messageId as number);

    // The persisted row carries the reply metadata
    expect(createdMessage.userId).toBe(userA.userId);
    expect(createdMessage.replyUserId).toBe(userB.userId);
    expect(createdMessage.replyContent).toBe(originalContent);

    // Sending leaves reply mode
    await expect(pageA.getByText("Replying to")).toHaveCount(0);

    // test8's own view shows the reply with the quoted message and its author
    const replyRowA = messageRow(pageA, replyContent);
    await expect(
      replyRowA.getByText(replyContent, { exact: true }),
    ).toBeVisible();
    await expect(replyQuote(replyRowA)).toContainText(`@${USER_B.username}`);
    await expect(replyQuote(replyRowA)).toContainText(originalContent);

    // test9 (page B) sees the reply appear without reloading, via the
    // "message" websocket event, quoting their own original message
    const replyRowB = messageRow(pageB, replyContent);
    await expect(
      replyRowB.getByText(replyContent, { exact: true }),
    ).toBeVisible({ timeout: 10_000 });
    await expect(replyQuote(replyRowB)).toContainText(`@${USER_B.username}`);
    await expect(replyQuote(replyRowB)).toContainText(originalContent);
  } finally {
    await db
      .delete(messagesTable)
      .where(inArray(messagesTable.messageId, createdMessageIds));
    await contextA.close();
    await contextB.close();
  }
});
