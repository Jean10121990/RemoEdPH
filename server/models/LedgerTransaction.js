const mongoose = require('mongoose');

/** Balance audit for a teacher withdrawal. Amounts are PHP. */
const ledgerTransactionSchema = new mongoose.Schema(
  {
    teacherId: { type: String, required: true, index: true },
    withdrawalId: { type: mongoose.Schema.Types.ObjectId, ref: 'WithdrawalRequest', default: null },
    type: { type: String, enum: ['RESERVE', 'FINALIZE', 'RELEASE'], required: true },
    amountPhp: { type: Number, required: true },
    note: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('LedgerTransaction', ledgerTransactionSchema, 'ledger_transactions');
