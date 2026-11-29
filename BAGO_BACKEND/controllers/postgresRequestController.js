import { listActiveAdminEmails } from '../lib/postgres/trips.js';
import { clientRequestStatus, forTravelerView, withClientStatus } from '../services/requestStatusCompat.js';
import { travelerEarningIn } from '../services/travelerEarnings.js';
import { getTravelerEarningForRequest } from '../lib/postgres/accounts.js';
import { reportIncident } from '../services/operationalIncidents.js';
import { getConversationById } from '../lib/postgres/messaging.js';
import { notifyTripOwnerByEmail } from '../services/tripRequestEmail.js';
import { sendReceiverShipmentAcceptedEmail, sendReceiverShippingStartedEmail, sendShippingStatusEmail, sendHandoverPINEmail, sendShipmentLabelEmail, sendNewPaidOrderAdminNotification, sendBookingConfirmedSenderEmail } from '../services/emailNotifications.js';
import { generateShippingLabelPDF } from '../services/pdfGenerator.js';
import { sendPushNotification } from '../services/pushNotificationService.js';
import {
  confirmShipmentReceived,
  redeemHandoverToken,
  createNotification,
  createShipmentRequestRecord,
  getPackageById,
  getPublicTrackingByNumber as getTrackingByNumber,
  getShipmentRequestById,
  getTripById,
  listCompletedRequestsByUser,
  listDisputedRequests,
  listNotificationsForUser,
  listRecentOrdersForUser,
  listIncomingRequestsForTraveler,
  listRequestsForTrip,
  listRequestsForUser,
  markAllNotificationsRead,
  markNotificationRead,
  raiseShipmentDispute,
  updateDisputeStatus,
  updatePaymentInfo,
  updateRequestImage,
  updateShipmentDates,
  updateShipmentRequestStatus,
  updateTravelerProof,
  savePackageInspection,
  setExternalTracking,
} from '../lib/postgres/shipping.js';
import { holdEscrowForPaidRequest } from '../lib/postgres/accounts.js';
import { query, queryOne, withTransaction } from '../lib/postgres/db.js';
import { buildTripCapacitySnapshot, syncTripCapacity } from '../lib/postgres/tripCapacity.js';
import { verifyFlutterwaveTransactionServerSide } from './FlutterwaveController.js';
import { isStripeCheckoutEnabled, verifyStripePaymentIntentServerSide } from './StripeController.js';
import { refundPaidShipmentRequest } from '../services/shipmentRefundService.js';
import { convertCurrency } from '../services/currencyConverter.js';
import { getAppSettings } from './AdminControllers/setting.js';
import { checkTermsAccepted, getItemCategoryBySlug } from './SenderOnboardingController.js';
import { findProfileById } from '../lib/postgres/profiles.js';
import { getBusinessRestrictionState } from '../services/businessRestrictionService.js';
import { createAuditLog } from '../lib/postgres/audit.js';
import { recordOperationalEvent } from '../lib/postgres/operationalRecords.js';
import { purchaseMyCoverPolicy } from '../services/myCoverService.js';
import { getRouteProtectionFee } from '../services/myCoverPricing.js';
import { onShipmentCompleted, onReferralActivity } from '../services/rewardsEngine.js';
import { consumeCheckoutFunding, findFundingForBooking } from '../services/checkoutFunding.js';

function buildTripRealtimePayload(trip) {
  if (!trip) return null;
  return {
    id: trip.id,
    tripId: trip.id,
    userId: trip.userId,
    status: trip.status,
    availableKg: trip.availableKg,
    remainingKg: trip.remainingKg ?? trip.availableKg,
    totalKg: trip.totalKg,
    soldKg: trip.soldKg,
    reservedKg: trip.reservedKg,
    activeShipmentCount: trip.activeShipmentCount ?? 0,
    grossSales: trip.grossSales ?? 0,
    travelerEarnings: trip.travelerEarnings ?? 0,
    bookingStatusSummary: trip.bookingStatusSummary,
    publicVisible: ['active', 'verified'].includes((trip.status || '').toLowerCase()) && Number(trip.availableKg || 0) > 0,
    updatedAt: trip.updatedAt,
  };
}

function emitTripUpdate(req, trip, participants = []) {
  const io = req.app.get('io');
  if (!io || !trip) return;
  const payload = buildTripRealtimePayload(trip);
  if (!payload) return;

  for (const participantId of participants.filter(Boolean)) {
    io.to(participantId.toString()).emit('trip_capacity_updated', payload);
  }

  io.emit('public_trip_updated', payload);
}

function parseBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === 'true' || normalized === 'yes' || normalized === '1';
}

function appendPaymentInfo(existing = {}, payment) {
  const previousPayments = Array.isArray(existing.payments)
    ? existing.payments
    : existing.requestId
      ? [{
          method: existing.method,
          gateway: existing.gateway,
          status: existing.status,
          requestId: existing.requestId,
          amount: existing.amount,
          currency: existing.currency,
          paidAt: existing.paidAt,
        }]
      : [];

  return {
    ...existing,
    method: payment.provider,
    gateway: payment.provider,
    status: 'paid',
    requestId: payment.reference,
    paidAt: new Date().toISOString(),
    payments: [
      ...previousPayments.filter((item) => item?.requestId !== payment.reference),
      {
        method: payment.provider,
        gateway: payment.provider,
        status: 'paid',
        requestId: payment.reference,
        amount: payment.amount,
        currency: payment.currency,
        packageId: payment.packageId,
        paidAt: new Date().toISOString(),
      },
    ],
  };
}

export async function mergePaidDuplicateRequest({
  requestId,
  senderId,
  incomingPackageId,
  additionalAmount,
  currency,
  paymentReference,
  paymentProvider,
  insurance,
  insuranceCost,
}) {
  const updatedRequestId = await withTransaction(async (client) => {
    const requestResult = await client.query(
      `
        select id, traveler_id, package_id, trip_id, payment_info, amount, currency, insurance, insurance_cost, tracking_number
        from public.shipment_requests
        where id = $1
          and sender_id = $2
          and status in ('pending', 'accepted')
          and fast_payout_released_at is null
        for update
      `,
      [requestId, senderId],
    );
    const request = requestResult.rows[0];
    if (!request) return null;

    const incomingPackageResult = await client.query(
      `select id, package_weight, declared_value from public.packages where id = $1 and user_id = $2`,
      [incomingPackageId, senderId],
    );
    const incomingPackage = incomingPackageResult.rows[0];
    if (!incomingPackage) {
      throw new Error('Package not found or not owned by sender');
    }

    const additionalKg = Number(incomingPackage.package_weight || 0);
    if (!Number.isFinite(additionalKg) || additionalKg <= 0) {
      throw new Error('Package weight must be greater than 0kg');
    }

    const tripSnapshot = await buildTripCapacitySnapshot(client, request.trip_id, { lockTrip: true });
    if (!tripSnapshot || additionalKg > tripSnapshot.availableKg) {
      throw new Error('This trip does not have enough space left');
    }

    const nextAmount = Number(request.amount || 0) + Number(additionalAmount || 0);
    const nextCurrency = currency || request.currency || 'USD';
    const paymentInfo = appendPaymentInfo(request.payment_info || {}, {
      provider: paymentProvider || 'flutterwave',
      reference: paymentReference,
      amount: Number(additionalAmount),
      currency: nextCurrency,
      packageId: incomingPackageId,
    });

    await client.query(
      `
        update public.packages
        set package_weight = package_weight + $2,
            declared_value = coalesce(declared_value, 0) + coalesce($3, 0),
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [request.package_id, additionalKg, incomingPackage.declared_value || 0],
    );

    await client.query(
      `
        update public.shipment_requests
        set amount = $2,
            currency = $3,
            insurance = $4,
            insurance_cost = $5,
            payment_info = $6,
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [
        request.id,
        nextAmount,
        nextCurrency,
        request.insurance || parseBooleanFlag(insurance),
        Number(request.insurance_cost || 0) + Number(insuranceCost || 0),
        paymentInfo,
      ],
    );

    const walletResult = await client.query(
      `select id, currency from public.wallet_accounts where user_id = $1 for update`,
      [request.traveler_id],
    );
    const wallet = walletResult.rows[0];
    if (wallet) {
      const requestCurrency = nextCurrency.toUpperCase();
      const walletCurrency = (wallet.currency || 'USD').toUpperCase();
      const rawAmount = Number(additionalAmount || 0);
      const escrowAmount = requestCurrency !== walletCurrency
        ? await convertCurrency(rawAmount, requestCurrency, walletCurrency)
        : rawAmount;

      await client.query(
        `update public.wallet_accounts set escrow_balance = escrow_balance + $2, updated_at = timezone('utc', now()) where user_id = $1`,
        [request.traveler_id, escrowAmount],
      );
      await client.query(
        `insert into public.wallet_transactions (wallet_id, user_id, request_id, trip_id, type, amount, currency, status, description, metadata)
         values ($1,$2,$3,$4,'escrow_hold',$5,$6,'completed',$7,$8)`,
        [
          wallet.id,
          request.traveler_id,
          request.id,
          request.trip_id,
          escrowAmount,
          walletCurrency,
          `Additional kg escrow hold for Request ${request.tracking_number || request.id}`,
          {
            providerReference: paymentReference,
            provider: paymentProvider || 'flutterwave',
            originalAmount: rawAmount,
            originalCurrency: requestCurrency,
            packageId: incomingPackageId,
            additionalKg,
          },
        ],
      );
    }

    await syncTripCapacity(client, request.trip_id);
    return request.id;
  });

  return updatedRequestId ? getShipmentRequestById(updatedRequestId) : null;
}

