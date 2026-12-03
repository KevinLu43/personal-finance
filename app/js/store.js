// The single app-wide state owner. Every screen reads from this and calls
// its methods to change anything — no screen talks to Db.js directly. This
// mirrors the reference project's "one provider" rule: state fragmented
// across many small stores is harder to keep consistent than one place that
// owns accounts + categories + labels + transactions together.

const { reactive } = Vue;

const state = reactive({
  ready: false,
  accounts: [],
  categories: [],
  labels: [],
  transactions: [],
  transactionLabels: [],
  investments: [],
  recurringTransactions: [],
  pledges: [],
  // TWD per 1 unit of each foreign currency, as a dated history — see
  // Models.rateOf. This default only matters before loadAll's migration
  // (or a fresh install) ever runs.
  rateHistory: { USD: [{ date: '2000-01-01', rate: 32 }], JPY: [{ date: '2000-01-01', rate: 0.21 }] },
});

async function loadAll() {
  const [accounts, categories, labels, transactions, transactionLabels, investments, recurringTransactions, pledges] = await Promise.all([
    Db.getAll('accounts'),
    Db.getAll('categories'),
    Db.getAll('labels'),
    Db.getAll('transactions'),
    Db.getAll('transactionLabels'),
    Db.getAll('investments'),
    Db.getAll('recurringTransactions'),
    Db.getAll('pledges'),
  ]);
  state.accounts = accounts;
  state.categories = categories;
  state.labels = labels;
  state.transactions = transactions;
  state.transactionLabels = transactionLabels;
  state.investments = investments;
  state.recurringTransactions = recurringTransactions;
  state.pledges = pledges;
  // rateHistory (current shape) wins if present; otherwise fall back to the
  // pre-history single-rate settings row and normalize it into one dated
  // entry per currency, then persist that so this migration runs once.
  const settingsRows = await Db.getAll('settings');
  const savedHistory = settingsRows.find((r) => r.id === 'rateHistory');
  const savedRates = settingsRows.find((r) => r.id === 'rates');
  if (savedHistory) {
    state.rateHistory = Models.normalizeRateHistory(savedHistory.values);
  } else if (savedRates) {
    // Db.put's structured clone chokes on state.rateHistory once it's
    // assigned (a Vue reactive proxy) — write the plain object first.
    const normalized = Models.normalizeRateHistory(savedRates.values);
    await Db.put('settings', { id: 'rateHistory', values: normalized });
    state.rateHistory = normalized;
  }
  await migrateLabelSortOrder();
  await migrateBrokerageCurrency();
  await migrateLoanTypes();
  await migrateInstallmentBilling();
  await repairInstallmentCounts();
  await purgeOrphanLoanRecords();
}

// Installment plans made while each period was booked on the card's 結帳日
// move to 繳款日 billing: the next period is now expected on the first 繳款日
// on or after its old date and is booked by the card payment that settles
// it. Periods already booked stay as they are. Marked `billing: 'payment'`, so
// this runs once per plan.
async function migrateInstallmentBilling() {
  for (let i = 0; i < state.recurringTransactions.length; i++) {
    const r = state.recurringTransactions[i];
    if (!r.installment || r.installment.billing === 'payment') continue;
    const card = state.accounts.find((a) => a.id === r.accountId);
    const updated = JSON.parse(JSON.stringify({ ...r, installment: { ...r.installment, billing: 'payment' } }));
    if (card && card.paymentDay >= 1 && !r.isArchived && r.remainingOccurrences > 0) {
      updated.nextDueDate = Models.nextDayOfMonth(r.nextDueDate, card.paymentDay, true);
      updated.anchorDay = card.paymentDay;
    }
    await Db.put('recurringTransactions', updated);
    state.recurringTransactions[i] = updated;
  }
}

// An earlier booking bug could move a plan on to its next period without
// its entry being written (when a taken-back period's record was still
// there, soft-deleted), so the plan counted a period as booked that no entry
// shows — the card then looked overpaid by it. A running plan counting more
// booked periods than it has entries steps back to expect the missing ones.
async function repairInstallmentCounts() {
  for (const r of state.recurringTransactions) {
    if (!r.installment || r.isArchived || r.remainingOccurrences == null) continue;
    const counted = Models.installmentIndex(r);
    const booked = state.transactions.filter((t) => !t.isDeleted && t.recurringId === r.id).length;
    const missing = counted - booked;
    if (missing <= 0) continue;
    await updateRecurring(r.id, {
      nextDueDate: Models.subtractMonthsClamped(r.nextDueDate, r.anchorDay, missing),
      remainingOccurrences: r.remainingOccurrences + missing,
    });
  }
}

// Loans deleted before deleteAccount learned to take a loan's records with it
// left them behind: installment payments and interest still tagged with a loan
// that no longer exists, plus the borrow transfer that kept inflating the
// receiving account. Any loan id found on a live transaction that matches no
// account is such a leftover, so those transactions — and the transfers that
// point at the same missing id — are soft-deleted here. Nothing can create new
// orphans any more, so this settles once and is then a no-op.
async function purgeOrphanLoanRecords() {
  const known = new Set(state.accounts.map((a) => a.id));
  const orphanIds = new Set();
  for (const t of state.transactions) {
    if (t.isDeleted) continue;
    for (const id of [t.loanId, t.loanRefId]) if (id && !known.has(id)) orphanIds.add(id);
  }
  if (orphanIds.size === 0) return;
  const doomed = state.transactions.filter(
    (t) => !t.isDeleted && [t.loanId, t.loanRefId, t.accountId, t.toAccountId].some((id) => id && orphanIds.has(id))
  );
  for (const t of doomed) await deleteTransaction(t.id);
}

