const mongoose = require('mongoose');

const globalSettingsSchema = new mongoose.Schema({
  globalRate: {
    type: Number,
    default: 100,
    required: true
  },
  updatedAt: {
    type: Date,
    default: Date.now
  },
  /** Student plan checkout. maribank_qr is the bank QR. hitpay is the card / GCash / Maya checkout. paymongo is a legacy stored value. */
  studentPaymentMethod: {
    type: String,
    enum: ['maribank_qr', 'paymongo', 'hitpay'],
    default: 'maribank_qr'
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('GlobalSettings', globalSettingsSchema); 