export async function applyPaidAdditionalKg({
  requestId,
  senderId,
  additionalKg,
  additionalAmount,
  quote,
  currency,
  paymentReference,
  paymentProvider,
}) {
  const updatedRequestId = await withTransaction(async (client) => {
    const requestResult = await client.query(
      `
        select id, traveler_id, package_id, trip_id, payment_info, amount, currency, tracking_number, status
        from public.shipment_requests
        where id = $1
          and sender_id = $2
          and fast_payout_released_at is null
        for update
      `,
      [requestId, senderId],
    );
    const request = requestResult.rows[0];
    if (!request) return null;

    const info = request.payment_info || {};
    if (info.requestId === paymentReference || (info.payments || []).some(p => p.requestId === paymentReference)) return request.id;
    if (!['pending', 'accepted', 'accepted_awaiting_inspection', 'inspection_in_progress', 'inspection_completed', 'approved_for_trip'].includes(request.status)) throw new Error('Additional weight can only be purchased before the trip starts.');
    if (!quote || Math.abs(Number(quote.totalAmount) - Number(additionalAmount)) > .011) throw new Error('Verified additional weight quote is required.');
    const claim = await client.query(`insert into public.payment_events (provider, event_type, provider_reference, request_id, payload)
      values ($1, 'payment_confirmed', $2, $3, $4) on conflict (provider, event_type, provider_reference) do nothing returning id`,
      [paymentProvider || 'flutterwave', paymentReference, request.id, {additionalKg}]);
    if (claim.rowCount === 0) throw new Error('This payment has already been used.');
    const parsedKg = Number(additionalKg || 0);
    if (!Number.isFinite(parsedKg) || parsedKg <= 0) {
      throw new Error('Additional kg must be greater than 0.');
    }

    const tripSnapshot = await buildTripCapacitySnapshot(client, request.trip_id, { lockTrip: true });
    if (!tripSnapshot || parsedKg > tripSnapshot.availableKg) {
      throw new Error('This trip does not have enough space left.');
    }

    const nextCurrency = String(currency || request.currency || 'USD').toUpperCase();
    const rawAmount = Number(additionalAmount || 0);
    const nextAmount = Number(request.amount || 0) + rawAmount;
    const paymentInfo = appendPaymentInfo(request.payment_info || {}, {
      provider: paymentProvider || 'flutterwave',
      reference: paymentReference,
      amount: rawAmount,
      currency: nextCurrency,
      additionalKg: parsedKg,
    });

    await client.query(
      `
        update public.packages
        set package_weight = coalesce(package_weight, 0) + $2,
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [request.package_id, parsedKg],
    );

    await client.query(
      `
        update public.shipment_requests
        set amount = $2,
            currency = $3,
            payment_info = $4,
            traveler_payout = coalesce(traveler_payout, 0) + $5,
            platform_commission = coalesce(platform_commission, 0) + $6,
            processing_fee = coalesce(processing_fee, 0) + $7,
            fx_buffer = coalesce(fx_buffer, 0) + $8,
            sender_shipping_fee = coalesce(sender_shipping_fee, 0) + $9,
            bago_net_revenue = coalesce(bago_net_revenue, 0) + $10,
            updated_at = timezone('utc', now())
        where id = $1
      `,
      [request.id, nextAmount, nextCurrency, paymentInfo, quote.travelerPayout, quote.platformFee, quote.processingFee, quote.fxBuffer, quote.shippingAmount, quote.bagoNetRevenue],
    );

    await recordOperationalEvent(client, {
      entityType: 'shipment_request',
      entityId: request.id,
      eventType: 'additional_kg_paid',
      status: request.status,
      previousStatus: request.status,
      actorUserId: senderId,
      senderId,
      travelerId: request.traveler_id,
      packageId: request.package_id,
      tripId: request.trip_id,
      amount: rawAmount,
      currency: nextCurrency,
      packageWeight: parsedKg,
      metadata: {
        paymentProvider: paymentProvider || 'flutterwave',
        paymentReference,
        previousAmount: request.amount,
        nextAmount,
        additionalKg: parsedKg,
      },
    });

    const walletResult = await client.query(
      `select id, currency from public.wallet_accounts where user_id = $1 for update`,
      [request.traveler_id],
    );
    const wallet = walletResult.rows[0];
    if (wallet && rawAmount > 0) {
      const walletCurrency = String(wallet.currency || 'USD').toUpperCase();
      // Extra kg paid minus Bago's fees, converted into the traveler's wallet currency.
      const { amount: escrowAmount } = await travelerEarningIn({
        amountPaid: rawAmount,
        fees: { platformCommission: quote.platformFee, processingFee: quote.processingFee, fxBuffer: quote.fxBuffer },
        paymentCurrency: nextCurrency,
        toCurrency: walletCurrency,
        convert: convertCurrency,
      });
      await client.query(
        `update public.wallet_accounts set escrow_balance = escrow_balance + $2, updated_at = timezone('utc', now()) where user_id = $1`,
        [request.traveler_id, escrowAmount],
      );
      await client.query(
        `insert into public.wallet_transactions (wallet_id, user_id, request_id, trip_id, type, amount, currency, status, description, metadata)
         values ($1,$2,$3,$4,'escrow_hold',$5,$6,'completed',$7,$8)`,
        [
          wallet.id,
          request.traveler_id,
          request.id,
          request.trip_id,
          escrowAmount,
          walletCurrency,
          `Additional kg escrow hold for Request ${request.tracking_number || request.id}`,
          {
            providerReference: paymentReference,
            provider: paymentProvider || 'flutterwave',
            originalAmount: rawAmount,
            originalCurrency: nextCurrency,
            additionalKg: parsedKg,
          },
        ],
      );
    }

    await syncTripCapacity(client, request.trip_id);
    return request.id;
  });

  return updatedRequestId ? getShipmentRequestById(updatedRequestId) : null;
}

async function notifyAdminsOfPaidOrder({ senderProfile, travelerProfile, tripDoc, amount, currency, provider, reference }) {
  const adminEmails = await listActiveAdminEmails();
  const fullName = (profile) => [profile?.firstName, profile?.lastName].filter(Boolean).join(' ').trim();
  await Promise.all(adminEmails.map((adminEmail) => sendNewPaidOrderAdminNotification(adminEmail, {
    senderName: fullName(senderProfile) || 'Sender',
    senderEmail: senderProfile?.email || '',
    travelerName: fullName(travelerProfile) || 'Traveler',
    route: [tripDoc?.fromLocation, tripDoc?.toLocation].filter(Boolean).join(' → '),
    amount, currency: String(currency || '').toUpperCase(), provider, reference,
  })));
}

// One lock per paid package (or per paid additional-weight payment), shared by
// the app, the website, provider webhooks and the recovery job, so a paid
// booking is only ever created once.
function paidBookingLockKey(body = {}) {
  return body.requestId
    ? `paid-addkg:${body.requestId}:${body.paymentReference}`
    : `paid-pkg:${body.packageId}`;
}

export async function RequestPackage(req, res) {
  const provider = String(req.body?.paymentProvider || 'flutterwave').toLowerCase();
  if (req.body?.paymentReference && ['stripe', 'flutterwave', 'bago_wallet'].includes(provider)) {
    return withTransaction(async client => {
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [paidBookingLockKey(req.body)]);
      return handlePackageRequest(req, res);
    });
  }
  return handlePackageRequest(req, res);
}

// Creates the booking for a payment the server has verified but nobody
// finalised (app closed, browser dismissed, redirect lost). Returns
// {status: 'created' | 'exists' | 'failed', code, result}.
export async function finalizePaidBooking(senderId, body) {
  return withTransaction(async client => {
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [paidBookingLockKey(body)]);
    if (!body.requestId) {
      const existing = await client.query(
        `select id from public.shipment_requests
         where sender_id = $1 and package_id = $2 and status::text not in ('cancelled', 'rejected')
         limit 1`,
        [senderId, body.packageId],
      );
      if (existing.rows.length) return { status: 'exists', requestId: existing.rows[0].id };
    }
    let code = 200;
    let result;
    const response = {
      status(value) { code = value; return this; },
      json(value) { result = value; return this; },
    };
    await handlePackageRequest({ user: { id: senderId }, app: { get: () => null }, headers: {}, ip: null, body: { ...body, termsAccepted: true } }, response);
    const created = code < 400 && result?.success !== false && result?.paymentPending !== true;
    return { status: created ? 'created' : 'failed', code, result };
  });
}

async function handlePackageRequest(req, res) {
  try {
    const {
      travelerId,
      packageId,
      tripId,
      insurance,
      insuranceCost,
      estimatedDeparture,
      estimatedArrival,
      amount,
      currency,
      image,
      termsAccepted,
      paymentReference,
      paymentProvider,
      paymentStatus,
      requestId,
      additionalKg,
      travelerPayout,
      platformCommission,
      processingFee,
      fxBuffer,
      senderShippingFee,
      bagoNetRevenue,
    } = req.body;

    if (paymentReference && !['stripe', 'flutterwave', 'bago_wallet'].includes(String(paymentProvider || 'flutterwave').toLowerCase())) {
      return res.status(400).json({success: false, code: 'UNSUPPORTED_PAYMENT_PROVIDER', message: 'Unsupported payment provider.'});
    }
    const senderId = req.user.id || req.user._id;
    let verifiedPaymentStatus = paymentStatus;
    let stripeQuote = null;
    let additionalQuote = null;
    let requestAmount = Number(amount);
    let requestCurrency = currency || 'USD';

    if (!senderId || !travelerId || !packageId || !tripId) {
      return res.status(400).json({ message: 'All required fields must be provided' });
    }
    if (!requestAmount || Number.isNaN(requestAmount) || requestAmount <= 0) {
      return res.status(400).json({ message: 'A valid positive amount must be provided' });
    }

    // ── Sender verification gates ───────────────────────────────────────────
    const senderProfile = await findProfileById(senderId);
    if (!senderProfile) {
      return res.status(404).json({ message: 'Sender profile not found.' });
    }

    const signupMethod = senderProfile.signupMethod || 'email';

    // A paid booking is never blocked on phone verification: the money is
    // already taken, and SMS verification can be unavailable (checkout no longer
    // requires it either). REQUIRE_PHONE_FOR_CARD_CHECKOUT=true restores the
    // check for requests that arrive without a payment.
    const requirePhone = String(process.env.REQUIRE_PHONE_FOR_CARD_CHECKOUT || '').trim().toLowerCase() === 'true';
    if (!senderProfile.phoneVerified && !paymentReference && requirePhone) {
      return res.status(403).json({
        code: 'PHONE_NOT_VERIFIED',
        message: 'Please verify your mobile number before sending a shipment.',
      });
    }

    if (senderProfile.kycStatus !== 'approved') {
      return res.status(403).json({
        code: 'SENDER_KYC_REQUIRED',
        message: 'Identity verification is required before sending a shipment. Please complete KYC in your profile.',
        kycRequired: true,
        kycStatus: senderProfile.kycStatus || 'not_started',
      });
    }

    const hasAcceptedTerms = await checkTermsAccepted(senderId);
    if (!hasAcceptedTerms) {
      return res.status(403).json({
        code: 'TERMS_NOT_ACCEPTED',
        message: 'Please read and accept the Bago shipment rules before continuing.',
      });
    }

    // ── Traveler (trip owner) restriction gate ──────────────────────────────
    const travelerProfile = await findProfileById(travelerId);
    if (!travelerProfile) {
      return res.status(404).json({ message: 'Traveler not found' });
    }
    if (getBusinessRestrictionState(travelerProfile).restricted) {
      return res.status(403).json({
        code: 'BUSINESS_ACCOUNT_RESTRICTED',
        message: "This business is currently restricted and can't accept new bookings until verification is complete.",
      });
    }

    // ── Item category validation ────────────────────────────────────────────
    const packageDoc = await getPackageById(packageId);
    if (!packageDoc || packageDoc.userId !== senderId) {
      return res.status(404).json({ message: 'Package not found or not owned by sender' });
    }

    if (packageDoc.category) {
      const cat = await getItemCategoryBySlug(packageDoc.category);
      if (cat && cat.risk_level === 'prohibited') {
        await createAuditLog({
          actorUserId: senderId,
          action: 'prohibited_item_blocked',
          targetType: 'package',
          targetId: packageId,
          ipAddress: req.ip,
          userAgent: req.headers?.['user-agent'],
          metadata: { category: packageDoc.category, categoryName: cat.name },
        });
        return res.status(403).json({
          code: 'PROHIBITED_ITEM',
          message: `"${cat.name}" is a prohibited item on Bago. Shipment cannot be created.`,
          category: cat,
        });
      }
      if (cat && cat.risk_level === 'medium') {
        await createAuditLog({
          actorUserId: senderId,
          action: 'medium_risk_item_flagged',
          targetType: 'package',
          targetId: packageId,
          ipAddress: req.ip,
          userAgent: req.headers?.['user-agent'],
          metadata: { category: packageDoc.category, declaredValue: packageDoc.declaredValue },
        });
      }

      // High-value sender KYC risk trigger
      const settings = await getAppSettings().catch(() => ({}));
      const kycValueThreshold = Number(settings?.kycDeclaredValueThreshold ?? 5000);
      const declaredValue = Number(packageDoc.declaredValue ?? packageDoc.value ?? 0);
      if (declaredValue >= kycValueThreshold && senderProfile.kycStatus !== 'approved') {
        await createAuditLog({
          actorUserId: senderId,
          action: 'sender_kyc_triggered',
          targetType: 'package',
          targetId: packageId,
          ipAddress: req.ip,
          userAgent: req.headers?.['user-agent'],
          metadata: { declaredValue, threshold: kycValueThreshold, reason: 'high_value' },
        });
        return res.status(403).json({
          code: 'SENDER_KYC_REQUIRED',
          message: `Items declared above $${kycValueThreshold} require identity verification. Please complete KYC in your profile.`,
          kycRequired: true,
        });
      }
    }

    if (!termsAccepted) {
      return res.status(400).json({ message: 'You must accept the terms and conditions to proceed', code: 'TERMS_NOT_ACCEPTED' });
    }

    let existingRequest = null;
    if (paymentReference) {
      existingRequest = await queryOne(
        `
          select id
          from public.shipment_requests
          where sender_id = $1
            and traveler_id = $2
            and package_id = $3
            and trip_id = $4
            and payment_info ->> 'requestId' = $5
          order by created_at desc
          limit 1
        `,
        [senderId, travelerId, packageId, tripId, paymentReference],
      );
      // A paid package has one booking. If the server's recovery already created
      // it under another reference, return that booking instead of a second one.
      if (!existingRequest && !requestId) {
        existingRequest = await queryOne(
          `select id from public.shipment_requests
           where sender_id = $1 and package_id = $2 and trip_id = $3
             and status::text not in ('cancelled', 'rejected')
             and coalesce(payment_status, '') in ('paid', 'paid_escrow', 'processing_escrow', 'succeeded', 'completed')
           order by created_at desc limit 1`,
          [senderId, packageId, tripId],
        );
      }
    }

    const tripDoc = await getTripById(tripId);
    if (!tripDoc || tripDoc.userId !== travelerId) {
      return res.status(404).json({ message: 'Trip not found or not owned by traveler' });
    }

    // Bago 2.0 checkout funding (credits / wallet). When present, its stored
    // server quote is authoritative for the amounts on the booking.
    let funding = null;
    const fundingKeys = { senderId, tripId, packageId, travelerId };

    if (paymentReference) {
      // Verify payment server-side before holding escrow — never trust the
      // client redirect alone.
      const provider = (paymentProvider || 'flutterwave').toLowerCase();
      // SECURITY: any other provider name used to skip verification entirely
      // and still reach the escrow hold below. Only verifiable providers pass.
      if (!['stripe', 'flutterwave', 'bago_wallet'].includes(provider)) {
        return res.status(400).json({ success: false, code: 'PAYMENT_PROVIDER_UNSUPPORTED', message: 'This payment method is not supported. Please restart checkout.' });
      }
      if (provider === 'bago_wallet') {
        try {
          funding = await findFundingForBooking({ provider: 'bago_wallet', providerReference: paymentReference, ...fundingKeys });
        } catch (fundingError) {
          return res.status(402).json({ success: false, message: fundingError.message });
        }
        if (!funding || !['held', 'consumed'].includes(funding.status) || Number(funding.charge_amount) !== 0) {
          return res.status(402).json({ success: false, message: 'This checkout has expired or was not found. Please start checkout again.' });
        }
        if (requestId || Number(additionalKg || 0) > 0) {
          return res.status(400).json({ success: false, message: 'Wallet and credits cannot be used for additional weight yet.' });
        }
        requestAmount = Number(funding.total_amount);
        verifiedPaymentStatus = 'succeeded';
      } else if (provider === 'stripe') {
        if (!isStripeCheckoutEnabled()) {
          return res.status(410).json({ message: 'This payment method is disabled. Please restart checkout.', success: false });
        }
        const verification = await verifyStripePaymentIntentServerSide(paymentReference, { senderId, packageId, tripId, travelerId });
        if (!verification.success) {
          return res.status(402).json({ message: 'Payment could not be verified. Please complete payment first.', success: false });
        }
        if (verification.data.fundingRef) {
          try {
            funding = await findFundingForBooking({ provider: 'stripe', providerReference: paymentReference, ...fundingKeys });
          } catch (fundingError) {
            return res.status(402).json({ success: false, message: fundingError.message });
          }
          if (!funding || funding.checkout_ref !== verification.data.fundingRef
              || Math.abs(Number(funding.charge_amount) - verification.data.amount) > 0.011) {
            return res.status(402).json({ success: false, message: 'Verified payment does not match this checkout.' });
          }
          // The card paid the remainder; the booking is for the full total.
          requestAmount = Number(funding.total_amount);
        }
        if (!funding && Math.abs(verification.data.amount - requestAmount) > 0.011) {
          return res.status(402).json({ message: 'Verified payment amount does not match the agreed amount.', success: false });
        }
        if (verification.data.currency !== String(requestCurrency || '').toUpperCase()) {
          return res.status(402).json({ message: 'Verified payment currency does not match the agreed currency.', success: false });
        }
        if (String(verification.data.additionalRequestId || '') !== String(requestId || '') || Number(verification.data.additionalKg || 0) !== Number(additionalKg || 0)) {
          return res.status(402).json({success: false, message: 'Payment does not match the additional weight request.'});
        }
        stripeQuote = verification.data.quote;
        if (requestId) additionalQuote = stripeQuote;
        verifiedPaymentStatus = 'succeeded';
      } else if (provider === 'flutterwave') {
        const verification = await verifyFlutterwaveTransactionServerSide(paymentReference, {senderId, packageId, tripId});
        if (!verification.success) {
          return res.status(402).json({ message: 'Payment could not be verified. Please complete payment first.', success: false });
        }
        if (requestId) {
          const recorded = await queryOne("select raw_response from public.payments where provider = 'flutterwave' and provider_reference = $1 and user_id = $2", [verification.data.txRef, senderId]);
          additionalQuote = recorded?.raw_response?.authoritativePreview;
          if (!additionalQuote || additionalQuote.requestId !== requestId || Number(additionalQuote.additionalKg) !== Number(additionalKg)) {
            return res.status(402).json({success: false, message: 'Payment does not match the additional weight request.'});
          }
        }
        try {
          funding = await findFundingForBooking({ provider: 'flutterwave', providerReference: verification.data.txRef, ...fundingKeys });
        } catch (fundingError) {
          return res.status(402).json({ success: false, message: fundingError.message });
        }
        const verifiedAmount = Number(verification.data?.amount || 0);
        const agreedAmount = funding ? Number(funding.charge_amount) : requestAmount;
        if (funding) requestAmount = Number(funding.total_amount);
        if (Math.abs(verifiedAmount - agreedAmount) > .011) {
          return res.status(402).json({ message: 'Verified payment amount does not match the agreed amount.', success: false });
        }
        if (String(verification.data?.currency || '').toUpperCase() !== String(requestCurrency || '').toUpperCase()) {
          return res.status(402).json({ message: 'Verified payment currency does not match the agreed currency.', success: false });
        }
      }
    }

    if (paymentReference && requestId && Number(additionalKg || 0) > 0) {
      const updatedRequest = await applyPaidAdditionalKg({
        requestId,
        senderId,
        additionalKg,
        additionalAmount: requestAmount,
        quote: additionalQuote,
        currency: requestCurrency,
        paymentReference,
        paymentProvider: paymentProvider || 'flutterwave',
      });
      if (!updatedRequest) {
        return res.status(404).json({
          success: false,
          message: 'Active shipment request was not found for additional kg.',
        });
      }
      if ((paymentProvider || '').toLowerCase() === 'flutterwave') {
        await query(
          `
            update public.payments
            set shipment_id = $2,
                status = 'paid_escrow',
                raw_response = raw_response || $3::jsonb,
                updated_at = timezone('utc', now())
            where provider = 'flutterwave' and (provider_reference = $1 or raw_response ->> 'id' = $1)
          `,
          [
            paymentReference,
            updatedRequest.id,
            {
              requestId: updatedRequest.id,
              additionalKg: Number(additionalKg || 0),
              linkedAfterPayment: true,
            },
          ],
        ).catch((linkError) => {
          console.warn('Flutterwave additional kg payment linked but row update failed:', linkError.message);
        });
      }
      return res.status(200).json({
        success: true,
        merged: true,
        message: 'Additional kg paid and added to the active shipment.',
        request: updatedRequest,
      });
    }

    const serverQuote = stripeQuote || funding?.quote || null;

    let newRequest = existingRequest
      ? await getShipmentRequestById(existingRequest.id)
      : await createShipmentRequestRecord({
          senderId,
          travelerId,
          packageId,
          tripId,
          amount: requestAmount,
          currency: requestCurrency,
          imageUrl: typeof image === 'string' ? image : null,
          insurance: serverQuote ? serverQuote.insuranceAmount > 0 : insurance === 'yes' || insurance === true,
          insuranceCost: serverQuote ? serverQuote.insuranceAmount : (insurance === 'yes' || insurance === true)
            ? (await getRouteProtectionFee({
                fromCountry: tripDoc.fromCountry,
                toCountry: tripDoc.toCountry,
                currency: requestCurrency,
              })).amount
            : 0,
          estimatedDeparture: estimatedDeparture ? new Date(estimatedDeparture) : tripDoc.departureDate ? new Date(tripDoc.departureDate) : null,
          estimatedArrival: estimatedArrival ? new Date(estimatedArrival) : tripDoc.arrivalDate ? new Date(tripDoc.arrivalDate) : null,
          termsAccepted: true,
          paymentInfo: paymentReference
            ? {
                method: (paymentProvider || 'flutterwave').toLowerCase(),
                gateway: (paymentProvider || 'flutterwave').toLowerCase(),
                status: paymentStatus || 'paid_escrow',
                requestId: paymentReference,
              }
            : {},
          travelerPayout: serverQuote?.travelerPayout ?? (Number(travelerPayout) || null),
          platformCommission: serverQuote?.platformFee ?? (Number(platformCommission) || null),
          processingFee: serverQuote?.processingFee ?? (Number(processingFee) || null),
          fxBuffer: serverQuote?.fxBuffer ?? (Number(fxBuffer) || null),
          senderShippingFee: serverQuote?.shippingAmount ?? (Number(senderShippingFee) || requestAmount),
          bagoNetRevenue: serverQuote?.bagoNetRevenue ?? (Number(bagoNetRevenue) || null),
        });

    if (paymentReference) {
      if ((paymentProvider || '').toLowerCase() === 'stripe') {
        await query(
          `
            update public.shipment_requests
            set stripe_payment_intent_id = $2,
                payment_status = $4,
                payment_info = coalesce(payment_info, '{}'::jsonb) || $3::jsonb,
                updated_at = timezone('utc', now())
            where id = $1
          `,
          [
            newRequest.id,
            paymentReference,
            {
              method: 'stripe',
              gateway: 'stripe',
              status: verifiedPaymentStatus === 'processing' ? 'processing_escrow' : 'paid_escrow',
              requestId: paymentReference,
              paymentIntentId: paymentReference,
            },
            verifiedPaymentStatus === 'processing' ? 'processing_escrow' : 'paid_escrow',
          ],
        );
        await query(
          `
            update public.payments
            set shipment_id = $2,
                status = $4,
                raw_response = raw_response || $3::jsonb,
                updated_at = timezone('utc', now())
            where stripe_payment_intent_id = $1
          `,
          [paymentReference, newRequest.id, { requestId: newRequest.id, linkedAfterPayment: true }, verifiedPaymentStatus === 'processing' ? 'processing' : 'paid_escrow'],
        ).catch((linkError) => {
          console.warn('Stripe payment linked to shipment request but payments row update failed:', linkError.message);
        });
        newRequest = await getShipmentRequestById(newRequest.id);
      } else if ((paymentProvider || '').toLowerCase() === 'flutterwave') {
        await query(
          `
            update public.shipment_requests
            set payment_status = 'paid_escrow',
                payment_info = coalesce(payment_info, '{}'::jsonb) || $2::jsonb,
                updated_at = timezone('utc', now())
            where id = $1
          `,
          [
            newRequest.id,
            {
              method: 'flutterwave',
              gateway: 'flutterwave',
              status: 'paid_escrow',
              requestId: paymentReference,
            },
          ],
        );
        await query(
          `
            update public.payments
            set shipment_id = $2,
                status = 'paid_escrow',
                raw_response = raw_response || $3::jsonb,
                updated_at = timezone('utc', now())
            where provider = 'flutterwave' and (provider_reference = $1 or raw_response ->> 'id' = $1)
          `,
          [paymentReference, newRequest.id, { requestId: newRequest.id, linkedAfterPayment: true }],
        ).catch((linkError) => {
          console.warn('Flutterwave payment linked to shipment request but payments row update failed:', linkError.message);
        });
        newRequest = await getShipmentRequestById(newRequest.id);
      } else if ((paymentProvider || '').toLowerCase() === 'bago_wallet') {
        await query(
          `update public.shipment_requests set payment_status = 'paid_escrow', updated_at = now() where id = $1`,
          [newRequest.id],
        );
      }

      try {
        const escrowResult = await holdEscrowForPaidRequest({
          requestId: newRequest.id,
          providerReference: paymentReference,
          provider: paymentProvider || 'flutterwave',
        });
        // `null` here (with the shipment request already created above) means
        // this providerReference was already consumed by a prior escrow grant
        // — i.e. a replayed/reused payment reference, not a first-time payment.
        // Refuse to leave a shipment sitting in a fake "paid_escrow" state
        // with no real escrow behind it.
        if (!escrowResult) {
          await query(
            `update public.shipment_requests set payment_status = 'payment_reuse_blocked', updated_at = timezone('utc', now()) where id = $1`,
            [newRequest.id],
          ).catch(() => {});
          return res.status(409).json({
            success: false,
            message: 'This payment reference has already been used to fund a shipment. Please start a new payment.',
            code: 'PAYMENT_REFERENCE_ALREADY_USED',
          });
        }
      } catch (escrowError) {
        console.error('Paid request created but escrow hold failed:', {
          requestId: newRequest.id,
          paymentReference,
          provider: paymentProvider || 'flutterwave',
          error: escrowError.message,
        });
        return res.status(202).json({success: true, paymentPending: true,
          message: 'Your payment is secured. Shipment finalization is awaiting confirmation.'});
      }

      // Credits / wallet used at checkout now belong to this booking. Runs
      // after the escrow hold, which rewrites payment_info.
      if (funding) {
        try {
          await consumeCheckoutFunding({ fundingId: funding.id, requestId: newRequest.id });
          newRequest = await getShipmentRequestById(newRequest.id);
        } catch (fundingError) {
          // Booking and escrow exist; the app retries with the same reference
          // and this step is idempotent, so report it as still finishing.
          console.error('Checkout funding not yet linked to booking:', { requestId: newRequest.id, error: fundingError.message });
          return res.status(202).json({ success: true, paymentPending: true,
            message: 'Your payment is secured. Shipment finalization is awaiting confirmation.' });
        }
      }

      // Referral rewards are no longer paid when a booking is paid for; they
      // are earned when the delivery completes (see confirmReceivedBySender).
    }

    try {
      const updatedTrip = await getTripById(tripId);
      emitTripUpdate(req, updatedTrip, [travelerId, senderId]);

      if (!existingRequest) {
        if (newRequest?.travelerId) {
          await createNotification({
            userId: newRequest.travelerId,
            title: 'New shipping request',
            body: `${newRequest.senderName || 'A sender'} wants to send a package on your trip to ${tripDoc.toLocation}`,
            type: 'shipment_request',
            payload: { requestId: newRequest.id, tripId },
          });
          await sendPushNotification(newRequest.travelerId, '📦 New Shipping Request!', `${newRequest.senderName || 'A sender'} wants to send a package on your trip to ${tripDoc.toLocation}`);
        }
        // Tell the sender too: a booking the server finished on its own (after
        // the app closed) would otherwise reach them with no confirmation.
        if (paymentReference && newRequest?.id) {
          const senderMessage = `Your payment is confirmed and your request for the trip to ${tripDoc.toLocation} has been sent. We'll let you know when the traveler accepts.`;
          await createNotification({
            userId: senderId,
            title: 'Booking confirmed',
            body: senderMessage,
            type: 'shipment_status',
            payload: { requestId: newRequest.id, tripId },
          });
          await sendPushNotification(senderId, '✅ Booking confirmed', senderMessage);
        }
      }
    } catch (notifError) {
      console.error('Failed to notify traveler:', notifError);
    }

    // An earlier escrow failure can leave a request that has never emailed
    // its owner. Keep email independent of socket, in-app and push failures.
    await notifyTripOwnerByEmail({
      request: newRequest,
      owner: travelerProfile,
      packageDetails: `${packageDoc.description || 'Package'}, ${packageDoc.packageWeight}kg`,
      trip: tripDoc,
    }).catch((error) => console.error('Trip-owner request email failed:', error.message));

    if (paymentReference && !existingRequest) {
      sendBookingConfirmedSenderEmail(
        senderProfile?.email,
        senderProfile?.firstName || '',
        {
          route: [tripDoc?.fromLocation, tripDoc?.toLocation].filter(Boolean).join(' → '),
          amount: requestAmount, currency: String(requestCurrency || '').toUpperCase(), reference: paymentReference,
        },
      ).catch((error) => console.error('Sender booking email failed:', error.message));
      notifyAdminsOfPaidOrder({
        senderProfile, travelerProfile, tripDoc,
        amount: requestAmount, currency: requestCurrency,
        provider: paymentProvider || 'flutterwave', reference: paymentReference,
      }).catch((error) => console.error('Admin new-order email failed:', error.message));
    }

    void onReferralActivity(req.user.id || req.user._id).catch(() => reportIncident({source:'rewards',code:'referral_activity_failed',entityId:newRequest.id,summary:'Referral activity could not be processed after a booking.',action:'Check the campaign and reward ledger, then reprocess the idempotent activity hook.'}));
    return res.status(existingRequest ? 200 : 201).json({
      success: true,
      merged: false,
      message: 'You have successfully sent the request',
      request: newRequest,
    });
  } catch (error) {
    console.error('Error creating request:', error);
    if (req.body?.paymentReference) {
      try {
        const senderId = req.user?.id || req.user?._id;
        const {
          travelerId,
          packageId,
          tripId,
          paymentReference,
        } = req.body;
        const existingPaidRequest = await queryOne(
          `
            select id
            from public.shipment_requests
            where sender_id = $1
              and traveler_id = $2
              and package_id = $3
              and trip_id = $4
              and payment_info ->> 'requestId' = $5
            order by created_at desc
            limit 1
          `,
          [senderId, travelerId, packageId, tripId, paymentReference],
        );
        if (existingPaidRequest?.id) {
          const request = await getShipmentRequestById(existingPaidRequest.id);
          return res.status(200).json({
            success: true,
            message: 'Payment confirmed and shipment request found.',
            request,
          });
        }
      } catch (lookupError) {
        console.error('Paid request recovery lookup failed:', lookupError);
      }

      return res.status(202).json({
        success: true,
        paymentPending: true,
        message: 'Payment is confirmed and your shipment is being finalized. Please check My Shipments shortly.',
        // Why the booking wasn't created, for webhooks, recovery and admin retry.
        reason: error.message,
      });
    }
    if ([
      'This trip does not have enough space left',
      'This trip is no longer available for booking',
      'Trip not found or not owned by traveler',
      'Package not found or not owned by sender',
      'Package weight must be greater than 0kg',
    ].includes(error.message)) {
      return res.status(400).json({ message: error.message });
    }
    return res.status(500).json({ message: 'Internal server error' });
  }
}

