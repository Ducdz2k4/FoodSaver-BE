import { Prisma } from '@prisma/client';

export const WALLET_RELEASE_DELAY_MS = 24 * 60 * 60 * 1000;
export const COD_OFFSET = 'COD_WALLET_OFFSET';
export const WALLET_RELEASE = 'RELEASE_PENDING_TO_AVAILABLE';
export const WALLET_RELEASE_ORDER_STATUSES = ['COMPLETED', 'DISPUTED'];
export const WALLET_RELEASE_PAYMENT_METHODS = ['SYSTEM_QR', 'ONLINE'];
export const OPEN_SAFETY_REPORT_STATUSES = ['OPEN', 'REVIEWING'];
export const OPEN_PAYOUTS = ['REQUESTED', 'PROCESSING', 'RECONCILING'];
export const FINANCE_TX_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

export function ordersDueForWalletRelease(asOf) {
  return {
    status: { in: WALLET_RELEASE_ORDER_STATUSES },
    paymentStatus: 'PAID',
    paymentMethod: { in: WALLET_RELEASE_PAYMENT_METHODS },
    completedAt: { lte: new Date(asOf.getTime() - WALLET_RELEASE_DELAY_MS) },
    walletReleasedAt: null
  };
}

export async function lockPartnerWallet(tx, partnerId) {
  await tx.$queryRaw`SELECT id FROM partner_profiles WHERE id = ${partnerId} FOR UPDATE`;
}

export function partnerAccountCodes(partnerId) {
  return {
    available: `partner_wallet:${partnerId}`,
    pending: `partner_pending:${partnerId}`,
    receivable: `partner_receivable:${partnerId}`
  };
}

export function compareWalletWithLedger(partner, accountsByCode) {
  const codes = partnerAccountCodes(partner.id);
  const available = new Prisma.Decimal(partner.wallet?.availableBalance ?? 0);
  const pending = new Prisma.Decimal(partner.wallet?.pendingBalance ?? 0);
  const debt = new Prisma.Decimal(partner.receivable?.debtBalance ?? 0);
  const walletMatches = available.gte(0) && available.eq(accountsByCode.get(codes.available) ?? 0);
  const pendingMatches = pending.gte(0) && pending.eq(accountsByCode.get(codes.pending) ?? 0);
  const debtMatches = debt.gte(0) && debt.eq(accountsByCode.get(codes.receivable) ?? 0);
  const offset = walletMatches && pendingMatches && debtMatches && available.gt(0) && debt.gt(0)
    ? Prisma.Decimal.min(available, debt) : new Prisma.Decimal(0);

  return { available, pending, debt, walletMatches, pendingMatches, debtMatches, offset, codes };
}

export async function readPartnerWallet(tx, partnerId) {
  const codes = partnerAccountCodes(partnerId);
  const [partner, accounts] = await Promise.all([
    tx.partnerProfile.findUniqueOrThrow({ where: { id: partnerId }, include: { wallet: true, receivable: true } }),
    tx.ledgerAccount.findMany({ where: { code: { in: Object.values(codes) } }, select: { code: true, balance: true } })
  ]);
  return { partner, ...compareWalletWithLedger(partner, new Map(accounts.map((a) => [a.code, a.balance]))) };
}
