import { test, expect, type Page } from "@playwright/test";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../db";
import { users as usersTable } from "../schemas/users";
import { userChats as userChatsTable } from "../schemas/userchats";
import { messages as messagesTable } from "../schemas/messages";
import { reactions as reactionsTable } from "../schemas/reactions";

const USER_A = { email: "test8@t.t", username: "test8", password: "tttttttt" };
const USER_B = { email: "test9@t.t", username: "test9", password: "tttttttt" };
// Seeded straight into the DB, so it doesn't have to be in emojis.ts. It just
// needs to be unlikely to collide with a reaction left behind by another spec.
const REACTION_EMOJI = "🧪";

// Reaction badges render a title that depends on who is looking: the reaction's
// owner sees the "remove" title, everyone else sees the "react" title.
const OWN_REACTION_TITLE = "Click to remove your reaction";
const OTHER_REACTION_TITLE = "React to this message";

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
// whichever side is viewing it.
function messageRow(page: Page, content: string) {
  return page.locator("div.group").filter({ hasText: content });
}

test("removing a reaction deletes it and disappears live for the other user over the websocket", async ({
  browser,
}) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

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

  // Use the oldest message in the chat (the one global-setup seeds), so the
  // pick is deterministic.
  const [existingMessage] = await db
    .select()
    .from(messagesTable)
    .where(eq(messagesTable.chatId, chatId))
    .orderBy(asc(messagesTable.messageId))
    .limit(1);
  if (!existingMessage) {
    throw new Error(`No existing message found in chat ${chatId}`);
  }

  const reactionFilter = and(
    eq(reactionsTable.messageId, existingMessage.messageId),
    eq(reactionsTable.userId, userA.userId),
    eq(reactionsTable.content, REACTION_EMOJI),
  );

  // Clear out anything left behind by a previous failed run, then seed the
  // reaction directly so this spec only exercises removal.
  await db.delete(reactionsTable).where(reactionFilter);
  const [seededReaction] = await db
    .insert(reactionsTable)
    .values({
      messageId: existingMessage.messageId,
      chatId,
      userId: userA.userId,
      content: REACTION_EMOJI,
    })
    .returning();

  try {
    await login(pageA, USER_A.email, USER_A.password);
    await login(pageB, USER_B.email, USER_B.password);

    // Both sides open their existing chat with one another so each one's
    // Messages view is mounted and listening for the "reaction" socket event
    await chatListEntry(pageA, USER_B.username).click();
    await chatListEntry(pageB, USER_A.username).click();

    const rowA = messageRow(pageA, existingMessage.content);
    const rowB = messageRow(pageB, existingMessage.content);

    // The seeded reaction is visible to both users before anything happens
    const badgeA = rowA
      .locator(`[title="${OWN_REACTION_TITLE}"]`)
      .filter({ hasText: REACTION_EMOJI });
    const badgeB = rowB
      .locator(`[title="${OTHER_REACTION_TITLE}"]`)
      .filter({ hasText: REACTION_EMOJI });
    await expect(badgeA).toBeVisible();
    await expect(badgeA.getByText("1", { exact: true })).toBeVisible();
    await expect(badgeB).toBeVisible();

    // test8 clicks their own reaction badge to remove it
    const [deleteReactionResponse] = await Promise.all([
      pageA.waitForResponse(
        (res) =>
          res.url().includes("/api/v0/reactions") &&
          res.request().method() === "DELETE",
      ),
      badgeA.click(),
    ]);
    expect(deleteReactionResponse.ok()).toBeTruthy();

    // test8's own view drops the badge
    await expect(badgeA).toHaveCount(0);

    // test9 (page B) sees it vanish without reloading, via the "reaction"
    // websocket event invalidating their reactions query
    await expect(badgeB).toHaveCount(0, { timeout: 10_000 });

    // And the row is really gone from the database
    const remaining = await db
      .select()
      .from(reactionsTable)
      .where(eq(reactionsTable.reactionId, seededReaction.reactionId));
    expect(remaining).toHaveLength(0);
  } finally {
    await db.delete(reactionsTable).where(reactionFilter);
    await contextA.close();
    await contextB.close();
  }
});
