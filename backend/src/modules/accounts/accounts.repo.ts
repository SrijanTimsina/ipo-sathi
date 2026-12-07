import { eq, and, or, gt, count, sql } from "drizzle-orm";
import { db } from "../../shared/db/index.js";
import { brokerAccounts } from "./accounts.schema.js";
import { users } from "../users/users.schema.js";
import type {
  SelectBrokerAccount,
  InsertBrokerAccount,
} from "./accounts.schema.js";
import type { PaginationParams, PaginatedResult } from "../users/users.repo.js";

export const accountsRepo = {
  async findById(id: string): Promise<SelectBrokerAccount | undefined> {
    const result = await db
      .select()
      .from(brokerAccounts)
      .where(eq(brokerAccounts.id, id))
      .limit(1);
    return result[0];
  },

  async findByUsername(username: string): Promise<SelectBrokerAccount | undefined> {
    const result = await db
      .select()
      .from(brokerAccounts)
      .where(eq(brokerAccounts.username, username))
      .limit(1);
    return result[0];
  },

  async findDuplicate(userId: string, clientId: string, username: string): Promise<SelectBrokerAccount | undefined> {
    const result = await db
      .select()
      .from(brokerAccounts)
      .where(
        and(
          eq(brokerAccounts.userId, userId),
          eq(brokerAccounts.clientId, clientId),
          eq(brokerAccounts.username, username)
        )
      )
      .limit(1);
    return result[0];
  },

  async findAllByUserId(
    userId: string,
    { page, limit }: PaginationParams
  ): Promise<PaginatedResult<SelectBrokerAccount>> {
    const offset = (page - 1) * limit;
    const whereClause = eq(brokerAccounts.userId, userId);

    const [rows, totalResult] = await Promise.all([
      db
        .select()
        .from(brokerAccounts)
        .where(whereClause)
        .limit(limit)
        .offset(offset)
        .orderBy(brokerAccounts.createdAt),
      db.select({ count: count() }).from(brokerAccounts).where(whereClause),
    ]);

    const total = Number(totalResult[0]?.count ?? 0);

    return {
      data: rows,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  },

  async findActiveByUserId(userId: string): Promise<SelectBrokerAccount[]> {
    const rows = await db
      .select({ account: brokerAccounts })
      .from(brokerAccounts)
      .innerJoin(users, eq(brokerAccounts.userId, users.id))
      .where(
        and(
          eq(brokerAccounts.userId, userId),
          eq(brokerAccounts.isActive, true),
          eq(users.isActive, true),
        ),
      );
    return rows.map((r) => r.account);
  },

  // Only accounts whose owner user is also active (disabled users are skipped)
  async findAllActive(): Promise<SelectBrokerAccount[]> {
    const rows = await db
      .select({ account: brokerAccounts })
      .from(brokerAccounts)
      .innerJoin(users, eq(brokerAccounts.userId, users.id))
      .where(and(eq(brokerAccounts.isActive, true), eq(users.isActive, true)));
    return rows.map((r) => r.account);
  },

  async create(input: InsertBrokerAccount): Promise<SelectBrokerAccount> {
    const result = await db.insert(brokerAccounts).values(input).returning();
    const account = result[0];
    if (!account) throw new Error("Failed to create broker account");
    return account;
  },

  async update(
    id: string,
    input: Partial<Omit<InsertBrokerAccount, "id" | "userId" | "createdAt">>
  ): Promise<SelectBrokerAccount | undefined> {
    const result = await db
      .update(brokerAccounts)
      .set({ ...input, updatedAt: sql`now()` })
      .where(eq(brokerAccounts.id, id))
      .returning();
    return result[0];
  },

  /**
   * Atomically record one failed MeroShare login. Locks the account once the
   * counter reaches `maxAttempts`.
   */
  async recordFailedLogin(
    id: string,
    maxAttempts: number,
  ): Promise<SelectBrokerAccount | undefined> {
    const result = await db
      .update(brokerAccounts)
      .set({
        failedLoginAttempts: sql`${brokerAccounts.failedLoginAttempts} + 1`,
        loginLocked: sql`${brokerAccounts.failedLoginAttempts} + 1 >= ${maxAttempts}`,
        updatedAt: sql`now()`,
      })
      .where(eq(brokerAccounts.id, id))
      .returning();
    return result[0];
  },

  async resetFailedLogins(id: string): Promise<void> {
    await db
      .update(brokerAccounts)
      .set({ failedLoginAttempts: 0, loginLocked: false, updatedAt: sql`now()` })
      .where(
        and(
          eq(brokerAccounts.id, id),
          or(
            gt(brokerAccounts.failedLoginAttempts, 0),
            eq(brokerAccounts.loginLocked, true),
          ),
        ),
      );
  },

  async delete(id: string): Promise<boolean> {
    const result = await db
      .delete(brokerAccounts)
      .where(eq(brokerAccounts.id, id))
      .returning({ id: brokerAccounts.id });
    return result.length > 0;
  },
};