// A brokerage account's currency follows its market (US = USD). Accounts
// created before currencies existed are all marked TWD, so a US one is
// corrected here; safe to run again since it only touches mismatches.
async function migrateBrokerageCurrency() {
  for (let i = 0; i < state.accounts.length; i++) {
    const a = state.accounts[i];
    if (a.kind !== 'brokerage') continue;
    const currency = Models.marketCurrency(a.market);
    if (a.currency === currency) continue;
    const updated = { ...a, currency };
    await Db.put('accounts', updated);
    state.accounts[i] = updated;
  }
}

// One-time upgrade for loans and pledges written before loan types and
// per-stock terms existed. A loan that already has pledges was a 質押 loan;
// any other was a plain one. A legacy pledge carried no amount, so it starts
// at 0 (the list flags it) and inherits the loan's old rate/maturity/extension
// cap for the operator to correct. Safe to run again: it only touches records
// that still lack the new fields.
async function migrateLoanTypes() {
  for (let i = 0; i < state.accounts.length; i++) {
    const a = state.accounts[i];
    if (a.kind !== 'loan' || a.loanType) continue;
    const updated = { ...a, loanType: state.pledges.some((p) => p.loanAccountId === a.id) ? 'pledge' : 'other' };
    await Db.put('accounts', updated);
    state.accounts[i] = updated;
  }
  for (let i = 0; i < state.pledges.length; i++) {
    const p = state.pledges[i];
    // == null: a sheet-backed store reads a missing cell back as null, not undefined.
    if (p.amount != null) continue;
    const loan = state.accounts.find((a) => a.id === p.loanAccountId);
    const updated = {
      ...p,
      amount: 0,
      rate: (loan && loan.loanRate) || 0,
      interestFrom: (loan && loan.loanInterestFrom) || p.date,
      maturity: (loan && loan.loanMaturity) || null,
      extensions: 0,
      maxExtensions: (loan && loan.loanMaxExtensions) || 0,
    };
    await Db.put('pledges', updated);
    state.pledges[i] = updated;
  }
}

// One-time upgrade for labels written before sortOrder existed (they sorted
// alphabetically then) — assigns each a sortOrder so the drag list has
// something to persist against, without disturbing labels that already have one.
async function migrateLabelSortOrder() {
  const toPersist = [];
  state.labels.forEach((l, i) => {
    if (l.sortOrder == null) {
      l.sortOrder = i;
      // Db.put clones for IndexedDB, which chokes on a reactive proxy —
      // spread into a plain object first, same as every other update here.
      toPersist.push({ ...l });
    }
  });
  await Promise.all(toPersist.map((l) => Db.put('labels', l)));
}

async function seedIfEmpty() {
  const count = await Db.countAll('categories');
  if (count > 0) return;
  let order = 0;
  for (const seed of Models.SEED_CATEGORIES) {
    await Db.put('categories', Models.newCategory({ ...seed, sortOrder: order++ }));
  }
}

// Books whatever has come due since the last time it ran: recurring rules and
// loan installments. Idempotent, so it is safe to call whenever the app comes
// back to the foreground — a phone PWA can stay open for days, and without
// this a payment due today wouldn't appear until the next cold start.
async function bookDueItems() {
  await generateDueRecurringTransactions();
  await generateDueLoanInstallments();
}

async function init() {
  await seedIfEmpty();
  await loadAll();
  await bookDueItems();
  state.ready = true;
}

// Re-reads everything after the storage layer pulled in another device's
// changes (Db.refresh), then books whatever has fallen due since.
async function reloadFromDb() {
  await loadAll();
  await bookDueItems();
}

// True when applying `fields` to `record` would change nothing. Every write is
// also a sync to Google, so a save with no edits (or a re-order that leaves rows
// where they were) must not be written: the update helpers below skip it.
// undefined and null count as the same "empty".
function isNoChange(record, fields) {
  return Object.keys(fields).every((k) => JSON.stringify(record[k] ?? null) === JSON.stringify(fields[k] ?? null));
}

// --- Accounts ---

async function addAccount(fields) {
  const account = Models.newAccount({ ...fields, sortOrder: state.accounts.length });
  await Db.put('accounts', account);
  state.accounts.push(account);
  return account;
}

async function updateAccount(id, fields) {
  const idx = state.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return;
  if (isNoChange(state.accounts[idx], fields)) return;
  const updated = { ...state.accounts[idx], ...fields, updatedAt: Models.nowIso() };
  await Db.put('accounts', updated);
  state.accounts[idx] = updated;
}

async function setAccountArchived(id, isArchived) {
  await updateAccount(id, { isArchived });
}

// One default for 記帳 (cash/bank/credit_card — everything the regular
// transaction and 固定支出 forms pick from) and, independently, one default
// for 交易 (brokerage — what the investment form picks from), since the two
// forms never draw from the same pool of accounts anyway. Only other
// accounts on the *same* side of that split get cleared, so marking a
// brokerage account default doesn't silently knock out the cash account
// default an operator already set for everyday spending, and vice versa.
async function setDefaultAccount(id) {
  const target = state.accounts.find((a) => a.id === id);
  if (!target || target.kind === 'loan') return; // a loan is never a default account
  const isBrokerage = target.kind === 'brokerage';
  await Promise.all(
    state.accounts
      .filter((a) => a.isDefault && a.id !== id && (a.kind === 'brokerage') === isBrokerage)
      .map((a) => updateAccount(a.id, { isDefault: false }))
  );
  await updateAccount(id, { isDefault: true });
}

