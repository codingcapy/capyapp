import { randomBytes, randomUUID, scrypt } from "crypto";
import { promisify } from "util";
import { eq, inArray, sql } from "drizzle-orm";
import { db, pool } from "../db";
import { users as usersTable } from "../schemas/users";
import { userFriends as userFriendsTable } from "../schemas/userfriends";
import { chats as chatsTable } from "../schemas/chats";
import { userChats as userChatsTable } from "../schemas/userchats";
import { messages as messagesTable } from "../schemas/messages";

const scryptAsync = promisify(scrypt);

const PASSWORD = "tttttttt";
const TEST_USER_COUNT = 11; // test1@t.t ... test9@t.t

// Same format as hashPassword() in the users router: "<salt>:<hex scrypt>"
async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derivedKey.toString("hex")}`;
}

const emailOf = (n: number) => `test${n}@t.t`;

async function ensureUsers() {
  const password = await hashPassword(PASSWORD);
  await db
    .insert(usersTable)
    .values([
      ...Array.from({ length: TEST_USER_COUNT }, (_, i) => ({
        userId: randomUUID(),
        username: `test${i + 1}`,
        email: emailOf(i + 1),
        password,
      })),
      // messages.userId has a FK to users.userId, and the app writes system
      // messages ("x has entered the chat") with userId "notification", so
      // this row has to exist. The password can never match a real login.
      {
        userId: "notification",
        username: "notification",
        email: "notification@system.invalid",
        password: "disabled",
      },
    ])
    .onConflictDoNothing();
}

async function getUserId(email: string) {
  const [user] = await db
    .select({ userId: usersTable.userId })
    .from(usersTable)
    .where(eq(usersTable.email, email));
  if (!user) throw new Error(`Seed user ${email} not found`);
  return user.userId;
}

async function ensureFriendship(emailA: string, emailB: string) {
  await db
    .insert(userFriendsTable)
    .values([
      {
        userEmail: emailA,
        friendEmail: emailB,
        status: "accepted",
        blocked: false,
      },
      {
        userEmail: emailB,
        friendEmail: emailA,
        status: "accepted",
        blocked: false,
      },
    ])
    .onConflictDoUpdate({
      target: [userFriendsTable.userEmail, userFriendsTable.friendEmail],
      set: { status: "accepted", blocked: false },
    });
}

// Returns the id of an existing chat both users are in, or creates one.
async function ensureDirectChat(userIdA: string, userIdB: string) {
  const shared = await db
    .select({ chatId: userChatsTable.chatId })
    .from(userChatsTable)
    .where(inArray(userChatsTable.userId, [userIdA, userIdB]))
    .groupBy(userChatsTable.chatId)
    .having(sql`count(*) = 2`)
    .orderBy(userChatsTable.chatId);
  if (shared.length > 0) return shared[0].chatId;

  const [chat] = await db.insert(chatsTable).values({ title: "" }).returning();
  await db.insert(userChatsTable).values([
    { userId: userIdA, chatId: chat.chatId },
    { userId: userIdB, chatId: chat.chatId },
  ]);
  return chat.chatId;
}

async function ensureMessage(chatId: number, userId: string, content: string) {
  const existing = await db
    .select({ messageId: messagesTable.messageId })
    .from(messagesTable)
    .where(eq(messagesTable.chatId, chatId))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(messagesTable).values({ chatId, userId, content });
  }
}

// Idempotent: safe to run against a fresh DB or one that is already seeded.
// Deliberately NOT seeded:
//  - test1 <-> test2 friendship (addFriend.spec sends that request itself)
//  - a test3 <-> test4 chat (createChat.spec creates it and deletes it)
export default async function globalSetup() {
  try {
    await ensureUsers();

    // createChat.spec needs these two to be accepted friends
    await ensureFriendship(emailOf(3), emailOf(4));
    // Realistic extras for the pairs that already share a chat
    await ensureFriendship(emailOf(5), emailOf(6));
    await ensureFriendship(emailOf(8), emailOf(9));
    await ensureFriendship(emailOf(10), emailOf(11));

    const [id5, id6, id8, id9] = await Promise.all(
      [5, 6, 8, 9].map((n) => getUserId(emailOf(n))),
    );

    // sendMessage / deleteMessage / joinChat / leaveChat: test5 <-> test6
    await ensureDirectChat(id5, id6);

    // addReaction: test8 <-> test9, and the chat must contain a message
    const reactionChatId = await ensureDirectChat(id8, id9);
    await ensureMessage(
      reactionChatId,
      id8,
      "Seeded message for e2e reaction tests",
    );

    // blockUser: test10 <-> test11 share a chat
    const [id10, id11] = await Promise.all(
      [10, 11].map((n) => getUserId(emailOf(n))),
    );
    await ensureDirectChat(id10, id11);
  } finally {
    // globalSetup runs in the runner process, so close this pool or it can
    // keep the process alive. Test workers use their own pool.
    await pool.end();
  }
}
