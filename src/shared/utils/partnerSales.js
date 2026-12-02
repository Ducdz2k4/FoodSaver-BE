export function blocksAllSales(partner) {
  return Boolean(partner?.isSuspended &&
    !['NEW_LISTINGS', 'CASH_ORDERS'].includes(partner.suspendedScope));
}

export function blocksCashOrders(partner) {
  return Boolean((partner?.isSuspended && partner.suspendedScope === 'CASH_ORDERS') ||
    (partner?.receivable && Number(partner.receivable.debtBalance) >= Number(partner.receivable.debtLimit)));
}

export function blocksNewListings(partner) {
  return blocksAllSales(partner) || Boolean(partner?.isSuspended && partner.suspendedScope === 'NEW_LISTINGS');
}

export function openPartnerSalesWhere({ cash = false } = {}) {
  return {
    verificationStatus: 'VERIFIED',
    isOpen: true,
    ...(cash ? { receivable: { isNot: { isSuspended: true } } } : {}),
    OR: [
      { isSuspended: false },
      { suspendedScope: { in: cash ? ['NEW_LISTINGS'] : ['NEW_LISTINGS', 'CASH_ORDERS'] } }
    ]
  };
}
