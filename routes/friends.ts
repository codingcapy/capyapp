import { createInsertSchema } from "drizzle-zod";
import { Hono } from "hono";
import { userFriends as userFriendsTable } from "../schemas/userfriends";
import { users as usersTable } from "../schemas/users";
import { zValidator } from "@hono/zod-validator";
import { mightFail } from "might-fail";
import { db } from "../db";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { requireUser } from "./utils";
import { blockPeriods } from "../schemas/blockperiods";

// Body for every "pair" endpoint: userEmail = the acting user, friendEmail = the other person.
// `status` is omitted so clients can never set it themselves.
const pairSchema = createInsertSchema(userFriendsTable).omit({
  userFriendId: true,
  createdAt: true,
  blocked: true,
  muted: true,
  status: true,
});

async function assertActorOwnsEmail(userId: string, email: string) {
  const { result, error } = await mightFail(
    db
      .select({ email: usersTable.email })
      .from(usersTable)
      .where(eq(usersTable.userId, userId)),
  );
  if (error || !result.length) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }
  if (result[0].email !== email) {
    throw new HTTPException(403, { message: "Forbidden" });
  }
}

async function findUserByEmail(email: string) {
  const { result, error } = await mightFail(
    db
      .select({ userId: usersTable.userId })
      .from(usersTable)
      .where(eq(usersTable.email, email)),
  );
  if (error) {
    throw new HTTPException(500, {
      message: "Error while querying user",
      cause: error,
    });
  }
  return result[0] ?? null;
}

// mine = row (a -> b), theirs = row (b -> a)
async function findPairRows(a: string, b: string) {
  const { result, error } = await mightFail(
    db
      .select()
      .from(userFriendsTable)
      .where(
        or(
          and(
            eq(userFriendsTable.userEmail, a),
            eq(userFriendsTable.friendEmail, b),
          ),
          and(
            eq(userFriendsTable.userEmail, b),
            eq(userFriendsTable.friendEmail, a),
          ),
        ),
      ),
  );
  if (error) {
    throw new HTTPException(500, {
      message: "Error while querying friendship",
      cause: error,
    });
  }
  return {
    mine: result.find((r) => r.userEmail === a),
    theirs: result.find((r) => r.userEmail === b),
  };
}

// Makes both directions "accepted" (creates whichever row is missing)
async function makeFriends(a: string, b: string) {
  const { result, error } = await mightFail(
    db
      .insert(userFriendsTable)
      .values([
        { userEmail: a, friendEmail: b, status: "accepted" },
        { userEmail: b, friendEmail: a, status: "accepted" },
      ])
      .onConflictDoUpdate({
        target: [userFriendsTable.userEmail, userFriendsTable.friendEmail],
        set: { status: "accepted" },
      })
      .returning(),
  );
  if (error) {
    throw new HTTPException(500, {
      message: "Error while creating friendship",
      cause: error,
    });
  }
  return result;
}

