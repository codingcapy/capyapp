import type { Server } from "socket.io";
import jwt from "jsonwebtoken";
import { and, eq, gt, isNull, lte, or } from "drizzle-orm";
import { db } from "../db";
import { blockPeriods } from "../schemas/blockperiods";
import { messages as messagesTable } from "../schemas/messages";
import { userChats as userChatsTable } from "../schemas/userchats";

const CHAT_ROOM = /^chat:(\d+)$/;

async function chatIdsOf(userId: string) {
  const rows = await db
    .select({ chatId: userChatsTable.chatId })
    .from(userChatsTable)
    .where(eq(userChatsTable.userId, userId));
  return rows.map((r) => r.chatId);
}

// Users who had `authorId` blocked at the moment `at`
async function blockersAt(authorId: string, at: Date) {
  const rows = await db
    .select({ blockerId: blockPeriods.blockerId })
    .from(blockPeriods)
    .where(
      and(
        eq(blockPeriods.blockedId, authorId),
        lte(blockPeriods.blockedAt, at),
        or(isNull(blockPeriods.unblockedAt), gt(blockPeriods.unblockedAt, at)),
      ),
    );
  return new Set(rows.map((r) => r.blockerId));
}

export function attachListeners(io: Server) {
  // Reject connections without a valid access token
  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      const payload = jwt.verify(token, process.env.JWT_SECRET!) as {
        id: string;
      };
      socket.data.userId = payload.id;
      next();
    } catch {
      next(new Error("Unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.data.userId as string;

    // Used for chats created after connecting (new DM, invite). Membership
    // is verified, so a client can't subscribe to someone else's chat.
    socket.on("joinRoom", async (room: unknown) => {
      if (typeof room !== "string") return;
      if (room === `user:${userId}`) return;
      const match = CHAT_ROOM.exec(room);
      if (!match) return;
      try {
        if ((await chatIdsOf(userId)).includes(Number(match[1]))) {
          socket.join(room);
        }
      } catch (err) {
        console.error("joinRoom failed", err);
      }
    });

    socket.on("leaveRoom", (room: unknown) => {
      if (typeof room === "string") socket.leave(room);
    });

    socket.on("message", async (body) => {
      // body = persisted message row, or a { chatId, userId } refresh ping
      const room = `chat:${Number(body?.chatId)}`;
      // Checked before any await so a following leaveRoom can't race it
      if (!socket.rooms.has(room)) return;
      if (body.userId !== userId && body.userId !== "notification") return;
      try {
        const sockets = await io.in(room).fetchSockets();
        const isRealUser = body.userId !== "notification";

        // Whoever has the sender blocked never gets the live event
        const blockedBy = isRealUser
          ? await blockersAt(body.userId, new Date())
          : new Set<string>();

        // Whoever couldn't see the quoted message gets the reply without it
        let quoteHiddenFrom = new Set<string>();
        if (isRealUser && body.replyContent) {
          let author: string | null =
            typeof body.replyUserId === "string" ? body.replyUserId : null;
          let at = new Date();
          if (Number.isInteger(body.replyMessageId)) {
            const [parent] = await db
              .select({
                userId: messagesTable.userId,
                createdAt: messagesTable.createdAt,
              })
              .from(messagesTable)
              .where(eq(messagesTable.messageId, body.replyMessageId))
              .limit(1);
            if (parent) {
              author = parent.userId;
              at = parent.createdAt;
            }
          }
          if (author) quoteHiddenFrom = await blockersAt(author, at);
        }

        for (const s of sockets) {
          if (s.id === socket.id) continue;
          if (blockedBy.has(s.data.userId)) continue;
          s.emit(
            "message",
            quoteHiddenFrom.has(s.data.userId)
              ? { ...body, replyContent: null }
              : body,
          );
        }
      } catch (err) {
        console.error("message broadcast failed", err);
      }
    });

    socket.on("friend", (body) => {
      // body = { targetUserId }
      if (typeof body?.targetUserId !== "string") return;
      socket.to(`user:${body.targetUserId}`).emit("friend", body);
    });

    socket.on("chat", (body) => {
      // body = { title, userId, friendId, chatId }
      if (body?.userId !== userId) return;
      // Notify both the friend AND the creator so their sidebars update immediately
      io.to(`user:${body.friendId}`)
        .to(`user:${body.userId}`)
        .emit("chat", body);
    });

    socket.on("chatUpdate", (body) => {
      // body = { chatId }
      const room = `chat:${Number(body?.chatId)}`;
      if (!socket.rooms.has(room)) return;
      socket.to(room).emit("chatUpdate", body);
    });

    socket.on("reaction", (body) => {
      // Refetch ping only: the reactions query already filters blocked users
      const room = `chat:${Number(body?.chatId)}`;
      if (!socket.rooms.has(room)) return;
      socket.to(room).emit("reaction", body);
    });

    // Rooms come from the database, not from what the client asks for. This
    // runs last so every listener above is registered before the first await.
    socket.join(`user:${userId}`);
    chatIdsOf(userId)
      .then((ids) => ids.forEach((id) => socket.join(`chat:${id}`)))
      .catch((err) => console.error("Failed to join chat rooms", err));
  });
}
