const mongoose = require('mongoose');

const paymentTransactionSchema = new mongoose.Schema(
  {
    subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentSubscription', required: true },
    provider: { type: String, enum: ['HITPAY'], default: 'HITPAY' },
    hitpayPaymentRequestId: { type: String, default: '', index: true },
    referenceNumber: { type: String, required: true, unique: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'PHP' },
    status: { type: String, enum: ['PENDING', 'COMPLETED', 'FAILED'], default: 'PENDING', index: true },
    checkoutUrl: { type: String, default: '' },
    rawWebhookPayload: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('PaymentTransaction', paymentTransactionSchema);