export async function updateRequestStatus(req, res) {
  try {
    const { requestId } = req.params;
    const { status: rawStatus, location, notes } = req.body;
    // Traveler delivery is not final completion. Funds remain held until the sender confirms receipt.
    const status = (rawStatus === 'delivered' || rawStatus === 'completed') ? 'delivering' : rawStatus;
    const validStatuses = [
      'pending', 'accepted', 'rejected', 'intransit', 'delivering', 'completed', 'cancelled',
      'accepted_awaiting_inspection', 'inspection_in_progress', 'inspection_completed',
      'approved_for_trip', 'package_received', 'delivery_started', 'arrived_at_hub',
    ];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status value' });
    }

    const travelerId = req.user.id || req.user._id;
    const updatedRequest = await updateShipmentRequestStatus({ requestId, travelerId, status, location, notes });
    if (!updatedRequest) {
      return res.status(404).json({ message: 'Request not found' });
    }
    let refundInfo = null;
    if (['rejected', 'cancelled'].includes(status)) {
      try {
        refundInfo = await refundPaidShipmentRequest(updatedRequest);
      } catch (refundError) {
        console.error('Request was declined but payment refund failed:', {
          requestId,
          status,
          error: refundError.message,
        });
        return res.status(502).json({
          message: 'Request was declined, but the payment refund could not be started automatically. Please contact support.',
          success: false,
          refundFailed: true,
        });
      }
    }

    try {
      if (updatedRequest?.tripId) {
        const updatedTrip = await getTripById(updatedRequest.tripId);
        emitTripUpdate(req, updatedTrip, [updatedRequest.travelerId, updatedRequest.senderId]);
      }

      if (['accepted', 'accepted_awaiting_inspection'].includes(status) && updatedRequest.conversationId) {
        const io = req.app?.get('io');
        if (io) {
          for (const participantId of [updatedRequest.senderId, updatedRequest.travelerId].filter(Boolean)) {
            const conversation = await getConversationById(updatedRequest.conversationId, participantId);
            if (conversation) io.to(String(participantId)).emit('update_conversation', conversation);
          }
        }
      }

      const statusLabel = rawStatus === 'delivered'
        ? 'awaiting_sender_confirmation'
        : status === 'accepted' ? 'accepted_awaiting_inspection' : status;
      const senderName = updatedRequest.senderName || 'Sender';
      const travelerName = updatedRequest.travelerName || updatedRequest.carrierName || 'Traveler';
      const senderStatusMessage = rawStatus === 'delivered'
        ? 'The traveler has marked your shipment as delivered. Please confirm that you have received your item.'
        : `Your shipment is now ${statusLabel}${location ? ` at ${location}` : ''}`;

      // In-app notification for sender
      await createNotification({
        userId: updatedRequest.senderId,
        title: rawStatus === 'delivered' ? 'Confirm delivery' : 'Shipping update',
        body: senderStatusMessage,
        type: 'shipment_status',
        payload: { requestId, status: statusLabel, location },
      });

      // Purchase MyCover.ai insurance policy when traveler accepts — fire-and-forget
      if (statusLabel === 'accepted_awaiting_inspection' && updatedRequest.insurance && updatedRequest.insuranceCost > 0) {
        purchaseMyCoverPolicy(updatedRequest).catch(e =>
          console.error('MyCover policy purchase failed:', e.message)
        );
      }

      // PUSH notification for sender on key status changes
      if (['accepted_awaiting_inspection', 'rejected', 'intransit', 'delivering', 'delivered', 'awaiting_sender_confirmation'].includes(statusLabel)) {
        const pushTitle = statusLabel === 'accepted_awaiting_inspection' ? 'Request Accepted!'
          : statusLabel === 'rejected' ? 'Request Declined'
          : statusLabel === 'awaiting_sender_confirmation' ? 'Confirm delivery'
          : `Shipment ${statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1)}`;
        const pushBody = statusLabel === 'accepted_awaiting_inspection' ? `${travelerName} accepted your request. You can now coordinate pickup and delivery in your chat.`
          : statusLabel === 'rejected' ? `${travelerName} declined your shipment request.`
          : statusLabel === 'awaiting_sender_confirmation' ? senderStatusMessage
          : `Your shipment is now ${statusLabel}${location ? ` at ${location}` : ''}`;
        
        sendPushNotification(updatedRequest.senderId, pushTitle, pushBody, {
          type: 'shipment_status', requestId, status: statusLabel,
        }).catch(e => console.warn('Push to sender failed:', e.message));
      }

      if (statusLabel === 'awaiting_sender_confirmation') {
        sendPushNotification(updatedRequest.travelerId || updatedRequest.carrierId, 'Awaiting sender confirmation', `${senderName} has been asked to confirm delivery. Funds remain in escrow until confirmation.`, {
          type: 'shipment_status', requestId, status: statusLabel,
        }).catch(e => console.warn('Push to traveler failed:', e.message));
      }

      await sendShippingStatusEmail(updatedRequest, statusLabel, location);
      if (statusLabel === 'accepted_awaiting_inspection' && updatedRequest.package?.receiverEmail) {
        const packageDetails = `${updatedRequest.package.description || 'Package'}${updatedRequest.package.packageWeight ? `, ${updatedRequest.package.packageWeight}kg` : ''}`;
        await sendReceiverShipmentAcceptedEmail(
          updatedRequest.package.receiverEmail,
          updatedRequest.package.receiverName,
          updatedRequest.senderName || 'Sender',
          travelerName,
          packageDetails,
          updatedRequest.trackingNumber,
        );
        if (updatedRequest.handoverPin) {
          await sendHandoverPINEmail(
            updatedRequest.package.receiverEmail,
            updatedRequest.package.receiverName,
            updatedRequest.senderName || 'Sender',
            packageDetails,
            updatedRequest.trackingNumber,
            updatedRequest.handoverPin,
          );
        }
      }
      if (statusLabel === 'intransit' && updatedRequest.package?.receiverEmail) {
        await sendReceiverShippingStartedEmail(
          updatedRequest.package.receiverEmail,
          updatedRequest.package.receiverName,
          updatedRequest.senderName || 'Sender',
          `${updatedRequest.package.description}, ${updatedRequest.package.packageWeight}kg`,
          updatedRequest.trackingNumber,
          updatedRequest.externalTrackingNumber ? {
            carrierName: updatedRequest.externalCarrierName,
            trackingNumber: updatedRequest.externalTrackingNumber,
            url: updatedRequest.externalTrackingUrl,
          } : null,
        );
      }
    } catch (notificationError) {
      console.error('Request status notifications failed:', notificationError);
    }

    return res.status(200).json({
      message: 'Request status updated successfully',
      data: updatedRequest,
      refund: refundInfo,
      success: true,
      errors: false,
    });
  } catch (error) {
    if (error.code === 'INSPECTION_REQUIRED') {
      return res.status(409).json({ success: false, message: error.message });
    }
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ message: error.message });
    }
    console.error('Error updating request status:', error);
    return res.status(500).json({ message: 'Internal server error', error: error.message });
  }
}