// A real delete, unlike everything soft-deleted elsewhere in this file — the
// account row itself is gone. Transactions and investments that already
// referenced it keep their accountId as-is and fall back to "(已刪除帳戶)"
// wherever that's rendered, rather than being deleted or rewritten.
//
// A loan is the exception. Its records are not history of something that
// still exists: the borrow is a transfer *into* another account, so leaving
// it behind would keep that account's balance (and net worth) inflated by
// money owed to nothing, and its installments would go on counting as fixed
// spending under a nameless "貸款". So deleting a loan also removes everything
// booked on its behalf — see loanRelatedTransactions.
async function deleteAccount(id) {
  const doomed = state.accounts.find((a) => a.id === id);
  if (doomed && doomed.kind === 'loan') {
    for (const t of loanRelatedTransactions(id)) await deleteTransaction(t.id);
    // A pledge with no loan behind it locks shares for nothing either.
    for (const p of state.pledges.filter((x) => x.loanAccountId === id)) await Db.remove('pledges', p.id);
    state.pledges = state.pledges.filter((x) => x.loanAccountId !== id);
  }
  await Db.remove('accounts', id);
  const idx = state.accounts.findIndex((a) => a.id === id);
  if (idx !== -1) state.accounts.splice(idx, 1);
}

// Every live transaction that exists because of one loan: transfers into or
// out of it (borrowing, repaying principal, installment principal) and the
// interest booked for it, whether by installments or a pledged stock.
function loanRelatedTransactions(loanId) {
  return state.transactions.filter(
    (t) => !t.isDeleted && (t.accountId === loanId || t.toAccountId === loanId || t.loanId === loanId || t.loanRefId === loanId)
  );
}

// --- Loans (質押借款) ---
// Borrowing and repaying principal are ordinary transfers to/from the loan
// account; only interest needs anything special, and it is settled in one
// go — as an expense on the account chosen at that moment — when the loan is
// repaid or extended.

async function ensureInterestCategory() {
  const existing = state.categories.find((c) => c.kind === 'expense' && c.name === '利息');
  if (existing) return existing;
  return addCategory({ name: '利息', kind: 'expense', icon: '💸', color: '#9c6644' });
}

// The income category every cash dividend is filed under, created on first use
// (same idea as 利息 for loan interest) so it stays apart from 投資收益.
async function ensureDividendCategory() {
  const existing = state.categories.find((c) => c.kind === 'income' && c.name === Models.DIVIDEND_CATEGORY_NAME);
  if (existing) return existing;
  return addCategory({ name: Models.DIVIDEND_CATEGORY_NAME, kind: 'income', icon: '🪙', color: '#e9a23b' });
}

// A cash dividend as an income transaction: `amount` is what actually landed
// (gross less deductions), on the account that received it; the `dividend`
// block ties it to the holding for per-stock totals and yield.
function dividendTransactionFields(f, categoryId) {
  const name = typeof window.tickerName === 'function' ? window.tickerName(f.market, f.ticker) : '';
  return {
    date: f.date,
    type: 'income',
    amount: f.gross - f.deduction,
    accountId: f.receiveAccountId,
    categoryId,
    note: `${f.ticker}${name ? ' ' + name : ''} 配息`,
    dividend: {
      accountId: f.holdingAccountId,
      market: f.market,
      ticker: f.ticker,
      perShare: f.perShare,
      shares: f.shares,
      gross: f.gross,
      deduction: f.deduction,
    },
  };
}

async function addDividend(f) {
  const category = await ensureDividendCategory();
  return addTransaction(dividendTransactionFields(f, category.id));
}

async function updateDividend(id, f) {
  const category = await ensureDividendCategory();
  await updateTransaction(id, dividendTransactionFields(f, category.id));
}

// Books one interest payment as an expense on the chosen account. Shared by
// a whole loan's settlement and by a single pledged stock's, which differ
// only in how the amount is worked out and how the note names it.
async function bookInterest(label, interest, fromDate, toDate, payFromAccountId, { loanId, loanRefId, id } = {}) {
  if (interest <= 0) return;
  const category = await ensureInterestCategory();
  await addTransaction({
    id,
    date: toDate,
    type: 'expense',
    amount: interest,
    accountId: payFromAccountId,
    categoryId: category.id,
    note: `${label} 利息 ${fromDate} ~ ${toDate}`,
    loanId,
    loanRefId,
  });
}

// A loan that isn't 質押 is repaid in monthly installments. Each one that has
// come due (on or before today) is booked automatically: the principal as a
// transfer from the paying account into the loan, and the interest as an
// expense on that account — the same two ledger entries a hand-made repayment
// would be. The amounts are worked out from the loan's current balance and
// the installments still to go (Models.installmentBreakdown), so an extra
// repayment made by transfer just makes the following payments smaller.
async function generateLoanInstallments(loanId) {
  let loan = state.accounts.find((a) => a.id === loanId);
  if (!loan || loan.kind !== 'loan' || loan.loanType === 'pledge') return;
  if (!loan.loanInstallments || !loan.loanNextDue || !loan.loanPayFromAccountId) return;
  if (!state.accounts.some((a) => a.id === loan.loanPayFromAccountId)) return;
  const today = Models.localToday();
  const anchorDay = Number(loan.loanNextDue.slice(8, 10));
  let guard = 0;
  while (loan.loanPaidInstallments < loan.loanInstallments && loan.loanNextDue <= today && guard < 600) {
    const due = loan.loanNextDue;
    const balance = Models.accountBalance(loan, state.transactions.filter((t) => t.date <= due), []);
    if (balance <= 0) {
      // Nothing owed. Before any payment that just means the money hasn't been
      // borrowed yet, so leave the installments unspent rather than burn them
      // at zero; after payments it means the loan was paid off early, so the
      // remaining installments are done.
      if (loan.loanPaidInstallments > 0) await updateAccount(loan.id, { loanPaidInstallments: loan.loanInstallments });
      break;
    }
    const remaining = loan.loanInstallments - loan.loanPaidInstallments;
    const { interest, principal } = Models.installmentBreakdown(balance, loan.loanRate, remaining);
    const label = `${loan.name} 第 ${loan.loanPaidInstallments + 1}/${loan.loanInstallments} 期`;
    if (principal > 0) {
      await addTransaction({
        id: `loan:${loan.id}:${due}:principal`,
        date: due,
        type: 'transfer',
        amount: principal,
        accountId: loan.loanPayFromAccountId,
        toAccountId: loan.id,
        note: `${label} 本金`,
        loanId: loan.id,
        loanRefId: loan.id,
      });
    }
    await bookInterest(label, interest, due, due, loan.loanPayFromAccountId, { loanId: loan.id, loanRefId: loan.id, id: `loan:${loan.id}:${due}:interest` });
    await updateAccount(loan.id, {
      loanPaidInstallments: loan.loanPaidInstallments + 1,
      loanNextDue: Models.addMonthClamped(due, anchorDay),
    });
    loan = state.accounts.find((a) => a.id === loanId);
    guard++;
  }
}

