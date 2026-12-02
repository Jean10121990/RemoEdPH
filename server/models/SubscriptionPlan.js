const mongoose = require('mongoose');

const subscriptionPlanSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, trim: true, lowercase: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'PHP', uppercase: true, trim: true },
    billingInterval: { type: String, enum: ['MONTHLY', 'PACKAGE'], default: 'PACKAGE' },
    durationDays: { type: Number, required: true, min: 1 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('SubscriptionPlan', subscriptionPlanSchema);
