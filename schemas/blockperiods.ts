import {
  pgTable,
  serial,
  varchar,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./users";

// One row per block. A message/reaction/image from `blockedId` is hidden from
// `blockerId` if it was created inside [blockedAt, unblockedAt). Rows are never
// deleted on unblock, so history stays hidden forever.
export const blockPeriods = pgTable(
  "block_periods",
  {
    blockPeriodId: serial("block_period_id").primaryKey(),
    blockerId: varchar("blocker_id")
      .notNull()
      .references(() => users.userId, { onDelete: "cascade" }),
    blockedId: varchar("blocked_id")
      .notNull()
      .references(() => users.userId, { onDelete: "cascade" }),
    blockedAt: timestamp("blocked_at").defaultNow().notNull(),
    unblockedAt: timestamp("unblocked_at"),
  },
  (table) => [
    index("block_periods_lookup_idx").on(table.blockerId, table.blockedId),
    // at most one open (not yet unblocked) period per pair
    uniqueIndex("block_periods_one_open_idx")
      .on(table.blockerId, table.blockedId)
      .where(sql`${table.unblockedAt} is null`),
  ],
);
