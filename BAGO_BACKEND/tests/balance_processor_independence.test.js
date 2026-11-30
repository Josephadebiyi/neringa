import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  configured: vi.fn(), initialize: vi.fn(), hold: vi.fn(), release: vi.fn(), queryOne: vi.fn(), record: vi.fn(),
}));
vi.mock('../services/flutterwaveService.js', () => ({
  isFlutterwaveConfigured: mocks.configured, initializePayment: mocks.initialize,
  verifyTransaction: vi.fn(), getBanks: vi.fn(), resolveAccount: vi.fn(), initiateTransfer: vi.fn(),
  initiateOrchestratedTransfer: vi.fn(), createTransferRecipient: vi.fn(), createTransferSender: vi.fn(), verifyWebhookSignature: vi.fn(),
}));
vi.mock('../services/checkoutFunding.js', () => ({ holdCheckoutFunding: mocks.hold, releaseCheckoutFunding: mocks.release }));
vi.mock('../lib/postgres/db.js', () => ({ query: vi.fn(), queryOne: mocks.queryOne, withTransaction: vi.fn() }));
vi.mock('../lib/postgres/flutterwavePayments.js', () => ({ recordPaymentInitiated: mocks.record, markPaymentVerified: vi.fn(), saveBeneficiary: vi.fn(), getActiveBeneficiary: vi.fn() }));
vi.mock('../lib/postgres/shipping.js', () => ({ rememberPackageCheckout: vi.fn() }));
vi.mock('../lib/postgres/trips.js', () => ({ listActiveAdminEmails: vi.fn() }));
vi.mock('../services/currencyConverter.js', () => ({ CurrencyService: { normalizeCurrency: c => c }, FLUTTERWAVE_COLLECTION_CURRENCIES: new Set(['NGN']), getFlutterwavePaymentCurrencyForCountry: () => 'NGN', convertCurrency: vi.fn() }));
vi.mock('../services/emailNotifications.js', () => ({ generateOtpEmailHtml: vi.fn(), sendWithdrawalAdminNotification: vi.fn(), sendWithdrawalSubmittedEmail: vi.fn() }));
vi.mock('../services/resendClient.js', () => ({ resend: null }));
vi.mock('../services/withdrawalSafety.js', () => ({ assertNoActiveWithdrawal: vi.fn() }));
vi.mock('../services/tripBookability.js', () => ({ tripBookingProblem: vi.fn(async () => null) }));
vi.mock('../controllers/CurrencyController.js', () => ({ buildShipmentCheckoutPreview: vi.fn(async () => ({ totalAmount: 3600, travelerId: 'traveler', senderCurrency: 'NGN', platformFee: 600 })) }));
const { initializeFlutterwavePayment } = await import('../controllers/FlutterwaveController.js');
function response() { return { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() }; }
const request = () => ({ user: { id: 'sender', email: 'sender@example.test' }, body: { amount: 3600, currency: 'NGN', tripId: 'trip', packageId: 'package', useWallet: true, useCredits: true } });
describe('balance checkout and processor failure', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.configured.mockReturnValue(false);
    mocks.queryOne.mockImplementation(async sql => sql.includes('from public.profiles') ? { country: 'NG', preferred_currency: 'NGN' } : { package_weight: 1 });
    mocks.release.mockResolvedValue(true);
  });
  it('books fully funded balance without an external processor', async () => {
    mocks.hold.mockResolvedValue({ id: 'hold', checkout_ref: 'ref', provider: 'bago_wallet', total_amount: 3600, credit_amount: 300, wallet_amount: 3300, charge_amount: 0 });
    const res = response(), next = vi.fn();
    await initializeFlutterwavePayment(request(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ fullyFunded: true, paymentProvider: 'bago_wallet' }));
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });
  it('returns held balances when an external charge is needed but provider is unavailable', async () => {
    mocks.hold.mockResolvedValue({ id: 'hold', checkout_ref: 'ref', provider: 'flutterwave', total_amount: 3600, credit_amount: 300, wallet_amount: 1000, charge_amount: 2300 });
    const res = response();
    await initializeFlutterwavePayment(request(), res, vi.fn());
    expect(mocks.release).toHaveBeenCalledWith('hold', 'processor_not_configured');
    expect(res.status).toHaveBeenCalledWith(503);
    expect(mocks.initialize).not.toHaveBeenCalled();
  });
  it('returns held balances when processor initialization fails', async () => {
    mocks.configured.mockReturnValue(true);
    mocks.hold.mockResolvedValue({ id: 'hold', checkout_ref: 'ref', provider: 'flutterwave', total_amount: 3600, credit_amount: 300, wallet_amount: 1000, charge_amount: 2300 });
    mocks.initialize.mockResolvedValue({ success: false, message: 'Provider unavailable' });
    const res = response();
    await initializeFlutterwavePayment(request(), res, vi.fn());
    expect(mocks.release).toHaveBeenCalledWith('hold', 'processor_init_failed');
    expect(res.status).toHaveBeenCalledWith(502);
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