async function generateDueLoanInstallments() {
  for (const a of state.accounts.filter((x) => x.kind === 'loan' && x.loanType !== 'pledge')) {
    await generateLoanInstallments(a.id);
  }
}

// Rewrites a ticker on every trade and pledge of one market — for trades
// recorded under a company name before codes were suggested. updatedAt is
// left alone on purpose: holdingsSummary orders same-day trades by it, so
// bumping it would silently reshuffle a buy and a sell dated the same day.
async function renameTicker(market, fromTicker, toTicker) {
  for (let i = 0; i < state.investments.length; i++) {
    const inv = state.investments[i];
    if (inv.market !== market || inv.ticker !== fromTicker) continue;
    const updated = { ...inv, ticker: toTicker };
    await Db.put('investments', updated);
    state.investments[i] = updated;
  }
  for (let i = 0; i < state.pledges.length; i++) {
    const p = state.pledges[i];
    if (p.market !== market || p.ticker !== fromTicker) continue;
    const updated = { ...p, ticker: toTicker };
    await Db.put('pledges', updated);
    state.pledges[i] = updated;
  }
}

// --- Pledges (shares locked as collateral against a loan) ---

// What a holding account can still pledge: what it holds of that ticker
// minus what it already has pledged (to any loan).
function freeQuantityInAccount(accountId, market, ticker) {
  return (
    Models.heldQuantityOf(state.investments, { market, ticker, accountId }) -
    Models.pledgedQuantityOf(state.pledges, { market, ticker, accountId })
  );
}

// Pledging a stock is also borrowing against it: the pledge records the
// amount, rate and maturity, and when an amount is given the money is booked
// as a transfer from the loan account into the chosen receiving account, so
// the loan's owed balance (accountBalance) stays the one source of truth.
async function addPledge(fields) {
  const account = state.accounts.find((a) => a.id === fields.accountId);
  if (!account || account.kind !== 'brokerage') return null;
  const market = account.market;
  if (Number(fields.quantity) <= 0 || Number(fields.quantity) > freeQuantityInAccount(account.id, market, fields.ticker) + 1e-9) return null;
  const pledge = Models.newPledge({ ...fields, market });
  await Db.put('pledges', pledge);
  state.pledges.push(pledge);
  if (pledge.amount > 0 && fields.receiveAccountId) {
    await addTransaction({
      date: pledge.date,
      type: 'transfer',
      amount: pledge.amount,
      accountId: pledge.loanAccountId,
      toAccountId: fields.receiveAccountId,
      note: `質押 ${pledge.ticker} 借款`,
    });
  }
  return pledge;
}

async function updatePledge(id, fields) {
  const idx = state.pledges.findIndex((p) => p.id === id);
  if (idx === -1) return;
  if (isNoChange(state.pledges[idx], fields)) return;
  const updated = { ...state.pledges[idx], ...fields, updatedAt: Models.nowIso() };
  await Db.put('pledges', updated);
  state.pledges[idx] = updated;
}

// Extending one pledged stock settles the interest at its old rate, then
// counts from the extension date at the newly entered rate.
async function extendPledge(id, { date, newMaturity, newRate, payFromAccountId }) {
  const p = state.pledges.find((x) => x.id === id);
  if (!p || p.isReleased || p.extensions >= p.maxExtensions) return;
  const loan = state.accounts.find((a) => a.id === p.loanAccountId);
  await bookInterest(`${loan ? loan.name : '質押借款'} ${p.ticker}`, Models.pledgeAccruedInterest(p, date), p.interestFrom, date, payFromAccountId, { loanRefId: p.loanAccountId });
  await updatePledge(id, { rate: newRate, maturity: newMaturity, extensions: p.extensions + 1, interestFrom: date });
}

// Repays some or all of what one pledged stock borrowed: interest first, then
// the principal as a transfer back into the loan. Paying it all off releases
// the stock (its shares become sellable again).
async function repayPledge(id, { date, amount, fromAccountId }) {
  const p = state.pledges.find((x) => x.id === id);
  if (!p || p.isReleased) return;
  const loan = state.accounts.find((a) => a.id === p.loanAccountId);
  const label = `${loan ? loan.name : '質押借款'} ${p.ticker}`;
  await bookInterest(label, Models.pledgeAccruedInterest(p, date), p.interestFrom, date, fromAccountId, { loanRefId: p.loanAccountId });
  const pay = Math.min(Number(amount) || 0, p.amount);
  if (pay > 0) {
    await addTransaction({ date, type: 'transfer', amount: pay, accountId: fromAccountId, toAccountId: p.loanAccountId, note: `${label} 還款` });
  }
  const remaining = p.amount - pay;
  await updatePledge(id, {
    amount: remaining,
    interestFrom: date,
    ...(remaining <= 0 ? { isReleased: true, releasedDate: date } : {}),
  });
}

async function releasePledge(id, date) {
  const idx = state.pledges.findIndex((p) => p.id === id);
  if (idx === -1) return;
  const updated = { ...state.pledges[idx], isReleased: true, releasedDate: date || Models.nowIso().slice(0, 10), updatedAt: Models.nowIso() };
  await Db.put('pledges', updated);
  state.pledges[idx] = updated;
}

