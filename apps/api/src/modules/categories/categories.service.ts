import { Inject, Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { CreateCategoryInput, MoveCategoryInput, UpdateCategoryInput } from "@moneymgr/shared";
import { DB, type Db } from "../../db/db";
import { categories, transactions } from "../../db/schema";
import { notFound, unprocessable } from "../../common/errors";

@Injectable()
export class CategoriesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  list(userId: string) {
    return this.db.select().from(categories).where(and(eq(categories.userId, userId), isNull(categories.deletedAt))).orderBy(asc(categories.kind), asc(categories.name));
  }

  private async assertParent(userId: string, parentId: string, kind: "income" | "expense", selfId?: string) {
    if (parentId === selfId) throw unprocessable("invalid_parent", "A category cannot be its own parent");
    const [p] = await this.db.select().from(categories).where(and(eq(categories.id, parentId), eq(categories.userId, userId), isNull(categories.deletedAt)));
    if (!p) throw unprocessable("invalid_parent", "Parent category not found");
    if (p.kind !== kind) throw unprocessable("invalid_parent", "Parent must have the same kind");
    if (p.parentId) throw unprocessable("invalid_parent", "Only one level of sub-categories is supported");
  }

  async create(userId: string, input: CreateCategoryInput) {
    if (input.parentId) await this.assertParent(userId, input.parentId, input.kind);
    const [row] = await this.db.insert(categories).values({ ...input, userId }).returning();
    return row!;
  }

  async update(userId: string, id: string, input: UpdateCategoryInput) {
    const [cur] = await this.db.select().from(categories).where(and(eq(categories.id, id), eq(categories.userId, userId), isNull(categories.deletedAt)));
    if (!cur) throw notFound("Category");
    if (input.parentId) await this.assertParent(userId, input.parentId, cur.kind, id);
    if (Object.keys(input).length === 0) return cur;
    const [row] = await this.db.update(categories).set(input).where(eq(categories.id, id)).returning();
    return row!;
  }

  /** Re-files every transaction of `id` under another category of the same kind, all or nothing. Amounts, dates and accounts don't change. */
  async moveTransactions(userId: string, id: string, input: MoveCategoryInput) {
    if (input.toCategoryId === id) throw unprocessable("same_category", "Choose a different category to transfer to");
    return this.db.transaction(async (tx) => {
      // lock both rows so neither category can be deleted while its records move
      const found = await tx.select().from(categories)
        .where(and(inArray(categories.id, [id, input.toCategoryId]), eq(categories.userId, userId), isNull(categories.deletedAt)))
        .orderBy(asc(categories.id)).for("update");
      const from = found.find((c) => c.id === id);
      const to = found.find((c) => c.id === input.toCategoryId);
      if (!from) throw notFound("Category");
      if (!to) throw unprocessable("invalid_category", "Category not found");
      if (from.kind !== to.kind) throw unprocessable("category_kind_mismatch", `Cannot transfer ${from.kind} records to an ${to.kind} category`);
      const res = await tx.update(transactions)
        .set({ categoryId: to.id, updatedAt: new Date(), version: sql`${transactions.version} + 1` })
        .where(and(eq(transactions.userId, userId), eq(transactions.categoryId, from.id), isNull(transactions.deletedAt)));
      return { fromCategoryId: from.id, toCategoryId: to.id, moved: res.rowCount ?? 0 };
    });
  }

  async remove(userId: string, id: string) {
    const [row] = await this.db
      .update(categories)
      .set({ deletedAt: new Date() })
      .where(and(eq(categories.id, id), eq(categories.userId, userId), isNull(categories.deletedAt)))
      .returning({ id: categories.id });
    if (!row) throw notFound("Category");
  }
}
