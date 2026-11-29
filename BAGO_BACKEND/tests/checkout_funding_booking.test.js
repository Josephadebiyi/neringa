// Booking with credits / wallet across Flutterwave, Stripe and wallet-only,
// at the controller level (database and processors mocked).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  locks: 0,
  findProfileById: vi.fn(),
  getPackageById: vi.fn(),
  getTripById: vi.fn(),
  createShipmentRequestRecord: vi.fn(),
  getShipmentRequestById: vi.fn(),
  holdEscrowForPaidRequest: vi.fn(),
  verifyFlutterwave: vi.fn(),
  verifyStripe: vi.fn(),
  findFundingForBooking: vi.fn(),
  consumeCheckoutFunding: vi.fn(),
  queryOne: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../services/emailNotifications.js', () => ({
  sendNewRequestToTravelerEmail: vi.fn(), sendReceiverShipmentAcceptedEmail: vi.fn(),
  sendReceiverShippingStartedEmail: vi.fn(), sendShippingStatusEmail: vi.fn(),
  sendHandoverPINEmail: vi.fn(), sendShipmentLabelEmail: vi.fn(),
}));
vi.mock('../services/pdfGenerator.js', () => ({ generateShippingLabelPDF: vi.fn() }));
vi.mock('../services/pushNotificationService.js', () => ({ sendPushNotification: vi.fn() }));
vi.mock('../lib/postgres/shipping.js', () => ({
  confirmShipmentReceived: vi.fn(), redeemHandoverToken: vi.fn(), createNotification: vi.fn(),
  createShipmentRequestRecord: m.createShipmentRequestRecord, getPackageById: m.getPackageById,
  getPublicTrackingByNumber: vi.fn(), getShipmentRequestById: m.getShipmentRequestById, getTripById: m.getTripById,
  listCompletedRequestsByUser: vi.fn(), listDisputedRequests: vi.fn(), listNotificationsForUser: vi.fn(),
  listRecentOrdersForUser: vi.fn(), listIncomingRequestsForTraveler: vi.fn(), listRequestsForTrip: vi.fn(),
  listRequestsForUser: vi.fn(), markAllNotificationsRead: vi.fn(), markNotificationRead: vi.fn(),
  raiseShipmentDispute: vi.fn(), updateDisputeStatus: vi.fn(), updatePaymentInfo: vi.fn(),
  updateRequestImage: vi.fn(), updateShipmentDates: vi.fn(), updateShipmentRequestStatus: vi.fn(),
  updateTravelerProof: vi.fn(), savePackageInspection: vi.fn(),
}));
vi.mock('../lib/postgres/accounts.js', () => ({ holdEscrowForPaidRequest: m.holdEscrowForPaidRequest }));
vi.mock('../lib/postgres/db.js', () => ({
  query: m.query, queryOne: m.queryOne,
  // Run the work for real so the Stripe / wallet locked paths are exercised.
  withTransaction: async (work) => { m.locks += 1; return work({ query: vi.fn() }); },
}));
vi.mock('../lib/postgres/tripCapacity.js', () => ({ buildTripCapacitySnapshot: vi.fn(), syncTripCapacity: vi.fn() }));
vi.mock('../controllers/FlutterwaveController.js', () => ({ verifyFlutterwaveTransactionServerSide: m.verifyFlutterwave }));
vi.mock('../controllers/StripeController.js', () => ({
  isStripeCheckoutEnabled: () => true, verifyStripePaymentIntentServerSide: m.verifyStripe,
}));
vi.mock('../services/shipmentRefundService.js', () => ({ refundPaidShipmentRequest: vi.fn() }));
vi.mock('../services/currencyConverter.js', () => ({ convertCurrency: vi.fn() }));
vi.mock('../controllers/AdminControllers/setting.js', () => ({ getAppSettings: vi.fn().mockResolvedValue({}) }));
vi.mock('../controllers/SenderOnboardingController.js', () => ({
  checkTermsAccepted: vi.fn().mockResolvedValue(true), getItemCategoryBySlug: vi.fn(),
}));
vi.mock('../lib/postgres/profiles.js', () => ({ findProfileById: m.findProfileById }));
vi.mock('../lib/postgres/audit.js', () => ({ createAuditLog: vi.fn() }));
vi.mock('../lib/postgres/operationalRecords.js', () => ({ recordOperationalEvent: vi.fn() }));
vi.mock('../services/myCoverService.js', () => ({ purchaseMyCoverPolicy: vi.fn() }));
vi.mock('../services/myCoverPricing.js', () => ({ getRouteProtectionFee: vi.fn().mockResolvedValue({ amount: 0 }) }));
vi.mock('../services/rewardsEngine.js', () => ({ onShipmentCompleted: vi.fn() }));
vi.mock('../services/checkoutFunding.js', () => ({
  findFundingForBooking: m.findFundingForBooking, consumeCheckoutFunding: m.consumeCheckoutFunding,
}));