// What the sell form may sell: everything this one account holds of that
// ticker, less what any active pledge (also on this account) has locked.
// Scoped to accountId — accounts don't share holdings, so a sell can only
// ever draw down what was bought through the same 證券交割 account.
// excludeInvestmentId is the trade being edited, so its own quantity isn't
// counted against itself.
function sellableQuantity(accountId, market, ticker, excludeInvestmentId) {
  return (
    Models.heldQuantityOf(state.investments, { market, ticker, accountId, excludeId: excludeInvestmentId }) -
    Models.pledgedQuantityOf(state.pledges, { market, ticker, accountId })
  );
}

function pledgedQuantity(accountId, market, ticker) {
  return Models.pledgedQuantityOf(state.pledges, { market, ticker, accountId });
}

// --- Categories ---

async function addCategory(fields) {
  const category = Models.newCategory({
    ...fields,
    sortOrder: state.categories.filter((c) => c.kind === fields.kind).length,
  });
  await Db.put('categories', category);
  state.categories.push(category);
  return category;
}

async function updateCategory(id, fields) {
  const idx = state.categories.findIndex((c) => c.id === id);
  if (idx === -1) return;
  if (isNoChange(state.categories[idx], fields)) return;
  const updated = { ...state.categories[idx], ...fields, updatedAt: Models.nowIso() };
  await Db.put('categories', updated);
  state.categories[idx] = updated;
}

async function setCategoryArchived(id, isArchived) {
  await updateCategory(id, { isArchived });
}

// A real delete — a transaction that already used this category keeps its
// categoryId as-is and reads as "(未分類)" wherever that's rendered, the
// same fallback an already-deleted account gets.
async function deleteCategory(id) {
  await Db.remove('categories', id);
  const idx = state.categories.findIndex((c) => c.id === id);
  if (idx !== -1) state.categories.splice(idx, 1);
}

// --- Labels (created on the fly while tagging a transaction) ---

async function findOrCreateLabel(name, color, icon) {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const existing = state.labels.find((l) => l.name === trimmed);
  if (existing) return existing;
  const label = Models.newLabel(trimmed, color, icon, state.labels.length);
  await Db.put('labels', label);
  state.labels.push(label);
  return label;
}

async function updateLabel(id, fields) {
  const idx = state.labels.findIndex((l) => l.id === id);
  if (idx === -1) return;
  if (isNoChange(state.labels[idx], fields)) return;
  const updated = { ...state.labels[idx], ...fields, updatedAt: Models.nowIso() };
  await Db.put('labels', updated);
  state.labels[idx] = updated;
}

async function setLabelArchived(id, isArchived) {
  await updateLabel(id, { isArchived });
}

// A real delete, plus its join rows — unlike a deleted account or category
// (kept as a dangling id that a lookup falls back to a placeholder for), a
// transaction's set of labels is a list it can just as well shrink by one,
// so the stale links are removed rather than left pointing at nothing.
async function deleteLabel(id) {
  await Db.remove('labels', id);
  const idx = state.labels.findIndex((l) => l.id === id);
  if (idx !== -1) state.labels.splice(idx, 1);

  const links = state.transactionLabels.filter((tl) => tl.labelId === id);
  for (const link of links) await Db.remove('transactionLabels', link.id);
  state.transactionLabels = state.transactionLabels.filter((tl) => tl.labelId !== id);
}

function activeLabels() {
  return state.labels.filter((l) => !l.isArchived).sort((a, b) => a.sortOrder - b.sortOrder);
}

// --- Transactions ---

async function addTransaction(fields, labelNames = []) {
  const transaction = Models.newTransaction(fields);
  await Db.put('transactions', transaction);
  // A caller-supplied id (auto-booking) can already be in memory — replace
  // rather than list the same transaction twice.
  const existingIdx = state.transactions.findIndex((t) => t.id === transaction.id);
  if (existingIdx !== -1) state.transactions[existingIdx] = transaction;
  else state.transactions.push(transaction);
  await setTransactionLabels(transaction.id, labelNames);
  return transaction;
}

async function updateTransaction(id, fields, labelNames = null) {
  const idx = state.transactions.findIndex((t) => t.id === id);
  if (idx === -1) return;
  // A plain copy of the stored record first: a dividend's nested `dividend`
  // block would otherwise reach Db.put as a Vue reactive proxy, which
  // IndexedDB's structured clone rejects (a shallow spread only unwraps the top level).
  const current = JSON.parse(JSON.stringify(state.transactions[idx]));
  if (!isNoChange(current, fields)) {
    const updated = { ...current, ...fields, updatedAt: Models.nowIso() };
    await Db.put('transactions', updated);
    state.transactions[idx] = updated;
  }
  if (labelNames !== null) await setTransactionLabels(id, labelNames);
}

async function deleteTransaction(id) {
  // A card payment takes back the installment periods it booked, so no
  // period is left booked by a payment that no longer exists. Only periods
  // that name it: one merely booked on the same card and day (periodsPaidBy's
  // guess for older records) may belong to no payment at all, and a stale
  // copy of a payment deleted on another device would take it with it.
  const linked = periodsPaidBy(id).filter((t) => t.paidBy === id);
  for (const period of linked) await unbookInstallmentPeriod(period);
  // Soft delete: the row stays (and stays valid for anything that already
  // referenced it) but disappears from every list and total.
  await updateTransaction(id, { isDeleted: true });
}

// Brings a transaction's label links to exactly `labelNames`, touching only the
// difference: links for labels still wanted are left alone, so saving an edit
// that didn't touch the labels writes none of them (this used to delete and
// re-add every link on every save).
async function setTransactionLabels(transactionId, labelNames) {
  const wanted = [];
  for (const name of labelNames) {
    const label = await findOrCreateLabel(name);
    if (label && !wanted.some((l) => l.id === label.id)) wanted.push(label);
  }
  const wantedIds = new Set(wanted.map((l) => l.id));
  const existingLinks = state.transactionLabels.filter((tl) => tl.transactionId === transactionId);
  const existingIds = new Set(existingLinks.map((tl) => tl.labelId));

  for (const link of existingLinks) {
    if (!wantedIds.has(link.labelId)) await Db.remove('transactionLabels', link.id);
  }
  state.transactionLabels = state.transactionLabels.filter(
    (tl) => tl.transactionId !== transactionId || wantedIds.has(tl.labelId)
  );

  for (const label of wanted) {
    if (existingIds.has(label.id)) continue;
    const link = { id: `${transactionId}:${label.id}`, transactionId, labelId: label.id };
    await Db.put('transactionLabels', link);
    state.transactionLabels.push(link);
  }
}

