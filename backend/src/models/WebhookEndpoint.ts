import mongoose from 'mongoose';

/**
 * Outbound notification endpoint. The HMAC secret is stored encrypted with the
 * same vault key as credentials; `GET` responses never include it.
 */
const WebhookEndpointSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    url: { type: String, required: true, maxlength: 2000 },
    secret: { type: mongoose.Schema.Types.Mixed, required: true },
    events: { type: [String], default: [] },
    enabled: { type: Boolean, default: true },
    description: { type: String, default: '', maxlength: 300 },
    lastDeliveryAt: { type: Date, default: null },
    lastDeliveryEvent: { type: String, default: '' },
    lastDeliveryStatus: { type: Number, default: null },
    lastDeliveryOk: { type: Boolean, default: null },
    lastError: { type: String, default: '' },
    failureCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);

WebhookEndpointSchema.index({ owner: 1, createdAt: -1 });

WebhookEndpointSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.secret;
    return ret;
  },
});

export default mongoose.model('WebhookEndpoint', WebhookEndpointSchema);
