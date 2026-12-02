import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { z } from 'zod';

const planSchema = z.object({
  userId: z.string().trim().min(1),
  date: z.iso.date(),
  slot: z.enum(['breakfast', 'lunch', 'dinner', 'snack']),
  meal: z.string().trim().min(1).max(255),
  image: z.string().max(500).nullish(),
  calories: z.coerce.number().int().nonnegative(),
  cost: z.coerce.number().nonnegative(),
  ingredients: z.array(z.string().max(255)).max(100)
});

function validateMonth(year, month) {
  if (!Number.isInteger(year) || year < 1900 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) {
    throw ApiError.badRequest('Tháng hoặc năm không hợp lệ');
  }
}

export const MealPlanService = {
  async getMonthPlans({ year, month, userId } = {}) {
    validateMonth(year, month);
    const monthStr = String(month).padStart(2, '0');
    const prefix = `${year}-${monthStr}`;

    const where = {
      date: { startsWith: prefix },
    };

    where.userId = userId || null;

    const plans = await prisma.mealPlan.findMany({
      where,
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    });

    // Group by date -> slot
    const grouped = {};
    for (const p of plans) {
      if (!grouped[p.date]) {
        grouped[p.date] = {};
      }
      grouped[p.date][p.slot] = {
        id: p.id,
        meal: p.meal,
        image: p.image || null,
        calories: p.calories,
        cost: p.cost,
        ingredients: Array.isArray(p.ingredients) ? p.ingredients : [],
      };
    }

    return grouped;
  },

  async savePlanSlot({ userId, date, slot, meal, image, calories = 0, cost = 0, ingredients = [] }, tx = prisma) {
    if (!userId) throw ApiError.unauthorized('Vui lòng đăng nhập để lưu lịch ăn');
    const parsed = planSchema.safeParse({ userId, date, slot, meal, image, calories, cost, ingredients });
    if (!parsed.success) {
      throw ApiError.badRequest('Dữ liệu bữa ăn không hợp lệ', parsed.error.issues);
    }
    ({ userId, date, slot, meal, image, calories, cost, ingredients } = parsed.data);
    const where = {
      date,
      slot,
      userId
    };

    const existing = await tx.mealPlan.findFirst({ where });

    if (existing) {
      return tx.mealPlan.update({
        where: { id: existing.id },
        data: {
          meal,
          image: image !== undefined ? image : existing.image,
          calories: Number(calories) || 0,
          cost: Number(cost) || 0,
          ingredients,
        },
      });
    }

    return tx.mealPlan.create({
      data: {
        userId: userId || null,
        date,
        slot,
        meal,
        image: image || null,
        calories: Number(calories) || 0,
        cost: Number(cost) || 0,
        ingredients,
      },
    });
  },

  /**
   * Áp dụng toàn bộ thực đơn nhiều ngày trong 1 transaction với khóa idempotency (proposalId, version)
   * và kiểm tra xung đột chính xác từng ô (date + slot).
   */
  async applyProposalBatch({
    userId,
    proposalId,
    version = 1,
    schedule = [],
    resolutions = {},
    replaceAll = false,
    keepAll = false,
    expectedConflictMeals = null
  }) {
    if (!userId) {
      throw ApiError.unauthorized('Vui lòng đăng nhập để áp dụng thực đơn vào Lịch ăn cá nhân');
    }
    if (!proposalId || !Array.isArray(schedule) || schedule.length === 0) {
      throw ApiError.badRequest('Thiếu bản nháp thực đơn hợp lệ để áp dụng');
    }

    return prisma.$transaction(async (tx) => {
      // 1. Idempotency check by (proposalId, version)
      const existingReceipt = await tx.mealPlanApplyReceipt.findUnique({
        where: {
          proposalId_version: { proposalId, version: Number(version) }
        }
      });
      if (existingReceipt) {
        return {
          status: 'APPLIED',
          idempotentReplay: true,
          receipt: {
            ...existingReceipt,
            affectedMonths: Array.isArray(existingReceipt.affectedMonths) ? existingReceipt.affectedMonths : []
          }
        };
      }

      // 2. Collect all dates & proposed slots
      const dates = schedule.map((d) => d.date).filter(Boolean);
      const existingRows = await tx.mealPlan.findMany({
        where: {
          userId,
          date: { in: dates }
        }
      });

      const existingMap = new Map();
      for (const row of existingRows) {
        existingMap.set(`${row.date}:${row.slot}`, row);
      }

      const conflicts = [];
      const operations = [];

      for (const dayEntry of schedule) {
        const date = dayEntry.date;
        if (!date || !dayEntry.slots) continue;

        for (const [slotKey, slotVal] of Object.entries(dayEntry.slots)) {
          if (!slotVal) continue;
          const cellKey = `${date}:${slotKey}`;
          const existing = existingMap.get(cellKey);
          const proposedMealName = slotVal.meal || slotVal.name;

          if (existing) {
            const explicitDecision = resolutions[cellKey];
            const decision = replaceAll ? 'REPLACE' : keepAll ? 'KEEP' : explicitDecision;

            // Detect stale conflict if calendar changed on another device after conflict check
            const snapshotChanged =
              expectedConflictMeals &&
              expectedConflictMeals[cellKey] !== undefined &&
              expectedConflictMeals[cellKey] !== existing.meal;

            if (!decision || snapshotChanged) {
              conflicts.push({
                cellKey,
                date,
                slot: slotKey,
                existingMeal: existing.meal,
                existingCost: existing.cost,
                proposedMeal: proposedMealName,
                proposedCost: Number(slotVal.cost || 0)
              });
            } else if (decision === 'KEEP') {
              operations.push({ action: 'KEEP', date, slot: slotKey });
            } else if (decision === 'REPLACE') {
              operations.push({ action: 'WRITE', date, slot: slotKey, slotVal, meal: proposedMealName });
            }
          } else {
            operations.push({ action: 'WRITE', date, slot: slotKey, slotVal, meal: proposedMealName });
          }
        }
      }

      // 3. If any unresolved or stale conflicts exist -> return conflicts without writing anything
      if (conflicts.length > 0) {
        return {
          status: 'CONFLICT',
          proposalId,
          version: Number(version),
          conflicts
        };
      }

      // 4. Write all permitted cells atomically using shared savePlanSlot
      let writtenCount = 0;
      let keptCount = 0;
      const monthSet = new Set();

      for (const op of operations) {
        monthSet.add(op.date.slice(0, 7));
        if (op.action === 'KEEP') {
          keptCount += 1;
        } else {
          await this.savePlanSlot(
            {
              userId,
              date: op.date,
              slot: op.slot,
              meal: op.meal,
              image: op.slotVal.image || null,
              calories: Number(op.slotVal.calories) || 0,
              cost: Number(op.slotVal.cost) || 0,
              ingredients: Array.isArray(op.slotVal.ingredients) ? op.slotVal.ingredients : []
            },
            tx
          );
          writtenCount += 1;
        }
      }

      const sortedDates = [...dates].sort();
      const startDate = sortedDates[0];
      const endDate = sortedDates[sortedDates.length - 1];
      const affectedMonths = [...monthSet].sort();

      const receipt = await tx.mealPlanApplyReceipt.create({
        data: {
          userId,
          proposalId,
          version: Number(version),
          startDate,
          endDate,
          writtenCount,
          keptCount,
          affectedMonths
        }
      });

      await tx.mealPlanProposal
        .updateMany({
          where: { id: proposalId },
          data: { status: 'APPLIED', receipt }
        })
        .catch(() => {});

      return {
        status: 'APPLIED',
        idempotentReplay: false,
        receipt: {
          ...receipt,
          affectedMonths
        }
      };
    });
  },

  async deletePlanSlot(id, userId) {
    if (!userId) throw ApiError.unauthorized('Vui lòng đăng nhập để xóa lịch ăn');
    const plan = await prisma.mealPlan.findUnique({ where: { id } });
    if (!plan) return null;

    if (plan.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền xóa bữa ăn này');
    }

    return prisma.mealPlan.delete({ where: { id } });
  },

  async getMonthSummary({ year, month, userId } = {}) {
    validateMonth(year, month);
    const monthStr = String(month).padStart(2, '0');
    const prefix = `${year}-${monthStr}`;

    const where = {
      date: { startsWith: prefix },
    };
    where.userId = userId || null;

    const plans = await prisma.mealPlan.findMany({ where });

    let totalCost = 0;
    let totalCalories = 0;
    const distinctDates = new Set();
    const allIngredients = new Set();

    for (const p of plans) {
      totalCost += Number(p.cost) || 0;
      totalCalories += Number(p.calories) || 0;
      distinctDates.add(p.date);
      if (Array.isArray(p.ingredients)) {
        p.ingredients.forEach((ing) => allIngredients.add(String(ing).trim()));
      }
    }

    return {
      totalCost,
      totalCalories,
      plannedDays: distinctDates.size,
      ingredientCount: allIngredients.size,
      shoppingList: Array.from(allIngredients),
    };
  },
};
