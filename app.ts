import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { usersRouter } from "./routes/users";
import { userRouter } from "./routes/user";
import { userFriendsRouter } from "./routes/friends";
import { Server as SocketServer } from "socket.io";
import { serve } from "@hono/node-server";
import { attachSocketEventListeners } from "./ws";
import { userChatsRouter } from "./routes/chats";
import { messagesRouter } from "./routes/messages";
import { reactionsRouter } from "./routes/reactions";
import { imagesRouter } from "./routes/images";

const app = new Hono();

app.use("*", logger());
app.use(
  "*",
  cors({
    origin: ["http://localhost:5173", "https://capyapp.up.railway.app"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  }),
);

const apiRoutes = app
  .basePath("/api/v0")
  .route("/users", usersRouter)
  .route("/user", userRouter)
  .route("/friends", userFriendsRouter)
  .route("/chats", userChatsRouter)
  .route("/messages", messagesRouter)
  .route("/reactions", reactionsRouter)
  .route("/images", imagesRouter);

app.use("/*", serveStatic({ root: "./frontend/dist" }));
app.get("/*", async (c) => {
  try {
    const indexHtml = await Bun.file("./frontend/dist/index.html").text();
    return c.html(indexHtml);
  } catch (error) {
    console.error("Error reading index.html:", error);
    return c.text("Internal Server Error", 500);
  }
});

export type ApiRoutes = typeof apiRoutes;
export { app };

const PORT = parseInt(process.env.PORT!) || 3333;

const server = serve({
  port: PORT,
  fetch: app.fetch,
});

const io = new SocketServer(server, {
  path: "/ws",
  serveClient: false,
  cors: {
    origin: ["http://localhost:5173", "https://capyapp.up.railway.app"],
    methods: ["GET", "POST"],
  },
});

attachSocketEventListeners(io);

console.log("Server running on port", PORT);
