import { test, expect, type Page } from "@playwright/test";
import { and, eq, inArray, or } from "drizzle-orm";
import { db } from "../db";
import { users as usersTable } from "../schemas/users";
import { messages as messagesTable } from "../schemas/messages";
import { blockPeriods } from "../schemas/blockperiods";
import { userFriends as userFriendsTable } from "../schemas/userfriends";

const USER_A = {
  email: "test10@t.t",
  username: "test10",
  password: "tttttttt",
};
const USER_B = {
  email: "test11@t.t",
  username: "test11",
  password: "tttttttt",
};

const uniqueId = () => `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;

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

function friendListEntry(page: Page, username: string) {
  return page.locator('div[class="ml-2 py-2"]', { hasText: username });
}

function blockedListEntry(page: Page, username: string) {
  return page.locator('div[class="ml-2 py-1 truncate"]', {
    hasText: username,
  });
}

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
}

async function getUserId(email: string) {
  const [user] = await db
    .select({ userId: usersTable.userId })
    .from(usersTable)
    .where(eq(usersTable.email, email));
  if (!user) throw new Error(`Seed user ${email} not found`);
  return user.userId;
}

// Removes block history and un-blocks the friendship rows, so a run that died
// halfway can't hide messages in the next one
async function resetBlockState() {
  const [idA, idB] = await Promise.all([
    getUserId(USER_A.email),
    getUserId(USER_B.email),
  ]);
  await db
    .delete(blockPeriods)
    .where(
      or(
        and(eq(blockPeriods.blockerId, idA), eq(blockPeriods.blockedId, idB)),
        and(eq(blockPeriods.blockerId, idB), eq(blockPeriods.blockedId, idA)),
      ),
    );
  await db
    .update(userFriendsTable)
    .set({ blocked: false, status: "accepted" })
    .where(
      or(
        and(
          eq(userFriendsTable.userEmail, USER_A.email),
          eq(userFriendsTable.friendEmail, USER_B.email),
        ),
        and(
          eq(userFriendsTable.userEmail, USER_B.email),
          eq(userFriendsTable.friendEmail, USER_A.email),
        ),
      ),
    );
}

test("messages sent while blocked stay hidden after unblocking; earlier and later ones are visible", async ({
  browser,
}) => {
  await resetBlockState();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const created: number[] = [];
  const id = uniqueId();
  const beforeMsg = `e2e block before ${id}`;
  const duringMsg = `e2e block during ${id}`;
  const afterMsg = `e2e block after ${id}`;

  try {
    await login(pageA, USER_A.email, USER_A.password);
    await login(pageB, USER_B.email, USER_B.password);
    await chatListEntry(pageA, USER_B.username).click();
    await chatListEntry(pageB, USER_A.username).click();

    // Before the block: test11's message reaches test10 live
    await sendMessage(pageB, beforeMsg, created);
    await expect(pageA.getByText(beforeMsg, { exact: true })).toBeVisible();

    // test10 blocks test11 from the friends list context menu
    await friendListEntry(pageA, USER_B.username).click({ button: "right" });
    await pageA.getByRole("button", { name: "Block", exact: true }).click();
    await expect(pageA.getByText(/Blocked — 1/)).toBeVisible();
    await expect(friendListEntry(pageA, USER_B.username)).toHaveCount(0);

    // During the block: test11 can still send, but test10 never sees it
    await sendMessage(pageB, duringMsg, created);
    await expect(pageB.getByText(duringMsg, { exact: true })).toBeVisible();
    await pageA.waitForTimeout(1000);
    await expect(pageA.getByText(duringMsg, { exact: true })).toHaveCount(0);

    // test10 unblocks from the blocked user's profile
    await pageA.getByText(/Blocked — 1/).click();
    await blockedListEntry(pageA, USER_B.username).click();
    await pageA.getByRole("button", { name: "Unblock", exact: true }).click();
    await expect(pageA.getByText(/Blocked — /)).toHaveCount(0);
    await expect(friendListEntry(pageA, USER_B.username)).toBeVisible();

    // After the unblock: new messages come through again
    await sendMessage(pageB, afterMsg, created);

    // Reopen the chat (loaded from the server): the block-window message
    // stays gone, the ones outside the window are there
    await chatListEntry(pageA, USER_B.username).click();
    await expect(pageA.getByText(beforeMsg, { exact: true })).toBeVisible();
    await expect(pageA.getByText(afterMsg, { exact: true })).toBeVisible();
    await expect(pageA.getByText(duringMsg, { exact: true })).toHaveCount(0);
  } finally {
    if (created.length > 0) {
      await db
        .delete(messagesTable)
        .where(inArray(messagesTable.messageId, created));
    }
    await resetBlockState();
    await contextA.close();
    await contextB.close();
  }
});
