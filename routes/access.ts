import {
  and,
  eq,
  inArray,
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
import { messages as messagesTable } from "../schemas/messages";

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

type ReplyFields = {
  createdAt: Date;
  replyUserId?: string | null;
  replyContent?: string | null;
  replyMessageId?: number | null;
};

// Nulls the quoted text of any reply whose quoted message was hidden from the
// viewer (its author was blocked by the viewer when that message was sent).
export async function hideBlockedReplyQuotes<T extends ReplyFields>(
  rows: T[],
  viewerId: string,
): Promise<T[]> {
  if (!rows.some((r) => r.replyContent)) return rows;

  const { result: periods, error: periodsError } = await mightFail(
    db
      .select({
        blockedId: blockPeriods.blockedId,
        blockedAt: blockPeriods.blockedAt,
        unblockedAt: blockPeriods.unblockedAt,
      })
      .from(blockPeriods)
      .where(eq(blockPeriods.blockerId, viewerId)),
  );
  if (periodsError) {
    throw new HTTPException(500, {
      message: "Error while checking blocks",
      cause: periodsError,
    });
  }
  if (!periods.length) return rows;

  const parentIds = [
    ...new Set(
      rows
        .map((r) => r.replyMessageId)
        .filter((id): id is number => id != null),
    ),
  ];
  const parents = new Map<number, { userId: string; createdAt: Date }>();
  if (parentIds.length) {
    const { result, error } = await mightFail(
      db
        .select({
          messageId: messagesTable.messageId,
          userId: messagesTable.userId,
          createdAt: messagesTable.createdAt,
        })
        .from(messagesTable)
        .where(inArray(messagesTable.messageId, parentIds)),
    );
    if (error) {
      throw new HTTPException(500, {
        message: "Error while checking replies",
        cause: error,
      });
    }
    for (const p of result) parents.set(p.messageId, p);
  }

  const wasBlocked = (authorId: string, at: Date) =>
    periods.some(
      (p) =>
        p.blockedId === authorId &&
        p.blockedAt.getTime() <= at.getTime() &&
        (p.unblockedAt === null || at.getTime() < p.unblockedAt.getTime()),
    );

  return rows.map((row) => {
    if (!row.replyContent) return row;
    const parent =
      row.replyMessageId != null ? parents.get(row.replyMessageId) : undefined;
    // Old replies have no parent id: use the reply's own author/time instead
    const author = parent?.userId ?? row.replyUserId;
    const at = parent?.createdAt ?? row.createdAt;
    return author && wasBlocked(author, at)
      ? ({ ...row, replyContent: null } as T)
      : row;
  });
}
