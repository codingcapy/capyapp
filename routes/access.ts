import {
  and,
  eq,
  isNull,
  lt,
  lte,
  notExists,
  or,
  sql,
  type AnyColumn,
} from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { mightFail } from "might-fail";
import { db } from "../db";
import { blockPeriods } from "../schemas/blockperiods";
import { userChats as userChatsTable } from "../schemas/userchats";

// SQL condition: true unless `authorId` was blocked by `viewerId` at the moment
// `createdAt` happened. Correlated subquery, so it can be dropped into any
// where() / CASE that touches the table owning those two columns.
export function notBlockedFor(
  viewerId: string,
  authorId: AnyColumn,
  createdAt: AnyColumn,
) {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(blockPeriods)
      .where(
        and(
          eq(blockPeriods.blockerId, viewerId),
          eq(blockPeriods.blockedId, authorId),
          lte(blockPeriods.blockedAt, createdAt),
          or(
            isNull(blockPeriods.unblockedAt),
            lt(createdAt, blockPeriods.unblockedAt),
          ),
        ),
      ),
  );
}

// True if either user currently has the other blocked
export async function hasActiveBlock(a: string, b: string) {
  const { result, error } = await mightFail(
    db
      .select({ id: blockPeriods.blockPeriodId })
      .from(blockPeriods)
      .where(
        and(
          isNull(blockPeriods.unblockedAt),
          or(
            and(eq(blockPeriods.blockerId, a), eq(blockPeriods.blockedId, b)),
            and(eq(blockPeriods.blockerId, b), eq(blockPeriods.blockedId, a)),
          ),
        ),
      )
      .limit(1),
  );
  if (error) {
    throw new HTTPException(500, {
      message: "Error while checking blocks",
      cause: error,
    });
  }
  return result.length > 0;
}

export async function assertChatMember(userId: string, chatId: number) {
  const { result, error } = await mightFail(
    db
      .select({ id: userChatsTable.userChatId })
      .from(userChatsTable)
      .where(
        and(
          eq(userChatsTable.userId, userId),
          eq(userChatsTable.chatId, chatId),
        ),
      )
      .limit(1),
  );
  if (error) {
    throw new HTTPException(500, {
      message: "Error while checking chat membership",
      cause: error,
    });
  }
  if (!result.length) {
    throw new HTTPException(403, { message: "Forbidden" });
  }
}
