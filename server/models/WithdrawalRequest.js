const mongoose = require('mongoose');

const withdrawalRequestSchema = new mongoose.Schema(
  {
    teacherId: { type: String, required: true, index: true },
    teacherMongoId: { type: mongoose.Schema.Types.ObjectId, ref: 'Teacher', default: null },
    paymentHistoryIds: [{ type: mongoose.Schema.Types.ObjectId }],
    grossPhpAmount: { type: Number, required: true, min: 0 },
    methodType: { type: String, enum: ['MARIBANK', 'WISE'], required: true },
    targetCurrency: { type: String, default: 'PHP' },
    quotedExchangeRate: { type: Number, default: null },
    quotedFeePhp: { type: Number, default: 0 },
    estimatedNetTargetAmount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: [
        'PENDING_ADMIN_APPROVAL',
        'APPROVED_READY_FOR_RELEASE',
        'PROCESSING',
        'PAID',
        'REJECTED',
      ],
      default: 'PENDING_ADMIN_APPROVAL',
      index: true,
    },
    releaseWindowNote: { type: String, default: '' },
    adminRemarks: { type: String, default: '' },
    reviewedBy: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
    wiseQuoteId: { type: String, default: '' },
    wiseTransferId: { type: String, default: '' },
    payoutSummary: { type: String, default: '' },
  },
  { timestamps: true }
);

withdrawalRequestSchema.index({ teacherId: 1, createdAt: -1 });
withdrawalRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('WithdrawalRequest', withdrawalRequestSchema, 'withdrawal_requests');