function labelsForTransaction(transactionId) {
  const labelIds = state.transactionLabels
    .filter((tl) => tl.transactionId === transactionId)
    .map((tl) => tl.labelId);
  return state.labels.filter((l) => labelIds.includes(l.id));
}

// --- Investments (buy/sell trades, TW or US market) ---

async function addInvestment(fields) {
  const investment = Models.newInvestment(fields);
  await Db.put('investments', investment);
  state.investments.push(investment);
  return investment;
}

async function updateInvestment(id, fields) {
  const idx = state.investments.findIndex((i) => i.id === id);
  if (idx === -1) return;
  if (isNoChange(state.investments[idx], fields)) return;
  const updated = { ...state.investments[idx], ...fields, updatedAt: Models.nowIso() };
  await Db.put('investments', updated);
  state.investments[idx] = updated;
}

async function deleteInvestment(id) {
  await updateInvestment(id, { isDeleted: true });
}

function dailyInvestmentTotals(yearMonth) {
  return Models.dailyInvestmentTotals(state.investments, yearMonth, state.rateHistory);
}

// --- Recurring transactions (monthly rent/subscriptions/salary/...) ---

async function addRecurring(fields) {
  const recurring = Models.newRecurring(fields);
  await Db.put('recurringTransactions', recurring);
  state.recurringTransactions.push(recurring);
  // If the chosen start date is already on or before today, generate that
  // occurrence right away rather than making the operator reload the app.
  await generateDueForOne(recurring);
  return recurring;
}

// A credit card purchase paid in installments: instead of one expense for the
// whole amount, a 固定收支 plan (本金平均攤還, see Models.installmentSchedule)
// whose periods are expected on the card's 繳款日 and booked by the card
// payments that settle them. Nothing is booked on the purchase day; the whole
// amount holds the card's limit until each period is. `rate` is a fraction.
// The plan keeps what was bought (`item`: the note, else the category's name)
// and when, for each period's note.
async function addInstallmentPurchase(fields, labelNames, count, rate) {
  const schedule = Models.installmentSchedule(fields.amount, count, rate);
  const card = state.accounts.find((a) => a.id === fields.accountId);
  const firstDueDate = Models.installmentFirstPayment(fields.date, card);
  const category = state.categories.find((c) => c.id === fields.categoryId);
  return addRecurring({
    type: 'expense',
    amount: schedule[0].amount,
    accountId: fields.accountId,
    toAccountId: null,
    categoryId: fields.categoryId,
    note: fields.note,
    labelNames: [...labelNames],
    anchorDay: Number(firstDueDate.slice(8, 10)),
    occurrenceCount: schedule.length,
    firstDueDate,
    installment: {
      total: fields.amount,
      count: schedule.length,
      rate,
      purchaseDate: fields.date,
      item: fields.note || (category ? category.name : ''),
      billing: 'payment',
      schedule,
    },
  });
}

// Installment periods past their 繳款日 that no card payment has booked yet.
function overdueInstallments() {
  return Models.overdueInstallments(state.recurringTransactions, Models.localToday());
}

// What a credit card can still take: its limit less what is owed now and the
// installment principal not billed yet. `available` is null without a limit.
function creditCardStatus(account) {
  if (!account || account.kind !== 'credit_card') return null;
  const owed = accountBalance(account);
  const unbilled = Models.unbilledInstallmentPrincipal(state.recurringTransactions, account.id);
  const limit = Number(account.creditLimit) || 0;
  return { limit, owed, unbilled, available: limit > 0 ? limit - owed - unbilled : null };
}

async function updateRecurring(id, fields) {
  const idx = state.recurringTransactions.findIndex((r) => r.id === id);
  if (idx === -1) return;
  if (isNoChange(state.recurringTransactions[idx], fields)) return;
  const updated = { ...state.recurringTransactions[idx], ...fields, updatedAt: Models.nowIso() };
  // Same for an installment plan's nested object and schedule array.
  if (updated.installment) updated.installment = JSON.parse(JSON.stringify(updated.installment));
  // recurringTransactions is the one store with an array field (labelNames)
  // directly on the record — spreading state.recurringTransactions[idx]
  // only shallow-copies it, so a call that doesn't itself override
  // labelNames (e.g. just bumping nextDueDate) would otherwise carry over
  // the reactive proxy array underneath, which Db.put's structured clone
  // can't handle. Re-flatten it every time, cheap and always correct.
  updated.labelNames = [...(updated.labelNames || [])];
  await Db.put('recurringTransactions', updated);
  state.recurringTransactions[idx] = updated;
}

async function setRecurringArchived(id, isArchived) {
  await updateRecurring(id, { isArchived });
  if (!isArchived) {
    // Catch up on whatever occurrences were missed while it was paused.
    const r = state.recurringTransactions.find((x) => x.id === id);
    if (r) await generateDueForOne(r);
  }
}

async function deleteRecurring(id) {
  await Db.remove('recurringTransactions', id);
  const idx = state.recurringTransactions.findIndex((r) => r.id === id);
  if (idx !== -1) state.recurringTransactions.splice(idx, 1);
}

