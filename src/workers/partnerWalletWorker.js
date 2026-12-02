import { prisma } from '../config/database.js';
import { AdminStatsService } from '../modules/admin/admin.service.js';
import { LedgerService } from '../modules/ledger/ledger.service.js';
import { FINANCE_TX_OPTIONS, lockPartnerWallet, ordersDueForWalletRelease } from '../modules/ledger/partnerWalletPolicy.js';

let timer;
let running = false;
let afterPartnerId;

async function tick() {
  if (running) return;
  running = true;
  try {
    if (!(await AdminStatsService.getEffectivePolicy()).partnerWalletAutomation) return;
    const now = new Date();
    const orders = await prisma.order.findMany({
      where: ordersDueForWalletRelease(now),
      orderBy: [{ walletReleaseCheckedAt: 'asc' }, { completedAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
      take: 40
    });

    for (const { id } of orders) {
      try {
        await LedgerService.releaseEligiblePartnerOrder(id, now);
      } catch (error) {
        console.error('[Partner wallet] Cannot release order', id, error.code || error.name);
      }
    }

    const partners = await prisma.partnerProfile.findMany({
      where: {
        ...(afterPartnerId ? { id: { gt: afterPartnerId } } : {}),
        wallet: { availableBalance: { gt: 0 } },
        receivable: { debtBalance: { gt: 0 } }
      },
      orderBy: { id: 'asc' }, select: { id: true }, take: 40
    });
    afterPartnerId = partners.length === 40 ? partners.at(-1).id : undefined;
    for (const { id } of partners) {
      try {
        await prisma.$transaction(async (tx) => {
          await lockPartnerWallet(tx, id);
          await LedgerService.offsetPartnerCodDebt(tx, id, `sweep_${id}_${Math.floor(now.getTime() / 60000)}`);
        }, FINANCE_TX_OPTIONS);
      } catch (error) {
        console.error('[Partner wallet] Cannot offset partner', id, error.code || error.name);
      }
    }
  } catch (error) {
    console.error('[Partner wallet] Worker unavailable:', error.code || error.name);
  } finally {
    running = false;
  }
}

export function startPartnerWalletWorker() {
  if (timer) return;
  timer = setInterval(() => void tick(), 60000);
  timer.unref();
  void tick();
}

export function stopPartnerWalletWorker() {
  clearInterval(timer);
  timer = undefined;
}
