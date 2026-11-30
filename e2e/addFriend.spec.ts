import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { and, eq, or } from "drizzle-orm";
import { db } from "../db";
import { userFriends as userFriendsTable } from "../schemas/userfriends";

const USER_A = { email: "test1@t.t", username: "test1", password: "tttttttt" };
const USER_B = { email: "test2@t.t", username: "test2", password: "tttttttt" };

// Both tests use the same two users, so they must not run in parallel
test.describe.configure({ mode: "serial" });

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "LOGIN" }).click();
  await expect(page).toHaveURL(/\/dashboard/);
}

// Removes the friend rows in both directions (pending, accepted or blocked)
async function cleanupFriendRows() {
  await db
    .delete(userFriendsTable)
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

async function getRow(userEmail: string, friendEmail: string) {
  const rows = await db
    .select()
    .from(userFriendsTable)
    .where(
      and(
        eq(userFriendsTable.userEmail, userEmail),
        eq(userFriendsTable.friendEmail, friendEmail),
      ),
    );
  return rows[0];
}

// test1 (page A) opens the Add Friend page and sends test2 a request
async function sendRequestFromA(pageA: Page) {
  await pageA.getByText("+ Add a friend").click();
  await pageA.locator("#email").fill(USER_B.email);
  await pageA.getByRole("button", { name: "Add" }).click();
}

let contextA: BrowserContext;
let contextB: BrowserContext;
let pageA: Page;
let pageB: Page;

test.beforeEach(async ({ browser }) => {
  await cleanupFriendRows(); // in case an earlier run died halfway
  contextA = await browser.newContext();
  contextB = await browser.newContext();
  pageA = await contextA.newPage();
  pageB = await contextB.newPage();
  // Both users are logged in BEFORE the request is sent, so anything B sees
  // arrives live over the websocket.
  await login(pageA, USER_A.email, USER_A.password);
  await login(pageB, USER_B.email, USER_B.password);
});

test.afterEach(async () => {
  await cleanupFriendRows();
  await contextA.close();
  await contextB.close();
});

test("a friend request shows up live for the other user, and accepting it makes them friends on both sides", async () => {
  await sendRequestFromA(pageA);
  await expect(pageA.getByText("Friend request sent!")).toBeVisible();

  // Not friends yet: only the sender's pending row exists
  await expect(pageA.getByText(USER_B.username, { exact: true })).toHaveCount(
    0,
  );
  expect((await getRow(USER_A.email, USER_B.email))?.status).toBe("pending");
  expect(await getRow(USER_B.email, USER_A.email)).toBeUndefined();

  // test2 (page B) sees the request appear without reloading, via the
  // "friend" websocket event invalidating their friend requests query
  await expect(pageB.getByText("Friend requests — 1")).toBeVisible();
  await expect(pageB.getByText(USER_A.username, { exact: true })).toBeVisible();

  await pageB.getByTitle("Accept").click();

  // test2: the request section disappears and test1 is now in their friend list
  await expect(pageB.getByText(/Friend requests/)).toHaveCount(0);
  await expect(pageB.getByText(USER_A.username, { exact: true })).toBeVisible();

  // test1 sees test2 appear live in their friend list (no reload)
  await expect(pageA.getByText(USER_B.username, { exact: true })).toBeVisible();

  // Both directions are now accepted
  expect((await getRow(USER_A.email, USER_B.email))?.status).toBe("accepted");
  expect((await getRow(USER_B.email, USER_A.email))?.status).toBe("accepted");
});

test("denying a friend request removes it silently and the sender can ask again", async () => {
  await sendRequestFromA(pageA);
  await expect(pageA.getByText("Friend request sent!")).toBeVisible();
  await expect(pageB.getByText("Friend requests — 1")).toBeVisible();

  await pageB.getByTitle("Deny").click();

  // The request disappears for test2 and the row is deleted
  await expect(pageB.getByText(/Friend requests/)).toHaveCount(0);
  expect(await getRow(USER_A.email, USER_B.email)).toBeUndefined();
  expect(await getRow(USER_B.email, USER_A.email)).toBeUndefined();

  // test1 is not told, and test2 did not become their friend
  await expect(pageA.getByText(USER_B.username, { exact: true })).toHaveCount(
    0,
  );

  // Denying doesn't block: test1 can send another request
  await pageA.getByRole("button", { name: "Add" }).click();
  await expect
    .poll(async () => (await getRow(USER_A.email, USER_B.email))?.status)
    .toBe("pending");
  await expect(pageB.getByText("Friend requests — 1")).toBeVisible();
});