// Books an installment plan's next period, dated `date` — what a card payment
// that settles that period does. The transaction takes the id of the period's
// scheduled 繳款日 and the plan moves on to the next period.
async function bookNextInstallmentNow(ruleId, date, paidBy = null) {
  const r = state.recurringTransactions.find((x) => x.id === ruleId);
  if (!r || !r.installment || r.isArchived || !(r.remainingOccurrences > 0)) return;
  // A period taken back earlier is still there, soft-deleted, and booking it
  // again replaces it (addTransaction swaps a record with the same id). A
  // live record on that id is another period booked under an older id
  // scheme, so this one gets its number added.
  let id = `rec:${r.id}:${r.nextDueDate}`;
  if (state.transactions.some((t) => t.id === id && !t.isDeleted)) id += `:${Models.installmentIndex(r) + 1}`;
  await addTransaction(
    {
      id,
      date,
      type: r.type,
      amount: Models.recurringAmountAt(r, 0),
      accountId: r.accountId,
      toAccountId: r.toAccountId,
      categoryId: r.categoryId,
      note: Models.installmentNote(r, Models.installmentIndex(r)),
      recurringId: r.id,
      paidBy,
    },
    r.labelNames || []
  );
  const remainingOccurrences = r.remainingOccurrences - 1;
  const fields = { nextDueDate: Models.addMonthClamped(r.nextDueDate, r.anchorDay), remainingOccurrences };
  if (remainingOccurrences === 0) fields.isArchived = true;
  await updateRecurring(r.id, fields);
}

// A plan's booked periods, latest first.
function bookedInstallmentPeriods(ruleId) {
  return state.transactions
    .filter((t) => !t.isDeleted && t.recurringId === ruleId)
    .sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : a.date < b.date ? 1 : -1));
}

// The installment period a plan booked last, when `periodTx` is it: only
// that one can be taken back, since the plan's schedule runs in order. Found
// by date rather than id, since periods booked on the old 結帳日 schedule
// carry ids of that schedule.
function isLatestInstallmentPeriod(periodTx) {
  const r = state.recurringTransactions.find((x) => x.id === periodTx.recurringId);
  if (!r || !r.installment) return false;
  const latest = bookedInstallmentPeriods(r.id)[0];
  return !!latest && latest.id === periodTx.id;
}

// Takes back an installment period a card payment booked: the period's entry
// goes, and its plan steps back to expect that period again (unarchived if it
// had finished). Only the plan's latest period can go — false otherwise.
async function unbookInstallmentPeriod(periodTx) {
  if (!isLatestInstallmentPeriod(periodTx)) return false;
  const r = state.recurringTransactions.find((x) => x.id === periodTx.recurringId);
  await updateTransaction(periodTx.id, { isDeleted: true });
  await updateRecurring(r.id, {
    nextDueDate: Models.subtractMonthsClamped(r.nextDueDate, r.anchorDay, 1),
    remainingOccurrences: (r.remainingOccurrences || 0) + 1,
    isArchived: false,
  });
  return true;
}

// The installment periods a card payment booked, latest first (the order
// they can be taken back in). Periods booked with a payment before paidBy
// existed name no payment; one booked on the payment's card on its date is
// taken as the payment's too.
function periodsPaidBy(paymentId) {
  const payment = state.transactions.find((t) => t.id === paymentId);
  const legacy = (t) => {
    if (t.paidBy || !payment || payment.type !== 'transfer' || t.date !== payment.date) return false;
    const r = state.recurringTransactions.find((x) => x.id === t.recurringId);
    return !!(r && r.installment && r.accountId === payment.toAccountId);
  };
  return state.transactions
    .filter((t) => !t.isDeleted && (t.paidBy === paymentId || legacy(t)))
    .sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : a.date < b.date ? 1 : -1));
}

// Generates every occurrence of one recurring rule that is due but hasn't
// been created yet, through the same addTransaction used everywhere else —
// a generated row is a normal transaction, editable/deletable on its own.
// It does carry a recurringId back to the rule (Models.newTransaction),
// purely for the ledger/年度總覽 chart to tell it apart from a hand-entered
// one — deleting the rule later still leaves the transaction untouched.
async function generateDueForOne(r) {
  // An installment plan's periods are booked by the card payment that settles
  // them (bookNextInstallmentNow), never on a date by themselves.
  if (r.isArchived || r.installment) return;
  const today = Models.localToday();
  const { dates, nextDueDate, remainingOccurrences } = Models.dueOccurrences(r, today);
  if (dates.length === 0) return;
  // An installment plan books each period's own amount (principal + interest)
  // and names the period in the note; an ordinary rule books its fixed amount.
  const firstIndex = Models.installmentIndex(r);
  for (const [i, date] of dates.entries()) {
    // Already booked (another device got there first): nothing to add.
    const id = `rec:${r.id}:${date}`;
    if (state.transactions.some((t) => t.id === id)) continue;
    await addTransaction(
      {
        id,
        date,
        type: r.type,
        amount: Models.recurringAmountAt(r, i),
        accountId: r.accountId,
        toAccountId: r.toAccountId,
        categoryId: r.categoryId,
        note: r.installment ? Models.installmentNote(r, firstIndex + i) : r.note,
        recurringId: r.id,
      },
      r.labelNames || []
    );
  }
  const fields = { nextDueDate, remainingOccurrences };
  // Ran out of occurrences — archive it so it reads as done rather than
  // sitting in the active list forever generating nothing.
  if (remainingOccurrences === 0) fields.isArchived = true;
  await updateRecurring(r.id, fields);
}

async function generateDueRecurringTransactions() {
  for (const r of state.recurringTransactions) {
    await generateDueForOne(r);
  }
}

// --- Derived views ---

function activeAccounts() {
  return state.accounts.filter((a) => !a.isArchived).sort((a, b) => a.sortOrder - b.sortOrder);
}