const { RequestPackage } = await import('../controllers/postgresRequestController.js');

// Server quote stored on the funding row: partner price 3,000, fee 600, total 3,600 NGN.
const QUOTE = {
  travelerPayout: 3000, platformFee: 600, processingFee: 0, fxBuffer: 0, shippingAmount: 3600,
  bagoNetRevenue: 600, insuranceAmount: 0, totalAmount: 3600, senderCurrency: 'NGN',
};
const funding = (over = {}) => ({
  id: 'fund-1', checkout_ref: 'BAGO-PAY-1', status: 'held', total_amount: '3600.00', credit_amount: '300.00',
  wallet_amount: '1000.00', charge_amount: '2300.00', provider: 'flutterwave', quote: QUOTE, ...over,
});

function mockRes() {
  const res = { _code: 200, _body: null };
  res.status = (code) => { res._code = code; return res; };
  res.json = (body) => { res._body = body; return res; };
  return res;
}

// The client sends made-up breakdown numbers: the server quote must win.
const body = (over = {}) => ({
  travelerId: 'trav-1', packageId: 'pkg-1', tripId: 'trip-1', amount: 3600, currency: 'NGN', termsAccepted: true,
  travelerPayout: 1, platformCommission: 9999, ...over,
});
const book = async (over) => {
  const res = mockRes();
  await RequestPackage({ body: body(over), user: { id: 'sender-1' }, app: { get: () => null } }, res);
  return res;
};