// Business/traveler attaches, edits or removes a secondary third-party
// carrier tracking reference on a shipment they own. The Bago tracking
// number is never replaced — both stay attached to the shipment.
export async function updateExternalTracking(req, res) {
  try {
    const { requestId } = req.params;
    const actorId = req.user.id || req.user._id;
    const { carrier, carrierCustomName, trackingNumber } = req.body;

    const existing = await getShipmentRequestById(requestId);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }
    if (existing.travelerId !== actorId) {
      return res.status(403).json({ success: false, message: 'Unauthorized to update this shipment' });
    }

    const updated = await setExternalTracking({
      requestId,
      carrier,
      carrierCustomName,
      trackingNumber,
      actorUserId: actorId,
    });

    return res.status(200).json({ success: true, message: 'External tracking updated', data: updated });
  } catch (error) {
    if (['INVALID_CARRIER', 'CARRIER_NAME_REQUIRED', 'TRACKING_NUMBER_REQUIRED'].includes(error.code)) {
      return res.status(400).json({ success: false, message: error.message, code: error.code });
    }
    console.error('Error updating external tracking:', error);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
}

export async function submitPackageInspection(req, res) {
  try {
    const { requestId } = req.params;
    const actorId = req.user.id || req.user._id;
    const updated = await savePackageInspection({ requestId, actorId, ...req.body });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    const rejected = updated.status === 'rejected_at_inspection_under_review';
    if (rejected) {
      const senderBody = 'Your package was rejected during the mandatory inspection process. The delivery has been paused while the case is under review. No refund is issued automatically. A decision will be made after reviewing the available evidence.';
      const travelerBody = 'You rejected this package during inspection. Thank you for reporting your concerns. The case is now under review. Please do not transport or collect the package while the review is ongoing.';
      await Promise.all([
        createNotification({
          userId: updated.senderId,
          title: 'Package Under Review',
          body: senderBody,
          type: 'package_inspection_review',
          payload: { requestId, status: updated.status },
        }),
        createNotification({
          userId: updated.travelerId,
          title: 'Package Under Review',
          body: travelerBody,
          type: 'package_inspection_review',
          payload: { requestId, status: updated.status },
        }),
      ]);
      sendPushNotification(updated.senderId, 'Package Under Review', senderBody, {
        type: 'package_inspection_review', requestId, status: updated.status,
      }).catch((e) => console.warn('Inspection review push to sender failed:', e.message));
      sendPushNotification(updated.travelerId, 'Package Under Review', travelerBody, {
        type: 'package_inspection_review', requestId, status: updated.status,
      }).catch((e) => console.warn('Inspection review push to traveler failed:', e.message));
    }

    return res.status(200).json({
      success: true,
      message: rejected ? 'Package rejection is under review' : 'Inspection saved',
      request: updated,
    });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ success: false, message: error.message });
    }
    if (error.code === 'INSPECTION_LOCKED') {
      return res.status(409).json({ success: false, message: error.message });
    }
    console.error('submitPackageInspection error:', error);
    return res.status(500).json({ success: false, message: 'Could not save package inspection' });
  }
}