function activeCategories(kind) {
  return state.categories
    .filter((c) => !c.isArchived && c.kind === kind)
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

// --- Currencies ---

// Adds (or, for the same effectiveDate, replaces) one dated rate entry —
// never overwrites the currency's whole history, so every date before
// effectiveDate keeps reading whatever rate was actually in effect then.
async function setExchangeRate(code, rate, effectiveDate) {
  const value = Number(rate);
  if (!(value > 0) || !Models.CURRENCIES[code] || code === 'TWD') return;
  const date = effectiveDate || Models.localToday();
  // A plain deep clone first — once assigned, state.rateHistory's per-currency
  // arrays (and the {date, rate} objects inside them) are Vue reactive
  // proxies, and Db.put's structured clone (IndexedDB) can't handle those.
  const next = JSON.parse(JSON.stringify(state.rateHistory));
  const entries = next[code] || (next[code] = []);
  const idx = entries.findIndex((e) => e.date === date);
  if (idx !== -1 && entries[idx].rate === value) return; // already exactly this
  if (idx !== -1) entries[idx] = { date, rate: value };
  else entries.push({ date, rate: value });
  entries.sort((a, b) => (a.date < b.date ? -1 : 1));
  await Db.put('settings', { id: 'rateHistory', values: next });
  state.rateHistory = next;
}

// The state's transactions with every amount in TWD (see
// Models.toBaseTransactions) — what any total spanning accounts must read.
function baseTransactionList() {
  return Models.toBaseTransactions(state.transactions, state.accounts, state.rateHistory);
}

// One transaction's amount in TWD, for summing rows that stay in their own
// currency for display.
function baseAmountOf(t) {
  const account = state.accounts.find((a) => a.id === t.accountId);
  return t.amount * Models.rateOf(account && account.currency, state.rateHistory, t.date);
}

function currencyOfAccount(accountId) {
  const account = state.accounts.find((a) => a.id === accountId);
  return (account && account.currency) || 'TWD';
}

function accountBalance(account) {
  return Models.accountBalance(account, state.transactions, state.investments);
}

function pledgeAccruedInterest(pledge, asOfDate) {
  return Models.pledgeAccruedInterest(pledge, asOfDate);
}

function accountHoldingsCost(account) {
  return Models.accountHoldingsCost(account, state.investments);
}

function monthlySummary(yearMonth) {
  return Models.monthlySummary(baseTransactionList(), state.categories, yearMonth);
}

function yearlySummary(year) {
  return Models.yearlySummary(baseTransactionList(), state.categories, year);
}

function monthlyTrend(endYearMonth, monthCount) {
  return Models.monthlyTrend(baseTransactionList(), endYearMonth, monthCount);
}

function netWorthTrend(endYearMonth, monthCount) {
  return Models.netWorthTrend(state.accounts, state.transactions, state.investments, endYearMonth, monthCount, state.rateHistory);
}

function monthlyFixedExpense(year) {
  return Models.monthlyFixedExpense(baseTransactionList(), year);
}

function dailyExpense(yearMonth) {
  return Models.dailyExpense(baseTransactionList(), yearMonth);
}

function dailyTotals(yearMonth) {
  return Models.dailyTotals(baseTransactionList(), yearMonth);
}

function exportBackupData() {
  return Models.buildBackup({ ...state, rateHistory: { ...state.rateHistory } });
}

// The destructive counterpart to exportBackupData: wipes every table and
// replaces it with a parsed backup's data, then reloads state from what was
// just written. The caller (accounts.js) is responsible for validating the
// file (Models.validateBackup) and confirming with the operator first —
// this just does the swap. loadAll()'s own migrations run again afterward,
// so restoring an older backup (missing a field added since) still
// backfills the same way loading one from disk always has.
async function restoreFromBackup(backup) {
  const data = backup.data;
  const rateHistory = Models.normalizeRateHistory(data.exchangeRates);
  const tableStores = ['accounts', 'categories', 'labels', 'transactions', 'transactionLabels', 'investments', 'recurringTransactions', 'pledges'];
  for (const storeName of tableStores) await Db.clear(storeName);
  await Db.clear('settings');
  for (const storeName of tableStores) {
    const rows = Array.isArray(data[storeName]) ? data[storeName] : [];
    if (rows.length) await Db.putAll(storeName, rows);
  }
  await Db.put('settings', { id: 'rateHistory', values: rateHistory });
  await loadAll();
}

window.Store = {
  state,
  init,
  reloadFromDb,
  exportBackupData,
  restoreFromBackup,
  addAccount,
  updateAccount,
  setAccountArchived,
  setDefaultAccount,
  deleteAccount,
  addCategory,
  updateCategory,
  setCategoryArchived,
  deleteCategory,
  findOrCreateLabel,
  updateLabel,
  setLabelArchived,
  deleteLabel,
  activeLabels,
  addTransaction,
  updateTransaction,
  deleteTransaction,
  addDividend,
  updateDividend,
  labelsForTransaction,
  activeAccounts,
  activeCategories,
  accountBalance,
  setExchangeRate,
  baseTransactionList,
  baseAmountOf,
  currencyOfAccount,
  accountHoldingsCost,
  generateLoanInstallments,
  loanRelatedTransactions,
  bookDueItems,
  renameTicker,
  freeQuantityInAccount,
  addPledge,
  updatePledge,
  extendPledge,
  repayPledge,
  pledgeAccruedInterest,
  releasePledge,
  sellableQuantity,
  pledgedQuantity,
  monthlySummary,
  yearlySummary,
  monthlyTrend,
  netWorthTrend,
  monthlyFixedExpense,
  dailyTotals,
  dailyExpense,
  addInvestment,
  updateInvestment,
  deleteInvestment,
  dailyInvestmentTotals,
  addRecurring,
  addInstallmentPurchase,
  bookNextInstallmentNow,
  unbookInstallmentPeriod,
  isLatestInstallmentPeriod,
  periodsPaidBy,
  bookedInstallmentPeriods,
  overdueInstallments,
  creditCardStatus,
  updateRecurring,
  setRecurringArchived,
  deleteRecurring,
};
