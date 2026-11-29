// Private helper. Capture persisted rows together so a payment cannot be paired
// with a schedule from a later Sheet save.
function getFinancialDependencySource() { return financialDependencySource_(); }
function financialDependencySource_() {
  return withPortalMutationLock_(function () {
    const rental = finalizedRentalFocusId_();
    if (!rental) throw Error('FINALIZED_RENTAL_REQUIRED');
    const tables = {plans:'Booking Plans', shares:'Payment Shares', schedule:'Payment Schedule', payments:'Payments'};
    const book = getSpreadsheet_();
    const snapshot = {finalizedRentalId:rental};
    Object.keys(tables).forEach(function (domain) {
      if (!book.getSheetByName(tables[domain])) throw Error('FINANCIAL_SOURCE_INCOMPLETE');
      snapshot[domain] = readSheet_(tables[domain]).filter(function (row) {
        return row['Cabin ID'] === rental;
      });
    });
    if (snapshot.plans.length !== 1) throw Error('SINGLE_BOOKING_PLAN_REQUIRED');
    snapshot.serverTime = new Date().toISOString();
    return snapshot;
  });
}