async function travelerView(request) {
  const earning = await getTravelerEarningForRequest(request).catch((error) => {
    console.warn('travelerView: could not compute traveler earning:', error.message);
    return null;
  });
  return forTravelerView(request, { earning, convert: convertCurrency });
}

export async function getRequests(req, res) {
  try {
    const { tripId } = req.params;
    const userId = req.user.id || req.user._id;

    if (tripId) {
      // Verify the authenticated user owns this trip before exposing its requests
      const trip = await getTripById(tripId);
      if (!trip) return res.status(404).json({ message: 'Trip not found', success: false });
      if (String(trip.userId || trip.user_id) !== String(userId)) {
        return res.status(403).json({ message: 'Access denied', success: false });
      }
    }

    const requests = tripId ? await listRequestsForTrip(tripId) : await listRequestsForUser(userId);

    if (!requests.length) {
      return res.status(200).json({ message: 'No requests found', data: { requests: [], packages: [] }, requests: [], success: true, errors: false });
    }

    const sortedRequests = [
      ...requests.filter((request) => request.status !== 'completed'),
      ...requests.filter((request) => request.status === 'completed'),
    ].map(withClientStatus);
    const viewerRequests = await Promise.all(sortedRequests.map((request) => (
      String(request.travelerId) === String(userId) ? travelerView(request) : request
    )));

    return res.status(200).json({
      message: 'Requests fetched successfully',
      data: { requests: viewerRequests, packages: viewerRequests.map((request) => request.package).filter(Boolean) },
      requests: viewerRequests,
      success: true,
      errors: false,
    });
  } catch (error) {
    console.error('Error fetching requests:', error);
    return res.status(500).json({ message: 'Internal server error', error: error.message });
  }
}

