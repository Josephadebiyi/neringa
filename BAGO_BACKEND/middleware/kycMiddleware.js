import { getBusinessRestrictionState } from '../services/businessRestrictionService.js';

/**
 * KYC Verification Middleware
 * Ensures user is KYC verified before accessing sensitive endpoints
 */
export const requireKycVerification = (req, res, next) => {
  try {
    const user = req.user;

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated',
        code: 'NOT_AUTHENTICATED',
      });
    }

    // Business accounts are fully usable (no KYC gate) during their 14-day
    // grace period — see services/businessRestrictionService.js.
    const restriction = getBusinessRestrictionState(user);
    if (restriction.graceActive) {
      return next();
    }

    const kycStatus = String(user.kycStatus || user.kyc_status || '')
      .trim()
      .toLowerCase();
    const hasPassedKyc = ['approved', 'verified', 'completed'].includes(kycStatus);

    // Check if user is KYC verified
    if (!hasPassedKyc) {
      if (restriction.restricted) {
        return res.status(403).json({
          success: false,
          message: 'Your business account is restricted. Complete KYC and business document verification to restore access.',
          code: 'BUSINESS_ACCOUNT_RESTRICTED',
          kycStatus: kycStatus || user.kycStatus,
        });
      }
      return res.status(403).json({
        success: false,
        message: `KYC verification required. Current status: ${kycStatus || 'not_started'}`,
        code: 'VERIFICATION_REQUIRED',
        kycStatus: kycStatus || user.kycStatus,
      });
    }

    // User is verified, proceed to next middleware/controller
    next();
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error checking KYC verification',
      error: error.message,
    });
  }
};

/** Booking and payment never inherit the business onboarding grace period. */
export const requireBookingKyc = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, code: 'NOT_AUTHENTICATED', message: 'User not authenticated' });
  }
  const status = String(req.user.kycStatus || req.user.kyc_status || '').trim().toLowerCase();
  if (!['approved', 'verified', 'completed'].includes(status)) {
    return res.status(403).json({ success: false, code: 'VERIFICATION_REQUIRED', kycStatus: status || 'not_started', message: 'Complete approved identity verification before booking or paying for a shipment.' });
  }
  return next();
};