describe('booking with credits / wallet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.findProfileById.mockImplementation(async (id) => (id === 'sender-1'
      ? { id, phoneVerified: true, kycStatus: 'approved' }
      : { id, accountType: 'individual' }));
    m.getPackageById.mockResolvedValue({ id: 'pkg-1', userId: 'sender-1' });
    m.getTripById.mockResolvedValue({ id: 'trip-1', userId: 'trav-1', fromCountry: 'NG', toCountry: 'GB' });
    m.queryOne.mockResolvedValue(null);
    m.query.mockResolvedValue({ rows: [] });
    m.createShipmentRequestRecord.mockResolvedValue({ id: 'req-1' });
    m.getShipmentRequestById.mockResolvedValue({ id: 'req-1', travelerId: 'trav-1' });
    m.holdEscrowForPaidRequest.mockResolvedValue({ id: 'req-1' });
    m.consumeCheckoutFunding.mockResolvedValue({ status: 'consumed' });
    m.locks = 0;
  });

  it('rejects any provider it cannot verify, before touching escrow', async () => {
    const res = await book({ paymentProvider: 'paystack', paymentReference: 'made-up' });
    expect(res._code).toBe(400);
    expect(res._body.code).toBe('UNSUPPORTED_PAYMENT_PROVIDER');
    expect(m.holdEscrowForPaidRequest).not.toHaveBeenCalled();
    expect(m.createShipmentRequestRecord).not.toHaveBeenCalled();
  });

  it('books a shipment paid fully by credits + wallet', async () => {
    m.findFundingForBooking.mockResolvedValue(funding({ provider: 'bago_wallet', credit_amount: '300.00', wallet_amount: '3300.00', charge_amount: '0.00' }));
    const res = await book({ paymentProvider: 'bago_wallet', paymentReference: 'BAGO-CHK-1' });
    expect(res._code).toBeLessThan(300);
    expect(res._body).toBeTruthy();
    const record = m.createShipmentRequestRecord.mock.calls[0][0];
    expect(record).toMatchObject({ amount: 3600, travelerPayout: 3000, platformCommission: 600 });
    expect(m.holdEscrowForPaidRequest).toHaveBeenCalledWith({ requestId: 'req-1', providerReference: 'BAGO-CHK-1', provider: 'bago_wallet' });
    expect(m.consumeCheckoutFunding).toHaveBeenCalledWith({ fundingId: 'fund-1', requestId: 'req-1' });
    expect(m.locks).toBeGreaterThan(0); // serialized against double taps
  });

  it('refuses a wallet-only booking whose checkout still needs a card charge', async () => {
    m.findFundingForBooking.mockResolvedValue(funding({ provider: 'bago_wallet' }));
    const res = await book({ paymentProvider: 'bago_wallet', paymentReference: 'BAGO-CHK-1' });
    expect(res._code).toBe(402);
    expect(m.holdEscrowForPaidRequest).not.toHaveBeenCalled();
  });

  it('refuses a released or unknown wallet checkout', async () => {
    m.findFundingForBooking.mockResolvedValue(null);
    expect((await book({ paymentProvider: 'bago_wallet', paymentReference: 'nope' }))._code).toBe(402);
    m.findFundingForBooking.mockResolvedValue(funding({ provider: 'bago_wallet', status: 'released', charge_amount: '0', wallet_amount: '3300' }));
    expect((await book({ paymentProvider: 'bago_wallet', paymentReference: 'BAGO-CHK-1' }))._code).toBe(402);
  });

  it('Flutterwave: card paid the remainder, booking is for the full total', async () => {
    m.verifyFlutterwave.mockResolvedValue({ success: true, data: { amount: 2300, currency: 'NGN', txRef: 'BAGO-PAY-1' } });
    m.findFundingForBooking.mockResolvedValue(funding());
    const res = await book({ paymentProvider: 'flutterwave', paymentReference: '987654' });
    expect(res._code).toBeLessThan(300);
    expect(res._body).toBeTruthy();
    expect(m.findFundingForBooking).toHaveBeenCalledWith(expect.objectContaining({ provider: 'flutterwave', providerReference: 'BAGO-PAY-1' }));
    expect(m.createShipmentRequestRecord.mock.calls[0][0]).toMatchObject({ amount: 3600, travelerPayout: 3000 });
    expect(m.consumeCheckoutFunding).toHaveBeenCalled();
  });

  it('Flutterwave: rejects a card payment smaller than the agreed remainder', async () => {
    m.verifyFlutterwave.mockResolvedValue({ success: true, data: { amount: 1000, currency: 'NGN', txRef: 'BAGO-PAY-1' } });
    m.findFundingForBooking.mockResolvedValue(funding());
    expect((await book({ paymentProvider: 'flutterwave', paymentReference: '987654' }))._code).toBe(402);
    expect(m.holdEscrowForPaidRequest).not.toHaveBeenCalled();
  });

  it('Flutterwave without credits/wallet behaves exactly as before', async () => {
    m.verifyFlutterwave.mockResolvedValue({ success: true, data: { amount: 2300, currency: 'NGN', txRef: 'BAGO-PAY-9' } });
    m.findFundingForBooking.mockResolvedValue(null);
    // 2,300 paid against a 3,600 booking with no funding -> rejected.
    expect((await book({ paymentProvider: 'flutterwave', paymentReference: '111' }))._code).toBe(402);
  });

  it('Stripe: the funded charge must match the checkout it was created for', async () => {
    m.verifyStripe.mockResolvedValue({ success: true, data: { amount: 2300, currency: 'NGN', quote: QUOTE, fundingRef: 'BAGO-PAY-1' } });
    m.findFundingForBooking.mockResolvedValue(funding({ provider: 'stripe' }));
    const res = await book({ paymentProvider: 'stripe', paymentReference: 'pi_1' });
    expect(res._code).toBeLessThan(300);
    expect(res._body).toBeTruthy();
    expect(res._body?.success).not.toBe(false);
    expect(m.createShipmentRequestRecord.mock.calls[0][0]).toMatchObject({ amount: 3600, travelerPayout: 3000 });
    expect(m.consumeCheckoutFunding).toHaveBeenCalled();

  });

  it('Stripe: rejects a funded charge that belongs to a different checkout', async () => {
    m.verifyStripe.mockResolvedValue({ success: true, data: { amount: 2300, currency: 'NGN', quote: QUOTE, fundingRef: 'OTHER' } });
    m.findFundingForBooking.mockResolvedValue(funding({ provider: 'stripe' }));
    expect((await book({ paymentProvider: 'stripe', paymentReference: 'pi_1' }))._code).toBe(402);
    expect(m.holdEscrowForPaidRequest).not.toHaveBeenCalled();
  });

  it('if linking the funding fails after escrow, reports pending so the app retries safely', async () => {
    m.verifyFlutterwave.mockResolvedValue({ success: true, data: { amount: 2300, currency: 'NGN', txRef: 'BAGO-PAY-1' } });
    m.findFundingForBooking.mockResolvedValue(funding());
    m.consumeCheckoutFunding.mockRejectedValue(new Error('db blip'));
    const res = await book({ paymentProvider: 'flutterwave', paymentReference: '987654' });
    expect(res._code).toBe(202);
    expect(res._body).toMatchObject({ success: true, paymentPending: true });
  });
});