export async function getIncomingRequests(req, res) {
  try {
    const travelerId = req.user.id || req.user._id;
    if (!travelerId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const incomingRequests = await Promise.all(
      (await listIncomingRequestsForTraveler(travelerId)).map((request) => travelerView(request)),
    );
    const data = incomingRequests.map((request) => ({
      _id: request.id,
      id: request.id,
      package: request.package,
      image: request.image,
      travelerName: request.travelerName,
      travelerEmail: request.travelerEmail,
      senderId: request.senderId,
      travelerId: request.travelerId,
      carrierId: request.travelerId,
      senderName: request.senderName,
      senderEmail: request.senderEmail,
      originCity: request.package?.fromCity,
      originCountry: request.package?.fromCountry,
      destinationCity: request.package?.toCity,
      destinationCountry: request.package?.toCountry,
      status: clientRequestStatus(request.status),
      workflowStatus: request.status,
      insurance: request.insurance,
      insuranceCost: request.insuranceCost,
      insurancePolicyId: request.insurancePolicyId,
      insurancePolicyData: request.insurancePolicyData,
      insuranceStatus: request.insuranceStatus,
      insuranceError: request.insuranceError,
      insurancePurchasedAt: request.insurancePurchasedAt,
      trackingNumber: request.trackingNumber,
      travelerProof: request.travelerProof,
      createdAt: request.createdAt,
      role: 'traveler',
      conversationId: request.conversationId,
      amount: request.amount,
      agreedPrice: request.agreedPrice,
      senderTotalAmount: request.senderTotalAmount,
      travelerPayout: request.travelerPayout,
      senderShippingFee: request.senderShippingFee,
      platformCommission: request.platformCommission,
      processingFee: request.processingFee,
      fxBuffer: request.fxBuffer,
      currency: request.currency,
      paymentCurrency: request.paymentCurrency,
      travelerPayoutCurrency: request.travelerPayoutCurrency,
      sender: request.sender,
      traveler: request.traveler,
      tripId: request.tripId,
      packageId: request.packageId,
    }));

    return res.status(200).json({
      message: data.length ? 'Incoming requests fetched successfully' : 'No incoming requests found',
      success: true,
      error: false,
      data,
      requests: data,
    });
  } catch (error) {
    console.error('Error fetching incoming requests:', error);
    return res.status(500).json({ message: 'Internal server error', success: false, error: true });
  }
}

export async function uploadTravelerProof(req, res) {
  try {
    const { requestId } = req.params;
    const travelerId = req.user.id || req.user._id;
    const travelerProof = req.body.image || req.body.travelerProof || null;
    if (!travelerProof) {
      return res.status(400).json({ success: false, message: 'Traveler proof is required' });
    }

    const updated = await updateTravelerProof({ requestId, travelerId, travelerProofUrl: travelerProof });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    return res.status(200).json({ success: true, message: 'Traveler proof uploaded', data: updated });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ success: false, message: error.message });
    }
    console.error('uploadTravelerProof error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export async function confirmReceivedBySender(req, res) {
  try {
    const { requestId } = req.params;
    const senderId = req.user.id || req.user._id;
    const updated = await confirmShipmentReceived({ requestId, senderId });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    // Bago Rewards: first-shipment credit, cashback and referral milestones.
    // No-op unless rewards_v2 is on; never blocks the confirmation.
    await onShipmentCompleted(requestId).catch((error) =>
      console.warn(`Rewards on completion failed for ${requestId}: ${error.message}`));

    try {
      await createNotification({
        userId: updated.travelerId,
        title: 'Funds available',
        body: `Sender confirmed delivery. Your funds are now available for ${updated.trackingNumber || updated.id}.`,
        type: 'escrow_release',
        payload: { requestId: updated.id },
      });
      await sendPushNotification(
        updated.travelerId,
        'Funds available',
        `Sender confirmed delivery. Your funds are now available.`,
        { type: 'escrow_release', requestId: updated.id },
      );
      await sendShippingStatusEmail(updated, 'completed');
    } catch (notificationError) {
      console.error('Escrow release notification failed:', notificationError);
    }

    return res.status(200).json({ success: true, message: 'Delivery confirmed. Escrow released and traveler wallet credited once.', data: updated });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ success: false, message: error.message });
    }
    if (error.code === 'ALREADY_DONE') {
      return res.status(400).json({ success: false, message: error.message });
    }
    if (error.code === 'NOT_DELIVERED') {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error('confirmReceivedBySender error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export async function updatePaymentStatus(req, res) {
  try {
    const { requestId } = req.params;
    const callerId = req.user?.id || req.user?._id;
    const { method, status, requestReference, gateway } = req.body;
    const paymentInfo = {
      method: method || gateway || null,
      status: status || null,
      requestId: requestReference || null,
      gateway: gateway || method || null,
    };
    const updated = await updatePaymentInfo({ requestId, paymentInfo, callerId });
    if (!updated) {
      return res.status(404).json({ message: 'Request not found' });
    }
    return res.status(200).json({ success: true, data: updated, message: 'Payment status updated successfully' });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ success: false, message: 'You are not a party to this shipment request.' });
    }
    console.error('updatePaymentStatus error:', error);
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
}