export const userFriendsRouter = new Hono()
  // Send a friend request (or auto-accept if they already sent us one)
  .post("/", zValidator("json", pairSchema), async (c) => {
    const decodedUser = requireUser(c);
    const { userEmail, friendEmail } = c.req.valid("json");
    await assertActorOwnsEmail(decodedUser.id, userEmail);

    if (userEmail === friendEmail) {
      return c.json({ message: "You can't add yourself" }, 400);
    }
    const target = await findUserByEmail(friendEmail);
    if (!target) return c.json({ message: "User does not exist" }, 404);

    const { mine, theirs } = await findPairRows(userEmail, friendEmail);
    if (theirs?.blocked) {
      return c.json(
        { message: "Unable to send a friend request to this user" },
        403,
      );
    }
    if (mine?.blocked) {
      return c.json(
        { message: "Unblock this user before sending a friend request" },
        400,
      );
    }
    if (mine?.status === "accepted") {
      return c.json({ message: "You are already friends" }, 409);
    }
    if (mine?.status === "pending") {
      return c.json({ message: "Friend request already sent" }, 409);
    }

    // They already asked us -> sending one back just accepts it
    if (theirs?.status === "pending") {
      const rows = await makeFriends(userEmail, friendEmail);
      const myRow = rows.find((r) => r.userEmail === userEmail)!;
      return c.json(
        { user: myRow, friendId: target.userId, status: "accepted" as const },
        200,
      );
    }

    const { error: insertError, result: insertResult } = await mightFail(
      db
        .insert(userFriendsTable)
        .values({ userEmail, friendEmail, status: "pending" })
        .returning(),
    );
    if (insertError) {
      throw new HTTPException(500, {
        message: "Error while sending friend request",
        cause: insertError,
      });
    }
    return c.json(
      {
        user: insertResult[0],
        friendId: target.userId,
        status: "pending" as const,
      },
      200,
    );
  })
  // Accepted friends only
  .get("/:userEmail", async (c) => {
    const decodedUser = requireUser(c);
    const userEmailString = c.req.param("userEmail");
    await assertActorOwnsEmail(decodedUser.id, userEmailString);
    const { result: userFriendQueryResult, error: userFriendQueryError } =
      await mightFail(
        db
          .select({
            userId: usersTable.userId,
            username: usersTable.username,
            email: usersTable.email,
            profilePic: usersTable.profilePic,
            status: usersTable.status,
            createdAt: usersTable.createdAt,
          })
          .from(userFriendsTable)
          .innerJoin(
            usersTable,
            eq(userFriendsTable.friendEmail, usersTable.email),
          )
          .where(
            and(
              eq(userFriendsTable.userEmail, userEmailString),
              eq(userFriendsTable.status, "accepted"),
              sql`coalesce(${userFriendsTable.blocked}, false) = false`,
            ),
          ),
      );
    if (userFriendQueryError) {
      throw new HTTPException(500, {
        message: "Error occurred when fetching user friends.",
        cause: userFriendQueryError,
      });
    }
    return c.json({ friends: userFriendQueryResult });
  })
  // Incoming pending requests
  .get("/requests/:userEmail", async (c) => {
    const decodedUser = requireUser(c);
    const userEmailString = c.req.param("userEmail");
    await assertActorOwnsEmail(decodedUser.id, userEmailString);
    const { result, error } = await mightFail(
      db
        .select({
          userId: usersTable.userId,
          username: usersTable.username,
          email: usersTable.email,
          profilePic: usersTable.profilePic,
          status: usersTable.status,
          createdAt: usersTable.createdAt,
        })
        .from(userFriendsTable)
        .innerJoin(usersTable, eq(userFriendsTable.userEmail, usersTable.email))
        .where(
          and(
            eq(userFriendsTable.friendEmail, userEmailString),
            eq(userFriendsTable.status, "pending"),
          ),
        )
        .orderBy(desc(userFriendsTable.createdAt)),
    );
    if (error) {
      throw new HTTPException(500, {
        message: "Error occurred when fetching friend requests.",
        cause: error,
      });
    }
    return c.json({ requests: result });
  })
  // Users I have blocked (friends or not)
  .get("/blocked/:userEmail", async (c) => {
    const decodedUser = requireUser(c);
    const userEmailString = c.req.param("userEmail");
    await assertActorOwnsEmail(decodedUser.id, userEmailString);
    const { result, error } = await mightFail(
      db
        .select({
          userId: usersTable.userId,
          username: usersTable.username,
          email: usersTable.email,
          profilePic: usersTable.profilePic,
          status: usersTable.status,
          createdAt: usersTable.createdAt,
        })
        .from(userFriendsTable)
        .innerJoin(
          usersTable,
          eq(userFriendsTable.friendEmail, usersTable.email),
        )
        .where(
          and(
            eq(userFriendsTable.userEmail, userEmailString),
            eq(userFriendsTable.blocked, true),
          ),
        ),
    );
    if (error) {
      throw new HTTPException(500, {
        message: "Error occurred when fetching blocked users.",
        cause: error,
      });
    }
    return c.json({ blocked: result });
  })
  // userEmail = me (accepting), friendEmail = the person who sent the request
  .post("/accept", zValidator("json", pairSchema), async (c) => {
    const decodedUser = requireUser(c);
    const { userEmail, friendEmail } = c.req.valid("json");
    await assertActorOwnsEmail(decodedUser.id, userEmail);

    const { mine, theirs } = await findPairRows(userEmail, friendEmail);
    if (theirs?.status !== "pending") {
      return c.json({ message: "No pending request from this user" }, 404);
    }
    if (mine?.blocked) {
      return c.json({ message: "Unblock this user first" }, 400);
    }
    const requester = await findUserByEmail(friendEmail);
    if (!requester) return c.json({ message: "User does not exist" }, 404);

    await makeFriends(userEmail, friendEmail);
    return c.json({ friendId: requester.userId }, 200);
  })
  // userEmail = me (denying), friendEmail = the person who sent the request
  .post("/deny", zValidator("json", pairSchema), async (c) => {
    const decodedUser = requireUser(c);
    const { userEmail, friendEmail } = c.req.valid("json");
    await assertActorOwnsEmail(decodedUser.id, userEmail);

    const { result, error } = await mightFail(
      db
        .delete(userFriendsTable)
        .where(
          and(
            eq(userFriendsTable.userEmail, friendEmail),
            eq(userFriendsTable.friendEmail, userEmail),
            eq(userFriendsTable.status, "pending"),
          ),
        )
        .returning(),
    );
    if (error) {
      throw new HTTPException(500, {
        message: "Error denying friend request",
        cause: error,
      });
    }
    if (!result.length) {
      return c.json({ message: "No pending request from this user" }, 404);
    }
    return c.json({ denied: true }, 200);
  })
  .post("/block", zValidator("json", pairSchema), async (c) => {
    const decodedUser = requireUser(c);
    const { userEmail, friendEmail } = c.req.valid("json");
    await assertActorOwnsEmail(decodedUser.id, userEmail);

    if (userEmail === friendEmail) {
      return c.json({ message: "You can't block yourself" }, 400);
    }
    const target = await findUserByEmail(friendEmail);
    if (!target) return c.json({ message: "User does not exist" }, 404);

    const { mine } = await findPairRows(userEmail, friendEmail);

    // One transaction so the block flag and the block window never disagree
    const { error, result } = await mightFail(
      db.transaction(async (tx) => {
        // Cancel any pending request they sent me
        await tx
          .delete(userFriendsTable)
          .where(
            and(
              eq(userFriendsTable.userEmail, friendEmail),
              eq(userFriendsTable.friendEmail, userEmail),
              eq(userFriendsTable.status, "pending"),
            ),
          );
        // Open the block window (no-op if one is already open)
        await tx
          .insert(blockPeriods)
          .values({ blockerId: decodedUser.id, blockedId: target.userId })
          .onConflictDoNothing();
        if (mine) {
          return await tx
            .update(userFriendsTable)
            .set({
              blocked: true,
              // a request I had sent them is cancelled by blocking
              status: mine.status === "pending" ? "none" : mine.status,
            })
            .where(
              and(
                eq(userFriendsTable.userEmail, userEmail),
                eq(userFriendsTable.friendEmail, friendEmail),
              ),
            )
            .returning();
        }
        return await tx
          .insert(userFriendsTable)
          .values({ userEmail, friendEmail, blocked: true, status: "none" })
          .returning();
      }),
    );
    if (error) {
      throw new HTTPException(500, {
        message: "Error blocking user",
        cause: error,
      });
    }
    return c.json({ newUser: result[0] }, 200);
  })
  .post("/unblock", zValidator("json", pairSchema), async (c) => {
    const decodedUser = requireUser(c);
    const { userEmail, friendEmail } = c.req.valid("json");
    await assertActorOwnsEmail(decodedUser.id, userEmail);

    const { mine } = await findPairRows(userEmail, friendEmail);
    if (!mine?.blocked) {
      return c.json({ message: "This user is not blocked" }, 404);
    }
    const target = await findUserByEmail(friendEmail);
    if (!target) return c.json({ message: "User does not exist" }, 404);

    const rowFilter = and(
      eq(userFriendsTable.userEmail, userEmail),
      eq(userFriendsTable.friendEmail, friendEmail),
    );
    const { error, result } = await mightFail(
      db.transaction(async (tx) => {
        // Close the window; rows are kept so history made during it stays hidden
        await tx
          .update(blockPeriods)
          .set({ unblockedAt: sql`now()` })
          .where(
            and(
              eq(blockPeriods.blockerId, decodedUser.id),
              eq(blockPeriods.blockedId, target.userId),
              isNull(blockPeriods.unblockedAt),
            ),
          );
        // A block-only row (they were never a friend) is deleted outright
        if (mine.status === "none") {
          return await tx.delete(userFriendsTable).where(rowFilter).returning();
        }
        return await tx
          .update(userFriendsTable)
          .set({ blocked: false })
          .where(rowFilter)
          .returning();
      }),
    );
    if (error) {
      throw new HTTPException(500, {
        message: "Error unblocking user",
        cause: error,
      });
    }
    return c.json({ newUser: result[0] }, 200);
  })
  // All of my rows (pending / accepted / block-only), used for blocked + pending state
  .get("/userfriends/:userEmail", async (c) => {
    const decodedUser = requireUser(c);
    const userEmailString = c.req.param("userEmail");
    await assertActorOwnsEmail(decodedUser.id, userEmailString);
    const { result: userFriendQueryResult, error: userFriendQueryError } =
      await mightFail(
        db
          .select()
          .from(userFriendsTable)
          .where(eq(userFriendsTable.userEmail, userEmailString)),
      );
    if (userFriendQueryError) {
      throw new HTTPException(500, {
        message: "Error occurred when fetching user friends.",
        cause: userFriendQueryError,
      });
    }
    return c.json({ userFriends: userFriendQueryResult });
  });
