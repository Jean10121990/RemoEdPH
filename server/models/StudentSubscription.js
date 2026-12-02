const mongoose = require('mongoose');

const studentSubscriptionSchema = new mongoose.Schema(
  {
    studentId: { type: String, required: true, index: true },
    parentName: { type: String, default: '' },
    parentEmail: { type: String, default: '' },
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPlan', required: true },
    status: {
      type: String,
      enum: ['PENDING_PAYMENT', 'ACTIVE', 'EXPIRED', 'CANCELLED', 'FAILED'],
      default: 'PENDING_PAYMENT',
      index: true,
    },
    currentPeriodStart: { type: Date, default: null },
    currentPeriodEnd: { type: Date, default: null },
    lastPaymentRequestId: { type: String, default: '' },
    lastPaidAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('StudentSubscription', studentSubscriptionSchema);