export async function getPublicTrackingByNumber(req, res) {
  try {
    const { trackingNumber } = req.params;
    if (!trackingNumber) {
      return res.status(400).json({ success: false, message: 'Tracking number is required' });
    }
    const request = await getTrackingByNumber(trackingNumber);
    if (!request) {
      return res.status(404).json({ success: false, message: 'Invalid tracking number' });
    }
    return res.status(200).json({ success: true, data: request });
  } catch (error) {
    console.error('getPublicTrackingByNumber error:', error);
    return res.status(500).json({ success: false, message: 'Server error tracking shipment' });
  }
}

export async function getRequestDetails(req, res) {
  try {
    const { requestId } = req.params;
    const userId = req.user.id || req.user._id;
    const storedRequest = await getShipmentRequestById(requestId);
    if (!storedRequest) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }
    if (userId !== storedRequest.senderId && userId !== storedRequest.travelerId) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }
    const isTravelerViewer = userId !== storedRequest.senderId;
    const request = isTravelerViewer ? await travelerView(storedRequest) : storedRequest;
    return res.status(200).json({
      success: true,
      data: {
        _id: request.id,
        id: request.id,
        senderId: request.senderId,
        travelerId: request.travelerId,
        carrierId: request.travelerId,
        role: userId === request.senderId ? 'sender' : 'traveler',
        trackingNumber: request.trackingNumber,
        status: clientRequestStatus(request.status),
        workflowStatus: request.status,
        senderReceived: request.senderReceived === true,
        amount: request.amount,
        currency: request.currency,
        paymentCurrency: request.paymentCurrency || request.currency,
        // Without this the app fell back to its own maths for the traveler's earning.
        travelerPayout: request.travelerPayout,
        travelerPayoutCurrency: request.travelerPayoutCurrency,
        sender: request.sender || (request.senderId ? {
          id: request.senderId,
          _id: request.senderId,
          firstName: request.senderName?.split(' ')?.[0] || '',
          email: request.senderEmail,
        } : null),
        traveler: request.traveler || (request.travelerId ? {
          id: request.travelerId,
          _id: request.travelerId,
          firstName: request.travelerName?.split(' ')?.[0] || '',
          email: request.travelerEmail,
        } : null),
        carrier: request.traveler || (request.travelerId ? {
          id: request.travelerId,
          _id: request.travelerId,
          firstName: request.travelerName?.split(' ')?.[0] || '',
          email: request.travelerEmail,
        } : null),
        package: {
          description: request.package?.description,
          packageWeight: request.package?.packageWeight,
          fromCity: request.package?.fromCity,
          fromCountry: request.package?.fromCountry,
          toCity: request.package?.toCity,
          toCountry: request.package?.toCountry,
          category: request.package?.category,
          value: request.package?.value,
          receiverName: request.package?.receiverName,
          receiverPhone: request.package?.receiverPhone,
          receiverEmail: request.package?.receiverEmail,
          image: request.package?.image,
          images: request.package?.images || request.package?.packageImages || [],
          pickupAddress: request.package?.pickupAddress,
          deliveryAddress: request.package?.deliveryAddress,
        },
        payment: request.paymentInfo || {},
        insurance: request.insurance || false,
        insuranceCost: request.insuranceCost || 0,
        insurance_policy_id: request.insurancePolicyId || null,
        insurancePolicyId: request.insurancePolicyId || null,
        insurancePolicyData: request.insurancePolicyData || null,
        insurance_policy_data: request.insurancePolicyData || null,
        insuranceStatus: request.insuranceStatus || 'not_selected',
        insurance_status: request.insuranceStatus || 'not_selected',
        insuranceError: request.insuranceError || null,
        insurance_error: request.insuranceError || null,
        insurancePurchasedAt: request.insurancePurchasedAt || null,
        insurance_purchased_at: request.insurancePurchasedAt || null,
        dates: {
          created: request.createdAt,
          estimatedDeparture: request.estimatedDeparture,
          estimatedArrival: request.estimatedArrival,
          updated: request.updatedAt,
        },
      },
    });
  } catch (error) {
    console.error('getRequestDetails error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export const GetDetials = getRequestDetails;

export async function recentOrder(req, res) {
  try {
    const userId = req.user.id || req.user._id;
    const data = await listRecentOrdersForUser(userId);
    return res.status(200).json({
      message: data.length ? 'Successfully retrieved orders' : 'No orders found',
      success: true,
      error: false,
      data,
    });
  } catch (error) {
    console.error('recentOrder error:', error);
    return res.status(500).json({
      message: 'Internal server error',
      success: false,
      error: true,
    });
  }
}

export async function getCompletedRequests(req, res) {
  try {
    const userId = req.user?.id || req.user?._id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized', success: false });
    }
    const data = await listCompletedRequestsByUser(userId);
    return res.status(200).json({
      message: data.length ? 'Completed packages fetched successfully' : 'No completed packages found',
      success: true,
      error: false,
      data,
    });
  } catch (error) {
    console.error('getCompletedRequests error:', error);
    return res.status(500).json({ message: 'Internal server error', success: false });
  }
}

export async function uploadRequestImage(req, res) {
  try {
    const { requestId } = req.params;
    const senderId = req.user.id || req.user._id;
    let imageUrl = null;

    if (req.files?.senderProof || req.files?.image || req.files?.images) {
      const fileField = req.files.senderProof || req.files.image || req.files.images;
      const fileObj = Array.isArray(fileField) ? fileField[0] : fileField;
      if (fileObj?.data) {
        const mime = fileObj.mimetype || 'image/jpeg';
        imageUrl = `data:${mime};base64,${fileObj.data.toString('base64')}`;
      }
    } else if (req.body.senderProof || req.body.image) {
      imageUrl = req.body.senderProof || req.body.image;
      if (!imageUrl.startsWith('data:') && !imageUrl.startsWith('http')) {
        imageUrl = `data:image/jpeg;base64,${imageUrl}`;
      }
    }

    if (!imageUrl) {
      return res.status(400).json({ success: false, message: 'Image is required' });
    }

    const updated = await updateRequestImage({ requestId, senderId, imageUrl });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    return res.status(200).json({
      success: true,
      message: 'Request image uploaded successfully',
      data: updated,
    });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ success: false, message: error.message });
    }
    console.error('uploadRequestImage error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export async function updateRequestDates(req, res) {
  try {
    const { requestId } = req.params;
    const travelerId = req.user.id || req.user._id;
    const estimatedDeparture = req.body.estimatedDeparture ? new Date(req.body.estimatedDeparture) : null;
    const estimatedArrival = req.body.estimatedArrival ? new Date(req.body.estimatedArrival) : null;

    if (req.body.estimatedDeparture && Number.isNaN(estimatedDeparture.getTime())) {
      return res.status(400).json({ message: 'Invalid estimated departure date' });
    }
    if (req.body.estimatedArrival && Number.isNaN(estimatedArrival.getTime())) {
      return res.status(400).json({ message: 'Invalid estimated arrival date' });
    }

    const updatedRequest = await updateShipmentDates({
      requestId,
      travelerId,
      estimatedDeparture,
      estimatedArrival,
    });

    if (!updatedRequest) {
      return res.status(404).json({ message: 'Request not found' });
    }

    if (estimatedDeparture || estimatedArrival) {
      await createNotification({
        userId: updatedRequest.senderId,
        title: 'Shipment dates updated',
        body: 'Your traveler updated the shipment schedule.',
        type: 'shipment_dates',
        payload: { requestId: updatedRequest.id, estimatedDeparture, estimatedArrival },
      });
    }

    return res.status(200).json({
      message: 'Request dates updated successfully',
      data: updatedRequest,
      success: true,
      errors: false,
    });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ message: error.message });
    }
    if (error.code === 'INVALID_STATUS') {
      return res.status(400).json({ message: error.message });
    }
    console.error('updateRequestDates error:', error);
    return res.status(500).json({ message: 'Internal server error', error: error.message });
  }
}

export async function raiseDispute(req, res) {
  try {
    const { requestId } = req.params;
    const raisedBy = req.user.id || req.user._id;
    const { reason } = req.body;

    if (!reason) {
      return res.status(400).json({ success: false, message: 'Reason is required' });
    }

    const updated = await raiseShipmentDispute({ requestId, raisedBy, reason });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    return res.json({ success: true, message: 'Dispute raised successfully', data: updated });
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') {
      return res.status(403).json({ success: false, message: error.message });
    }
    if (error.code === 'DISPUTE_EXISTS') {
      return res.status(409).json({ success: false, message: error.message });
    }
    console.error('raiseDispute error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getDisputes(req, res) {
  try {
    const data = await listDisputedRequests();
    return res.status(200).json({
      message: data.length ? 'Disputes fetched successfully' : 'No disputes found',
      data,
      success: true,
      errors: false,
    });
  } catch (error) {
    console.error('getDisputes error:', error);
    return res.status(500).json({ message: 'Internal server error', error: error.message });
  }
}

export async function updateDispute(req, res) {
  try {
    const { id } = req.params;
    const { status, resolutionNote } = req.body;
    const validStatuses = ['open', 'resolved', 'rejected'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    const updated = await updateDisputeStatus({ requestId: id, status, resolutionNote });
    if (!updated) {
      return res.status(404).json({ message: 'Dispute not found' });
    }

    return res.status(200).json({
      message: 'Dispute updated successfully',
      data: updated,
    });
  } catch (error) {
    console.error('updateDispute error:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

export async function getNotifications(req, res) {
  try {
    const userId = req.user.id || req.user._id;
    const notifications = await listNotificationsForUser(userId);
    return res.status(200).json({
      success: true,
      data: { notifications },
      message: 'Notifications fetched successfully',
    });
  } catch (error) {
    console.error('getNotifications error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export async function markAllNotificationsAsRead(req, res) {
  try {
    const userId = req.user.id || req.user._id;
    await markAllNotificationsRead(userId);
    return res.status(200).json({
      success: true,
      message: 'All notifications marked as read',
    });
  } catch (error) {
    console.error('markAllNotificationsAsRead error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export async function markNotificationAsRead(req, res) {
  try {
    const { notificationId } = req.params;
    const userId = req.user.id || req.user._id;
    const notification = await markNotificationRead(notificationId, userId);
    if (!notification) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    return res.status(200).json({
      success: true,
      data: { notification },
      message: 'Notification marked as read',
    });
  } catch (error) {
    console.error('markNotificationAsRead error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
}

export async function getPublicTracking(req, res) {
  try {
    const { trackingNumber } = req.params;
    const request = await getTrackingByNumber(trackingNumber);
    if (!request) {
      return res.status(404).json({ success: false, message: 'Invalid tracking number' });
    }
    return res.status(200).json({ success: true, data: request });
  } catch (error) {
    console.error('getPublicTracking error:', error);
    return res.status(500).json({ success: false, message: 'Server error tracking shipment' });
  }
}

export async function downloadRequestPDF(req, res) {
  try {
    const { requestId } = req.params;
    const userId = req.user.id || req.user._id;
    const request = await getShipmentRequestById(requestId);

    if (!request) {
      return res.status(404).json({ success: false, message: 'Shipping request not found' });
    }
    if (userId !== request.senderId && userId !== request.travelerId) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const shippingData = {
      trackingNumber: request.trackingNumber || request.id,
      status: request.status || 'pending',
      sender: {
        name: request.senderName || 'Sender',
        phone: request.senderPhone || '',
      },
      package: {
        fromCity: request.package?.fromCity || '',
        fromCountry: request.package?.fromCountry || '',
        toCity: request.package?.toCity || '',
        toCountry: request.package?.toCountry || '',
        description: request.package?.description || 'General goods',
        packageWeight: request.package?.packageWeight || 0,
        category: request.package?.category || 'General',
        value: request.package?.value || request.amount || 0,
        receiverName: request.package?.receiverName || '',
        receiverPhone: request.package?.receiverPhone || '',
        receiverEmail: request.package?.receiverEmail || '',
      },
      traveler: { name: request.travelerName || 'Traveler' },
      trip: { travelMeans: request.trip?.travelMeans || request.trip?.transportMode || 'N/A' },
      estimatedDeparture: request.trip?.departureDate || null,
      estimatedArrival: request.trip?.arrivalDate || null,
      insurance: Boolean(request.insurance),
      insuranceCost: request.insuranceCost || 0,
      inspection: request.inspection || {},
    };

    const [activityResult, chatResult] = await Promise.all([
      query(
        `select event_type, status, previous_status, actor_user_id, metadata, created_at
         from public.operational_records where entity_type = 'shipment_request' and entity_id = $1
         order by created_at`,
        [requestId],
      ).catch(() => ({ rows: [] })),
      request.conversationId
        ? query(
            `select m.sender_id, concat_ws(' ', p.first_name, p.last_name) as sender_name,
                    m.content, m.metadata, m.created_at
             from public.messages m
             left join public.profiles p on p.id = m.sender_id
             where m.conversation_id = $1 order by m.created_at`,
            [request.conversationId],
          ).catch(() => ({ rows: [] }))
        : Promise.resolve({ rows: [] }),
    ]);
    shippingData.activity = activityResult.rows;
    shippingData.chatMessages = chatResult.rows;

    const pdfBuffer = await generateShippingLabelPDF(shippingData);
    const filename = `bago-label-${shippingData.trackingNumber}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.end(pdfBuffer);

    // Fire-and-forget: email the label to the requester
    const recipientEmail = userId === request.senderId ? request.senderEmail : request.travelerEmail;
    const recipientName  = userId === request.senderId ? request.senderName  : request.travelerName;
    if (recipientEmail) {
      sendShipmentLabelEmail({
        toEmail: recipientEmail,
        toName: recipientName,
        trackingNumber: shippingData.trackingNumber,
        requestId,
        pdfBuffer,
      }).catch(err => console.warn('Shipment label email failed (non-fatal):', err.message));
    }
  } catch (error) {
    console.error('downloadRequestPDF error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: 'An unexpected error occurred while generating your shipping label.' });
    }
    return res.end();
  }
}

// Authenticated traveler submits the 4-digit handover PIN shown by the sender or receiver.
export async function redeemHandoverQR(req, res) {
  try {
    const { requestId } = req.params;
    const { pin } = req.body;
    const travelerId = req.user?.id || req.user?._id;

    if (!pin || !/^\d{4}$/.test(String(pin))) {
      return res.status(400).json({ success: false, message: 'PIN must be exactly 4 digits' });
    }

    const updated = await redeemHandoverToken({ requestId, pin: String(pin), travelerId });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    // Bago Rewards: first-shipment credit, cashback and referral milestones.
    // No-op unless rewards_v2 is on; never blocks the confirmation.
    await onShipmentCompleted(requestId).catch((error) =>
      console.warn(`Rewards on completion failed for ${requestId}: ${error.message}`));

    try {
      await createNotification({
        userId: updated.travelerId,
        title: 'Funds available',
        body: `Handover PIN accepted. Your funds are now available for ${updated.trackingNumber || updated.id}.`,
        type: 'escrow_release',
        payload: { requestId: updated.id },
      });
      await sendPushNotification(
        updated.travelerId,
        'Funds available',
        'Handover PIN accepted. Your earnings are now credited.',
        { type: 'escrow_release', requestId: updated.id },
      );
      await createNotification({
        userId: updated.senderId,
        title: 'Delivery confirmed',
        body: `Your package was handed over. Tracking: ${updated.trackingNumber || updated.id}.`,
        type: 'shipment_status',
        payload: { requestId: updated.id, status: 'completed' },
      });
    } catch (notifErr) {
      console.error('redeemHandoverQR notification error:', notifErr);
    }

    return res.status(200).json({
      success: true,
      message: 'Handover confirmed. Escrow released and traveler wallet credited.',
      data: updated,
    });
  } catch (error) {
    const statusMap = {
      UNAUTHORIZED: 403,
      NOT_FOUND: 404,
      ALREADY_USED: 409,
      INVALID_STATUS: 422,
      WRONG_PIN: 400,
      TOO_MANY_ATTEMPTS: 429,
      NO_PIN: 400,
    };
    const status = statusMap[error.code] || 500;
    return res.status(status).json({ success: false, message: error.message });
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/bago/request/:requestId
// Sender or traveler can delete a rejected/cancelled request from their history.
// Senders may also remove an unpaid draft; its unused package record is cleaned
// up in the same transaction.
// ---------------------------------------------------------------------------
export async function deleteRequestFromHistory(req, res) {
  try {
    const { requestId } = req.params;
    const userId = req.user?.id;

    const request = await getShipmentRequestById(requestId);
    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    const isSender   = String(request.senderId)   === String(userId);
    const isTraveler = String(request.travelerId)  === String(userId);
    if (!isSender && !isTraveler) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const normalizedStatus = request.status?.toLowerCase();
    const normalizedPaymentStatus = String(request.paymentStatus || request.payment_status || '').toLowerCase();
    const isUnpaidDraft = isSender && (
      normalizedStatus === 'draft' ||
      ['pending_payment', 'payment_pending', 'unpaid'].includes(normalizedPaymentStatus)
    );
    const deletable = ['rejected', 'cancelled', 'canceled'];
    if (!deletable.includes(normalizedStatus) && !isUnpaidDraft) {
      return res.status(422).json({
        success: false,
        message: 'Only unpaid drafts, rejected, or cancelled requests can be deleted',
      });
    }

    await withTransaction(async (client) => {
      await client.query(`DELETE FROM public.shipment_requests WHERE id = $1`, [requestId]);
      if (isUnpaidDraft && request.packageId) {
        await client.query(
          `DELETE FROM public.packages WHERE id = $1 AND user_id = $2`,
          [request.packageId, userId],
        );
      }
    });

    return res.status(200).json({ success: true, message: 'Request removed from history' });
  } catch (err) {
    console.error('deleteRequestFromHistory error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
}
