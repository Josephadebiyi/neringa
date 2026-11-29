import { resend } from './resendClient.js';

/**
 * Email Notification Service for Shipping Status Changes
 * Sends professional HTML emails using Resend
 */

const BAGO_BANNER_URL = process.env.BAGO_BANNER_URL || 'https://neringa.onrender.com/email-banner.png';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://sendwithbago.com';

/**
 * Generate standard Bago OTP email HTML
 */
export function generateOtpEmailHtml({ firstName, otp, subtitle, expiryNote, language = 'en' }) {
  const copy = {
    en: { hi: 'Hi', expiry: 'This code expires in 1 hour.', ignore: 'If you did not request this, you can safely ignore this email.', title: 'Verify Your Account' },
    de: { hi: 'Hallo', expiry: 'Dieser Code läuft in 1 Stunde ab.', ignore: 'Wenn Sie dies nicht angefordert haben, können Sie diese E-Mail ignorieren.', title: 'Konto bestätigen' },
    fr: { hi: 'Bonjour', expiry: 'Ce code expire dans 1 heure.', ignore: "Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.", title: 'Vérifiez votre compte' },
    es: { hi: 'Hola', expiry: 'Este código caduca en 1 hora.', ignore: 'Si no solicitaste esto, puedes ignorar este correo.', title: 'Verifica tu cuenta' },
    pt: { hi: 'Olá', expiry: 'Este código expira em 1 hora.', ignore: 'Se não solicitou isto, pode ignorar este e-mail.', title: 'Verifique a sua conta' },
    it: { hi: 'Ciao', expiry: 'Questo codice scade tra 1 ora.', ignore: 'Se non hai richiesto questa operazione, puoi ignorare questa e-mail.', title: 'Verifica il tuo account' },
  };
  const text = copy[language] || copy.en;
  const content = `
    <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
      ${text.hi} <strong style="color:#111827;">${firstName}</strong>,
    </p>
    <p style="margin:0 0 24px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
      ${subtitle}
    </p>
    <div style="text-align:center; margin:28px 0;">
      <div style="display:inline-block; background:#f3f0ff; border:2px solid #5240E8; border-radius:12px; padding:18px 36px;">
        <span style="font-size:36px; font-weight:900; letter-spacing:12px; color:#5240E8; font-family:monospace;">${otp}</span>
      </div>
    </div>
    <p style="margin:0 0 8px; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; text-align:center;">${expiryNote || text.expiry}</p>
    <p style="margin:16px 0 0; font-family:Arial, sans-serif; font-size:13px; color:#9ca3af; text-align:center;">${text.ignore}</p>
  `;
  return generateEmailTemplate(text.title, content);
}

/**
 * Send welcome email after user signup
 */
export async function sendWelcomeEmail(userEmail, userName, signupMethod = 'email') {
  [userEmail, userName, signupMethod] = [userEmail, userName, signupMethod].map(neutralizeMarkup);
  if (!resend) {
    console.warn('⚠️ Email service not configured');
    return false;
  }

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${userName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Welcome to <strong>Bago</strong>! 🎉 We're thrilled to have you join our community-powered shipping platform.
      </p>
      <p style="font-size:14px;line-height:1.6;">Bago signup rewards are promotional shipping credits, not withdrawable cash. Complete identity verification to unlock an eligible welcome bonus. Once awarded, a separate email confirms the exact amount, currency and expiry. At checkout, credits can cover only the eligible share of Bago's service fee; the remaining delivery charge needs another payment method. Campaign eligibility, limits and fraud checks apply. See Profile → Bago Rewards for your current offer and terms.</p>
      <div style="background:#f0f9ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 12px; font-size:14px; color:#111827; font-weight:600;">What's Next?</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>Complete your profile and KYC verification</li>
          <li>Browse available travelers for your shipping needs</li>
          <li>Post your travel plans and earn by delivering packages</li>
          <li>Join our secure escrow-protected marketplace</li>
        </ul>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        ${signupMethod === 'google' ? 'You signed up using Google. ' : ''}Your account is ready to use!
      </p>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        If you have any questions, our support team is here to help.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: '🎉 Welcome to Bago - Your Journey Starts Here!',
      html: generateEmailTemplate('Welcome to Bago!', content, 'Get Started', `${FRONTEND_URL}/dashboard`),
    });

    console.log(`✅ Sent welcome email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send welcome email:', error);
    return false;
  }
}

/**
 * Send email when user account is banned/restricted
 */
export async function sendAccountBannedEmail(userEmail, userName, reason = 'policy violation') {
  [userEmail, userName, reason] = [userEmail, userName, reason].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${userName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        We regret to inform you that your Bago account has been temporarily restricted.
      </p>
      <div style="background:#fef2f2; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #ef4444;">
        <p style="margin:0 0 12px; font-size:14px; color:#991b1b; font-weight:600;">Reason for Restriction</p>
        <p style="margin:0; font-size:14px; color:#374151;">${reason}</p>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        During this period, you won't be able to:
      </p>
      <ul style="margin:0 0 18px; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
        <li>Create new shipping requests</li>
        <li>Post new trips</li>
        <li>Access marketplace features</li>
      </ul>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        If you believe this is a mistake, please contact our support team immediately. We're here to help resolve any issues.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Security <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: '⚠️ Your Bago Account Has Been Restricted',
      html: generateEmailTemplate('Account Restricted', content, 'Contact Support', `${FRONTEND_URL}/support`),
    });

    console.log(`✅ Sent account banned email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send account banned email:', error);
    return false;
  }
}

/**
 * Send email when user account is unblocked
 */
export async function sendAccountUnblockedEmail(userEmail, userName) {
  [userEmail, userName] = [userEmail, userName].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${userName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Great news! Your Bago account has been successfully reactivated. 🎉
      </p>
      <div style="background:#ecfdf5; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #10b981;">
        <p style="margin:0 0 12px; font-size:14px; color:#065f46; font-weight:600;">Your Account is Now Active</p>
        <p style="margin:0; font-size:14px; color:#374151;">You now have full access to all Bago features and can resume your activities.</p>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        You can now:
      </p>
      <ul style="margin:0 0 18px; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
        <li>Send and receive packages</li>
        <li>Post travel trips</li>
        <li>Access your wallet and transactions</li>
        <li>Use all marketplace features</li>
      </ul>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Thank you for your patience. We're excited to have you back!
      </p>
    `;

    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: '✅ Your Bago Account is Active Again!',
      html: generateEmailTemplate('Account Reactivated', content, 'Go to Dashboard', `${FRONTEND_URL}/dashboard`),
    });

    console.log(`✅ Sent account unblocked email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send account unblocked email:', error);
    return false;
  }
}

/**
 * Send notification to receiver when shipping starts
 */
export async function sendReceiverShippingStartedEmail(receiverEmail, receiverName, senderName, packageDetails, trackingNumber, externalTracking = null) {
  [receiverEmail, receiverName, senderName, packageDetails, trackingNumber, externalTracking] = [receiverEmail, receiverName, senderName, packageDetails, trackingNumber, externalTracking].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${receiverName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        <strong>${senderName}</strong> is sending you a package via Bago! 📦
      </p>
      <div style="background:#f0f9ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #3b82f6;">
        <p style="margin:0 0 12px; font-size:14px; color:#1e40af; font-weight:600;">Package Details</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;">${packageDetails}</p>
        <p style="margin:0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#3b82f6;">${trackingNumber}</strong></p>
      </div>
      ${buildExternalTrackingBlock(externalTracking)}
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        The package is currently in transit. You'll receive updates as it progresses toward delivery.
      </p>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Please ensure you're available to receive the package upon arrival.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: receiverEmail,
      subject: `📦 Package On The Way - ${trackingNumber}`,
      html: generateEmailTemplate('Package En Route to You', content, 'Track Package', `${FRONTEND_URL}/track?number=${trackingNumber}`),
    });

    console.log(`✅ Sent receiver notification email to ${receiverEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send receiver notification email:', error);
    return false;
  }
}

/**
 * Send notification to receiver when a traveler accepts the shipment
 */
export async function sendReceiverShipmentAcceptedEmail(receiverEmail, receiverName, senderName, travelerName, packageDetails, trackingNumber) {
  [receiverEmail, receiverName, senderName, travelerName, packageDetails, trackingNumber] = [receiverEmail, receiverName, senderName, travelerName, packageDetails, trackingNumber].map(neutralizeMarkup);
  if (!resend || !receiverEmail) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${receiverName || 'there'}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        <strong>${senderName || 'A sender'}</strong> is sending you a package with Bago. A verified traveler, <strong>${travelerName || 'your traveler'}</strong>, has accepted the shipment.
      </p>
      <div style="background:#f6f3ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 12px; font-size:14px; color:#3721a8; font-weight:600;">Shipment Details</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;">${packageDetails || 'Your package'}</p>
        <p style="margin:0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#5240E8;">${trackingNumber}</strong></p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        You can use the tracking link below to follow the shipment as it moves toward delivery.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: receiverEmail,
      subject: `📦 Your Bago shipment is confirmed - ${trackingNumber}`,
      html: generateEmailTemplate('Shipment Confirmed', content, 'Track Package', `${FRONTEND_URL}/track?number=${trackingNumber}`),
    });

    console.log(`✅ Sent receiver accepted email to ${receiverEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send receiver accepted email:', error);
    return false;
  }
}

// Renders the "External Tracking" block spliced into shipment-update emails
// when a business has attached a third-party carrier's tracking number.
// Never replaces the Bago tracking number shown above it — always additive.
// carrierName (from a business's freeform "Other" carrier name) and
// trackingNumber are user-controlled and land in emails sent to a different
// party (the sender) — always HTML-escape them before interpolation.
// Names, package descriptions, trip details and reasons are typed by users and
// often land in emails sent to someone else. Neutralise markup in every text
// argument so nobody can inject links, buttons or hidden HTML. Only <, > and "
// are replaced, so plain-text subjects and email addresses stay as they are.
function neutralizeMarkup(value) {
  if (typeof value === 'string') {
    return value.replace(/[<>"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
  }
  if (Array.isArray(value)) return value.map(neutralizeMarkup);
  if (value && typeof value === 'object' && !Buffer.isBuffer(value) && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, typeof entry === 'string' ? neutralizeMarkup(entry) : entry]));
  }
  return value;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildExternalTrackingBlock(externalTracking) {
  if (!externalTracking?.trackingNumber) return '';
  const carrierName = escapeHtml(externalTracking.carrierName);
  const trackingNumber = escapeHtml(externalTracking.trackingNumber);
  const { url } = externalTracking;
  const trackButton = url
    ? `<p style="margin:12px 0 0;"><a href="${url}" style="display:inline-block; background:#5240E8; color:#ffffff; text-decoration:none; padding:8px 16px; border-radius:8px; font-size:12px; font-weight:600;">Track with ${carrierName}</a></p>`
    : '';
  return `
    <div style="background:#f9fafb; padding:16px; border-radius:8px; margin:12px 0 20px; border-left:4px solid #6b7280;">
      <p style="margin:0 0 8px; font-size:13px; color:#374151; font-weight:600;">EXTERNAL CARRIER TRACKING</p>
      <p style="margin:0; font-size:13px; color:#6b7280;">Provider: <strong style="color:#111827;">${carrierName}</strong></p>
      <p style="margin:4px 0 0; font-size:13px; color:#6b7280;">Tracking Number: <strong style="color:#111827;">${trackingNumber}</strong></p>
      ${trackButton}
    </div>
  `;
}

/**
 * Generate HTML email template
 */
function generateEmailTemplate(title, content, ctaText = null, ctaLink = null) {
  return `
<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bago — ${title}</title>
</head>
<body style="margin:0; padding:0; background-color:#f3f4f6; font-family: Arial, sans-serif;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="min-width:100%; background-color:#f3f4f6; padding:32px 0;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="max-width:600px; width:100%; background:#ffffff; border-radius:12px; box-shadow:0 8px 30px rgba(0,0,0,0.06); overflow:hidden;">

          <!-- Brand banner -->
          <tr>
            <td align="center" style="padding:0; margin:0; background:#2B0EA8;">
              <a href="${FRONTEND_URL}" target="_blank" style="text-decoration:none; display:block; line-height:0; font-size:0;">
                <img src="${BAGO_BANNER_URL}"
                  alt="Bago — Send More. Travel Smarter. Earn Along the Way."
                  width="600"
                  style="display:block; width:100%; max-width:600px; height:auto; border:0;"
                />
              </a>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 12px; font-family:Arial, sans-serif; font-size:22px; color:#111827; font-weight:700;">${title}</h1>
              ${content}
              ${ctaText && ctaLink ? `
              <div style="margin:28px 0; text-align:center;">
                <a href="${ctaLink}" style="display:inline-block; padding:14px 32px; background:#5240E8; color:#ffffff; text-decoration:none; border-radius:8px; font-weight:600; font-size:15px;">
                  ${ctaText}
                </a>
              </div>
              ` : ''}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:24px 24px 20px; background:#fbfbfe; text-align:center; font-family:Arial, sans-serif; font-size:12px; color:#9ca3af;">
              <div style="max-width:520px; margin:0 auto;">
                <p style="margin:0 0 12px; font-family:Arial, sans-serif; font-size:11px; color:#9ca3af;">Get the Bago app</p>
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:0 auto;">
                  <tr>
                    <td style="padding-right:6px; vertical-align:middle;">
                      <a href="https://apps.apple.com/ng/app/bago/id6758903056" target="_blank" style="display:inline-block; text-decoration:none;">
                        <img src="https://sendwithbago.com/app-store.svg" alt="Download on the App Store" width="120" height="40" style="display:block; border:0;"/>
                      </a>
                    </td>
                    <td style="padding-left:6px; vertical-align:middle;">
                      <a href="https://play.google.com/store/apps/details?id=com.deracali.boltexponativewind&amp;hl=es_US" target="_blank" style="display:inline-block; text-decoration:none;">
                        <img src="https://sendwithbago.com/google-play.svg" alt="Get it on Google Play" width="135" height="40" style="display:block; border:0;"/>
                      </a>
                    </td>
                  </tr>
                </table>
                <div style="margin-top:16px; margin-bottom:6px;">Need help? Visit our <a href="${FRONTEND_URL}/help" style="color:#5240E8; text-decoration:none;">Help Center</a>.</div>
                <div style="margin-top:8px;">© ${new Date().getFullYear()} Bago. All rights reserved.</div>
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}

function formatMoney(amount, currency = 'USD') {
  const value = Number(amount || 0);
  return `${String(currency || 'USD').toUpperCase()} ${Number.isFinite(value) ? value.toFixed(2) : '0.00'}`;
}

export async function sendWithdrawalSubmittedEmail(userEmail, userName, { amount, currency, reference, method } = {}) {
  [userEmail, userName, currency, reference, method] = [userEmail, userName, currency, reference, method].map(neutralizeMarkup);
  if (!resend || !userEmail) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const displayAmount = formatMoney(amount, currency);
    const methodText = method ? String(method).replace(/_/g, ' ') : 'your payout account';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        We have received your withdrawal request for <strong>${displayAmount}</strong>. It is now being processed.
      </p>
      <div style="background:#eff6ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0; font-size:14px; color:#374151; line-height:1.6;">
          Funds should reach ${methodText} within <strong>2-3 working days</strong>. We will email you again once the withdrawal has been processed.
        </p>
      </div>
      ${reference ? `<p style="margin:0; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; line-height:1.6;">Reference: <strong>${reference}</strong></p>` : ''}
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: 'Withdrawal request received',
      html: generateEmailTemplate('Withdrawal Request Received', content, 'Open Bago App', FRONTEND_URL),
    });
    console.log(`✅ Sent withdrawal submitted email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send withdrawal submitted email:', error);
    return false;
  }
}

export async function sendWithdrawalProcessedEmail(userEmail, userName, { amount, currency, reference, method } = {}) {
  [userEmail, userName, currency, reference, method] = [userEmail, userName, currency, reference, method].map(neutralizeMarkup);
  if (!resend || !userEmail) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const displayAmount = formatMoney(amount, currency);
    const methodText = method ? String(method).replace(/_/g, ' ') : 'your payout account';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your withdrawal of <strong>${displayAmount}</strong> has been processed.
      </p>
      <div style="background:#f0fdf4; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #22c55e;">
        <p style="margin:0; font-size:14px; color:#374151; line-height:1.6;">
          The funds have been sent to ${methodText}. Depending on your bank or payout provider, it may still take a short while to appear in your account.
        </p>
      </div>
      ${reference ? `<p style="margin:0; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; line-height:1.6;">Reference: <strong>${reference}</strong></p>` : ''}
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: 'Withdrawal processed',
      html: generateEmailTemplate('Withdrawal Processed', content, 'Open Bago App', FRONTEND_URL),
    });
    console.log(`✅ Sent withdrawal processed email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send withdrawal processed email:', error);
    return false;
  }
}

/**
 * Send email notification for request accepted
 */
export async function sendRequestAcceptedEmail(senderEmail, senderName, travelerName, packageDetails, trackingNumber, externalTracking = null) {
  [senderEmail, senderName, travelerName, packageDetails, trackingNumber, externalTracking] = [senderEmail, senderName, travelerName, packageDetails, trackingNumber, externalTracking].map(neutralizeMarkup);
  if (!resend) {
    console.warn('⚠️ Email service not configured');
    return false;
  }

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${senderName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Great news! Your shipping request has been accepted by <strong>${travelerName}</strong>.
      </p>
      <div style="background:#f9fafb; padding:16px; border-radius:8px; margin:20px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 8px; font-size:13px; color:#6b7280; font-weight:600;">PACKAGE DETAILS</p>
        <p style="margin:0; font-size:14px; color:#111827;">${packageDetails}</p>
        ${trackingNumber ? `<p style="margin:8px 0 0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#5240E8;">${trackingNumber}</strong></p>` : ''}
      </div>
      ${buildExternalTrackingBlock(externalTracking)}
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        You can now communicate with your traveler and track your shipment in real-time.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: senderEmail,
      subject: `✅ Your Shipping Request Has Been Accepted!`,
      html: generateEmailTemplate('Request Accepted', content, 'Track Shipment', `${FRONTEND_URL}/track?number=${trackingNumber || ''}`),
    });

    console.log(`✅ Sent request accepted email to ${senderEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send request accepted email:', error);
    return false;
  }
}

/**
 * Send email notification for in-transit status
 */
export async function sendInTransitEmail(senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking = null) {
  [senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking] = [senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${senderName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your package is now in transit! 🚀
      </p>
      <div style="background:#f0f9ff; padding:16px; border-radius:8px; margin:20px 0; border-left:4px solid #3b82f6;">
        <p style="margin:0 0 8px; font-size:13px; color:#1e40af; font-weight:600;">📦 SHIPMENT UPDATE</p>
        <p style="margin:0; font-size:14px; color:#111827;">${packageDetails}</p>
        ${location ? `<p style="margin:8px 0 0; font-size:13px; color:#6b7280;">Current Location: <strong>${location}</strong></p>` : ''}
        <p style="margin:8px 0 0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#3b82f6;">${trackingNumber}</strong></p>
      </div>
      ${buildExternalTrackingBlock(externalTracking)}
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your traveler has started the journey. You'll receive updates as your package progresses.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: senderEmail,
      subject: `🚀 Your Package is In Transit - ${trackingNumber}`,
      html: generateEmailTemplate('Package In Transit', content, 'Track Shipment', `${FRONTEND_URL}/track?number=${trackingNumber}`),
    });

    console.log(`✅ Sent in-transit email to ${senderEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send in-transit email:', error);
    return false;
  }
}

/**
 * Send email notification for out for delivery status
 */
export async function sendOutForDeliveryEmail(senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking = null) {
  [senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking] = [senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${senderName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Exciting news! Your package is out for delivery! 📬
      </p>
      <div style="background:#fef3c7; padding:16px; border-radius:8px; margin:20px 0; border-left:4px solid #f59e0b;">
        <p style="margin:0 0 8px; font-size:13px; color:#92400e; font-weight:600;">📬 DELIVERY IN PROGRESS</p>
        <p style="margin:0; font-size:14px; color:#111827;">${packageDetails}</p>
        ${location ? `<p style="margin:8px 0 0; font-size:13px; color:#6b7280;">Delivery Location: <strong>${location}</strong></p>` : ''}
        <p style="margin:8px 0 0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#f59e0b;">${trackingNumber}</strong></p>
      </div>
      ${buildExternalTrackingBlock(externalTracking)}
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your traveler is on the way to deliver your package. Make sure your recipient is available!
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: senderEmail,
      subject: `📬 Out for Delivery - ${trackingNumber}`,
      html: generateEmailTemplate('Out for Delivery', content, 'Track Shipment', `${FRONTEND_URL}/track?number=${trackingNumber}`),
    });

    console.log(`✅ Sent out-for-delivery email to ${senderEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send out-for-delivery email:', error);
    return false;
  }
}

/**
 * Send email notification for delivery completed
 */
export async function sendDeliveryCompletedEmail(senderEmail, senderName, packageDetails, trackingNumber, externalTracking = null) {
  [senderEmail, senderName, packageDetails, trackingNumber, externalTracking] = [senderEmail, senderName, packageDetails, trackingNumber, externalTracking].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${senderName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        🎉 Great news! Your package has been successfully delivered!
      </p>
      <div style="background:#ecfdf5; padding:16px; border-radius:8px; margin:20px 0; border-left:4px solid #10b981;">
        <p style="margin:0 0 8px; font-size:13px; color:#065f46; font-weight:600;">✅ DELIVERY COMPLETED</p>
        <p style="margin:0; font-size:14px; color:#111827;">${packageDetails}</p>
        <p style="margin:8px 0 0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#10b981;">${trackingNumber}</strong></p>
      </div>
      ${buildExternalTrackingBlock(externalTracking)}
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Please confirm receipt in the app to release payment to your traveler. If there are any issues, you can raise a dispute within 48 hours.
      </p>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; line-height:1.6;">
        Thank you for using Bago! We hope to serve you again soon.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: senderEmail,
      subject: `🎉 Package Delivered Successfully - ${trackingNumber}`,
      html: generateEmailTemplate('Delivery Completed', content, 'Confirm Receipt', `${FRONTEND_URL}/dashboard`),
    });

    console.log(`✅ Sent delivery completed email to ${senderEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send delivery completed email:', error);
    return false;
  }
}

/**
 * Send email notification for request rejected
 */
export async function sendRequestRejectedEmail(senderEmail, senderName, travelerName, packageDetails) {
  [senderEmail, senderName, travelerName, packageDetails] = [senderEmail, senderName, travelerName, packageDetails].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${senderName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Unfortunately, your shipping request was not accepted by <strong>${travelerName}</strong>.
      </p>
      <div style="background:#fef2f2; padding:16px; border-radius:8px; margin:20px 0; border-left:4px solid #ef4444;">
        <p style="margin:0 0 8px; font-size:13px; color:#991b1b; font-weight:600;">PACKAGE DETAILS</p>
        <p style="margin:0; font-size:14px; color:#111827;">${packageDetails}</p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Don't worry! You can browse other available travelers and send your request to someone else.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: senderEmail,
      subject: `Shipping Request Update`,
      html: generateEmailTemplate('Request Not Accepted', content, 'Find Other Travelers', `${FRONTEND_URL}/search`),
    });

    console.log(`✅ Sent request rejected email to ${senderEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send request rejected email:', error);
    return false;
  }
}

/**
 * Send email when trip is approved by admin
 */
export async function sendTripApprovedEmail(userEmail, userName, trip) {
  [userEmail, userName, trip] = [userEmail, userName, trip].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${userName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        🎉 Great news! Your trip has been approved and is now live on Bago!
      </p>
      <div style="background:#ecfdf5; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #10b981;">
        <p style="margin:0 0 12px; font-size:14px; color:#065f46; font-weight:600;">✅ TRIP DETAILS</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>From:</strong> ${trip.fromLocation || trip.fromCity || trip.from || 'N/A'}${trip.fromCountry ? ', ' + trip.fromCountry : ''}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>To:</strong> ${trip.toLocation || trip.toCity || trip.to || 'N/A'}${trip.toCountry ? ', ' + trip.toCountry : ''}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Departure:</strong> ${trip.departureDate ? new Date(trip.departureDate).toLocaleDateString() : 'N/A'}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Price:</strong> ${trip.pricePerKg ?? 'N/A'} ${trip.currency || 'USD'} per kg</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Available Space:</strong> ${trip.availableKg ?? trip.capacity ?? 'N/A'} kg</p>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your trip is now visible to senders looking for travelers. You'll receive notifications when someone sends you a shipping request.
      </p>
      ${trip.id ? `
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border:1px dashed #d1d5db;">
        <p style="margin:0 0 10px; font-size:14px; color:#111827; font-weight:600;">📤 Share this trip with family & friends</p>
        <p style="margin:0 0 12px; font-size:13px; color:#374151; line-height:1.5;">
          Anyone with this link can view your trip and book a delivery on it directly — copy and share it however you like (WhatsApp, SMS, email).
        </p>
        <p style="margin:0; padding:12px 14px; background:#ffffff; border:1px solid #e5e7eb; border-radius:6px; font-family:monospace; font-size:13px; color:#5240E8; word-break:break-all;">${FRONTEND_URL}/trip/${trip.id}</p>
      </div>
      ` : ''}
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Good luck with your trip and happy travels! 🌍
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Trips <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: '✅ Your Trip Has Been Approved!',
      html: generateEmailTemplate('Trip Approved', content, 'View & Share My Trip', trip.id ? `${FRONTEND_URL}/trip/${trip.id}` : `${FRONTEND_URL}/dashboard`),
    });

    console.log(`✅ Sent trip approved email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send trip approved email:', error);
    return false;
  }
}

/**
 * Send notification to admin when a new trip is submitted
 */
export async function sendNewTripAdminNotification(adminEmail, travelerName, trip) {
  [adminEmail, travelerName, trip] = [adminEmail, travelerName, trip].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        A new trip has been submitted and requires verification.
      </p>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 12px; font-size:14px; color:#111827; font-weight:600;">NEW TRIP DETAILS</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Traveler:</strong> ${travelerName}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Route:</strong> ${trip.fromLocation || trip.from || 'N/A'} → ${trip.toLocation || trip.to || 'N/A'}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Departure:</strong> ${trip.departureDate ? new Date(trip.departureDate).toLocaleDateString() : 'N/A'}</p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Please log in to the Admin Dashboard to review the travel documents and verify this trip.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Admin <admin@sendwithbago.com>',
      to: adminEmail,
      subject: '🔔 New Trip Pending Verification',
      html: generateEmailTemplate('New Trip Verification Required', content, 'Review Trip', `${process.env.ADMIN_URL || FRONTEND_URL + '/admin'}/trips`),
    });

    return true;
  } catch (error) {
    console.error('❌ Failed to send admin notification:', error);
    return false;
  }
}

export async function sendWithdrawalAdminNotification(adminEmail, { userName, userEmail, amount, currency, method, reference }) {
  [userName, userEmail, currency, method, reference] = [userName, userEmail, currency, method, reference].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        A user has submitted a withdrawal request that requires your approval before funds are sent.
      </p>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 12px; font-size:14px; color:#111827; font-weight:600;">WITHDRAWAL DETAILS</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>User:</strong> ${userName} (${userEmail})</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Amount:</strong> ${currency} ${Number(amount).toFixed(2)}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Method:</strong> ${method}</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Reference:</strong> ${reference}</p>
      </div>
      <p style="margin:0; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Log in to the Admin Dashboard → Withdrawals to review and approve or reject this request.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago Admin <admin@sendwithbago.com>',
      to: adminEmail,
      subject: `💸 Withdrawal Request — ${currency} ${Number(amount).toFixed(2)} via ${method}`,
      html: generateEmailTemplate('Withdrawal Pending Approval', content, 'Review Withdrawal', `${process.env.ADMIN_URL || FRONTEND_URL + '/admin'}/withdrawals`),
    });
    return true;
  } catch (error) {
    console.error('Failed to send withdrawal admin notification:', error);
    return false;
  }
}

export async function sendBookingConfirmedSenderEmail(senderEmail, senderName, { route, amount, currency, reference }) {
  [senderEmail, senderName, route, currency, reference] = [senderEmail, senderName, route, currency, reference].map(neutralizeMarkup);
  if (!resend || !senderEmail) return false;
  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi ${senderName || 'there'}, your payment is confirmed and your shipping request has been sent to the traveler.
        We'll let you know as soon as they accept it.
      </p>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Route:</strong> ${route}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Paid:</strong> ${currency} ${Number(amount).toFixed(2)}</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Payment reference:</strong> ${reference}</p>
      </div>
      <p style="margin:0; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your payment is held securely until your package is delivered.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: senderEmail,
      subject: '✅ Your Bago booking is confirmed',
      html: generateEmailTemplate('Booking Confirmed', content, 'View Shipment', `${FRONTEND_URL}/dashboard?tab=shipments`),
    });
    return true;
  } catch (error) {
    console.error('Failed to send booking confirmed email:', error);
    return false;
  }
}

export async function sendNewPaidOrderAdminNotification(adminEmail, { senderName, senderEmail, travelerName, route, amount, currency, provider, reference }) {
  [senderName, senderEmail, travelerName, route, currency, provider, reference] =
    [senderName, senderEmail, travelerName, route, currency, provider, reference].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        A new paid booking has been created. The traveler has been asked to accept it.
      </p>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0 0 12px; font-size:14px; color:#111827; font-weight:600;">ORDER DETAILS</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Sender:</strong> ${senderName} (${senderEmail})</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Traveler:</strong> ${travelerName}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Route:</strong> ${route}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Paid:</strong> ${currency} ${Number(amount).toFixed(2)} via ${provider}</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Payment reference:</strong> ${reference}</p>
      </div>
    `;
    await resend.emails.send({
      from: 'Bago Admin <admin@sendwithbago.com>',
      to: adminEmail,
      subject: `🧾 New paid order — ${currency} ${Number(amount).toFixed(2)}`,
      html: generateEmailTemplate('New Paid Order', content, 'View Orders', `${process.env.ADMIN_URL || FRONTEND_URL + '/admin'}/orders`),
    });
    return true;
  } catch (error) {
    console.error('Failed to send new order admin notification:', error);
    return false;
  }
}

export async function sendPaidBookingFailedAdminAlert(adminEmail, { userEmail, amount, currency, provider, reference, reason }) {
  [userEmail, currency, provider, reference, reason] = [userEmail, currency, provider, reference, reason].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        A customer has paid but Bago could not create their booking automatically. Please check it and contact the customer.
      </p>
      <div style="background:#fef2f2; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #DC2626;">
        <p style="margin:0 0 12px; font-size:14px; color:#111827; font-weight:600;">PAYMENT WITHOUT BOOKING</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Customer:</strong> ${userEmail}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Paid:</strong> ${currency} ${Number(amount).toFixed(2)} via ${provider}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Payment reference:</strong> ${reference}</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Reason:</strong> ${reason}</p>
      </div>
      <p style="margin:0; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Bago retries every 10 minutes for 3 days. This alert is sent once per payment.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago Admin <admin@sendwithbago.com>',
      to: adminEmail,
      subject: `⚠️ Paid but not booked — ${currency} ${Number(amount).toFixed(2)}`,
      html: generateEmailTemplate('Payment Needs Attention', content, 'Open Admin', `${process.env.ADMIN_URL || FRONTEND_URL + '/admin'}/orders`),
    });
    return true;
  } catch (error) {
    console.error('Failed to send paid booking failure alert:', error);
    return false;
  }
}

export async function sendChatLockedAdminNotification(adminEmail, {
  orderNumber, senderName, senderEmail, travelerName, travelerEmail,
  flaggedMessages = [], unlockUrl, keepLockedUrl, reviewUrl,
}) {
  if (!resend) return false;
  try {
    const rows = flaggedMessages.map((m) => `
      <div style="background:#ffffff; border:1px solid #fde2e2; border-radius:8px; padding:12px 14px; margin:0 0 10px;">
        <p style="margin:0 0 6px; font-size:12px; color:#6b7280;">
          <strong style="color:#111827;">${escapeHtml(m.senderName || 'User')}</strong>
          · ${escapeHtml(m.createdAt ? new Date(m.createdAt).toUTCString() : '')}
          · ${m.action === 'chat_locked' ? '<span style="color:#b91c1c; font-weight:600;">LOCKED CHAT</span>' : 'warning'}
        </p>
        <p style="margin:0 0 6px; font-size:14px; color:#111827; white-space:pre-wrap;">“${escapeHtml(m.content)}”</p>
        <p style="margin:0; font-size:12px; color:#6b7280;">Why flagged: ${escapeHtml(m.reason || 'policy match')}</p>
      </div>`).join('');
    const button = (href, label, bg) => `<a href="${href}" style="display:inline-block; background:${bg}; color:#ffffff; text-decoration:none; padding:12px 22px; border-radius:8px; font-size:14px; font-weight:700; margin:0 8px 8px 0;">${label}</a>`;
    const content = `
      <p style="margin:0 0 18px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        A chat was <strong>automatically locked</strong> after repeated warnings about sharing contact details or moving business outside Bago. Both users are blocked from messaging until an admin reviews it.
      </p>
      <div style="background:#fef2f2; padding:18px; border-radius:8px; margin:0 0 20px; border-left:4px solid #dc2626;">
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Order:</strong> ${escapeHtml(orderNumber || 'not linked')}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Sender:</strong> ${escapeHtml(senderName || 'Unknown')} (${escapeHtml(senderEmail || '-')})</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Traveler:</strong> ${escapeHtml(travelerName || 'Unknown')} (${escapeHtml(travelerEmail || '-')})</p>
      </div>
      <p style="margin:0 0 10px; font-size:13px; color:#9a3412; font-weight:600;">FLAGGED MESSAGES (not delivered to the other user)</p>
      ${rows || '<p style="font-size:13px; color:#6b7280;">No flagged message text was recorded.</p>'}
      <p style="margin:22px 0 10px; font-size:14px; color:#374151;"><strong>Decide now</strong> — each button asks you to confirm before anything changes:</p>
      <p style="margin:0 0 18px;">
        ${button(unlockUrl, 'Unlock chat', '#16a34a')}
        ${button(keepLockedUrl, 'Keep locked', '#dc2626')}
      </p>
      <p style="margin:0; font-size:12px; color:#6b7280;">These buttons are personal to you and expire in 7 days.</p>
    `;
    await resend.emails.send({
      from: 'Bago Safety <admin@sendwithbago.com>',
      to: adminEmail,
      subject: `🔒 Chat locked${orderNumber ? ` — order ${String(orderNumber).replace(/[\r\n]/g, '')}` : ''} needs review`,
      html: generateEmailTemplate('Chat Locked — Review Needed', content, 'Open Flagged Chats', reviewUrl),
    });
    return true;
  } catch (error) {
    console.error('Failed to send chat locked admin notification:', error);
    return false;
  }
}

export async function sendSecurityFlagNotification(adminEmail, { userName, userEmail, reason, signals = [] }) {
  [userName, userEmail, reason, signals] = [userName, userEmail, reason, signals].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const signalList = signals.length
      ? `<ul style="margin:12px 0 0; padding-left:20px; font-size:13px; color:#374151; line-height:1.8;">${signals.map((s) => `<li>${s}</li>`).join('')}</ul>`
      : '';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        The system has automatically flagged a user account for security review. <strong>No action has been taken yet</strong> — please review their activity and decide whether to approve or ban.
      </p>
      <div style="background:#fff7ed; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #f97316;">
        <p style="margin:0 0 12px; font-size:14px; color:#9a3412; font-weight:600;">FLAGGED USER</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Name:</strong> ${userName || 'Unknown'}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Email:</strong> ${userEmail}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Reason:</strong> ${reason}</p>
        ${signalList ? `<p style="margin:8px 0 0; font-size:14px; color:#374151;"><strong>Signals:</strong></p>${signalList}` : ''}
      </div>
      <p style="margin:0; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Log in to the Admin Dashboard → Flagged Users to review this account, see their full activity, and take action.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago Security <admin@sendwithbago.com>',
      to: adminEmail,
      subject: `⚠️ Security Flag — ${userName || userEmail} needs review`,
      html: generateEmailTemplate('User Flagged for Review', content, 'Review User', `${process.env.ADMIN_URL || FRONTEND_URL + '/admin'}/flagged-users`),
    });
    return true;
  } catch (error) {
    console.error('Failed to send security flag notification:', error);
    return false;
  }
}

/**
 * Send email when trip is declined by admin
 */
export async function sendTripDeclinedEmail(userEmail, userName, trip, reason = 'verification requirements not met') {
  [userEmail, userName, trip, reason] = [userEmail, userName, trip, reason].map(neutralizeMarkup);
  if (!resend) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${userName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        We regret to inform you that your trip posting was not approved.
      </p>
      <div style="background:#fef2f2; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #ef4444;">
        <p style="margin:0 0 12px; font-size:14px; color:#991b1b; font-weight:600;">TRIP DETAILS</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>From:</strong> ${trip.fromLocation || trip.fromCity || 'N/A'}, ${trip.fromCountry || ''}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>To:</strong> ${trip.toLocation || trip.toCity || 'N/A'}, ${trip.toCountry || ''}</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>Reason:</strong> ${reason}</p>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Common reasons for decline:
      </p>
      <ul style="margin:0 0 18px; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
        <li>Travel documents not uploaded or unclear</li>
        <li>Trip dates have already passed</li>
        <li>Route information is incomplete</li>
        <li>Price exceeds platform limits</li>
      </ul>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Please review your trip details and resubmit with the necessary corrections. If you need assistance, our support team is here to help!
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Trips <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: 'Trip Posting Update Required',
      html: generateEmailTemplate('Trip Not Approved', content, 'Contact Support', `${FRONTEND_URL}/support`),
    });

    console.log(`✅ Sent trip declined email to ${userEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send trip declined email:', error);
    return false;
  }
}

/**
 * Send email to traveler when they receive a new shipping request
 */
export async function sendNewRequestToTravelerEmail(travelerEmail, travelerName, senderName, packageDetails, trip, requestId = null) {
  [travelerEmail, travelerName, senderName, packageDetails, trip, requestId] = [travelerEmail, travelerName, senderName, packageDetails, trip, requestId].map(neutralizeMarkup);
  if (!resend) {
    console.warn('Trip-owner email not sent: RESEND_API_KEY is not configured.');
    return false;
  }

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${travelerName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        📦 You have a new shipping request from <strong>${senderName}</strong>!
      </p>
      <div style="background:#f0f9ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #3b82f6;">
        <p style="margin:0 0 12px; font-size:14px; color:#1e40af; font-weight:600;">📦 REQUEST DETAILS</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Package:</strong> ${packageDetails}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Your Trip:</strong> ${trip.fromLocation} → ${trip.toLocation}</p>
        <p style="margin:0 0 8px; font-size:14px; color:#374151;"><strong>Departure:</strong> ${new Date(trip.departureDate).toLocaleDateString()}</p>
        <p style="margin:0; font-size:14px; color:#374151;"><strong>From:</strong> ${senderName}</p>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Please review the request details in your dashboard and accept or decline the shipment. Payment will be held in escrow and released to you after successful delivery.
      </p>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; line-height:1.6;">
        <strong>Remember:</strong> Always verify package contents before accepting and ensure they comply with customs regulations.
      </p>
    `;

    const result = await resend.emails.send({
      from: 'Bago Requests <no-reply@sendwithbago.com>',
      to: travelerEmail,
      subject: '📦 New Shipping Request for Your Trip!',
      html: generateEmailTemplate('New Shipping Request', content, 'View Request', `${FRONTEND_URL}/dashboard?tab=deliveries${requestId ? `&requestId=${encodeURIComponent(requestId)}` : ''}`),
    }, requestId ? { idempotencyKey: `shipment-request/${requestId}` } : undefined);
    if (result.error || !result.data?.id) {
      console.error('Trip-owner email rejected by provider:', result.error?.message || 'No message ID returned');
      return false;
    }

    console.log(`✅ Sent new request notification email to ${travelerEmail}`);
    return true;
  } catch (error) {
    console.error('❌ Failed to send new request notification email:', error);
    return false;
  }
}

/**
 * Main function to send status update email
 */
export async function sendShippingStatusEmail(request, status, location = null) {
  [request, status, location] = [request, status, location].map(neutralizeMarkup);
  try {
    if (!request.sender?.email) {
      console.warn('⚠️ No sender email found');
      return false;
    }

    const senderEmail = request.sender.email;
    const senderName = request.sender.firstName ? `${request.sender.firstName} ${request.sender.lastName || ''}`.trim() : 'User';
    const travelerName = request.traveler.firstName ? `${request.traveler.firstName} ${request.traveler.lastName || ''}`.trim() : 'Traveler';
    const packageDetails = request.package?.description || 'Your package';
    const trackingNumber = request.trackingNumber || 'N/A';
    const externalTracking = request.externalTrackingNumber ? {
      carrierName: request.externalCarrierName,
      trackingNumber: request.externalTrackingNumber,
      url: request.externalTrackingUrl,
    } : null;

    switch (status) {
      case 'accepted':
        return await sendRequestAcceptedEmail(senderEmail, senderName, travelerName, packageDetails, trackingNumber, externalTracking);

      case 'intransit':
        return await sendInTransitEmail(senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking);

      case 'delivering':
        return await sendOutForDeliveryEmail(senderEmail, senderName, packageDetails, location, trackingNumber, externalTracking);

      case 'completed':
        return await sendDeliveryCompletedEmail(senderEmail, senderName, packageDetails, trackingNumber, externalTracking);

      case 'rejected':
        return await sendRequestRejectedEmail(senderEmail, senderName, travelerName, packageDetails);

      default:
        console.log(`ℹ️ No email template for status: ${status}`);
        return false;
    }
  } catch (error) {
    console.error('❌ Failed to send shipping status email:', error);
    return false;
  }
}

export async function sendKycApprovedEmail(userEmail, userName) {
  [userEmail, userName] = [userEmail, userName].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Great news! Your identity has been <strong>successfully verified</strong>. You now have full access to all Bago features.
      </p>
      <div style="background:#f0fdf4; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #22c55e;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">You can now:</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>Send packages with verified senders</li>
          <li>Accept shipments as a traveler and earn money</li>
          <li>Access all premium Bago marketplace features</li>
        </ul>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Sign in on the Bago app or website with <strong>${userEmail}</strong> and the password you created during registration. Your verified status is shared across both.
        If you have any questions, our support team is here to help.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: '✅ Identity Verified – You\'re all set on Bago!',
      html: generateEmailTemplate('Identity Verified', content, 'Sign in to Bago', `${FRONTEND_URL}/login`),
    });
    console.log(`✅ Sent KYC approved email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send KYC approved email:', err);
    return false;
  }
}

const BAGO_YOUTUBE_URL = 'https://www.youtube.com/@sendwithbago';
const BAGO_DEMO_VIDEOS_URL = 'https://loom.com/share/folder/e11da38b635e4f5abf9bac50b61bf364';

// Sent when an admin creates a business account on the business's behalf
// (admin-assisted onboarding) — includes the generated temp password since
// this is the only time it exists in plaintext.
// Sent with a fresh Prembly identity-verification link — generated by an
// admin either from the Businesses page ("Generate KYC Link", businessName
// set) for a representative, or from the general Users/KYC page (businessName
// omitted) to get any user unstuck/retrying verification.
export async function sendKycVerificationLinkEmail(userEmail, userName, businessName, verificationUrl) {
  [userEmail, userName, businessName, verificationUrl] = [userEmail, userName, businessName, verificationUrl].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const intro = businessName
      ? `You're almost done setting up <strong>${businessName}</strong> on Bago. The last step is verifying your
        identity as the authorised representative — it only takes a couple of minutes.`
      : `We need you to verify your identity to continue using Bago — it only takes a couple of minutes.`;
    const subject = businessName
      ? `Action needed: verify your identity for ${businessName} on Bago`
      : 'Action needed: verify your identity on Bago';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        ${intro}
      </p>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5845D8;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">You'll need:</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>A valid government-issued ID</li>
          <li>A few seconds for a quick selfie/liveness check</li>
        </ul>
      </div>
      <p style="margin:0 0 8px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Click the button below to start — this link is personal to you, please don't forward it.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject,
      html: generateEmailTemplate('Verify Your Identity', content, 'Verify My Identity', verificationUrl),
    });
    console.log(`✅ Sent KYC verification link email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send KYC verification link email:', err);
    return false;
  }
}

// The business sets its own password from the start (via the existing
// Forgot Password / OTP flow) rather than an admin-assigned temp password —
// admin-created accounts are given a random, never-shared password hash at
// creation, so this is the account's actual first login credential.
export async function sendAdminCreatedBusinessAccountEmail(userEmail, userName, businessName) {
  [userEmail, userName, businessName] = [userEmail, userName, businessName].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || '').split(' ')[0] || businessName || 'there';
    const displayName = businessName || 'your business';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Welcome to Bago! The Bago team has set up a business account for <strong>${displayName}</strong> on your behalf.
      </p>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5845D8;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">Get started</p>
        <p style="margin:0; font-size:14px; color:#374151;">
          Your login email is <strong>${userEmail}</strong>. To set your password, choose "Forgot password" on the
          sign-in page and follow the instructions — you'll set your own password there, we never assign one for you.
        </p>
      </div>
      <div style="background:#fffbeb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #f59e0b;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">Once you're in, please:</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>Add your registration number, business address and representative details in Settings</li>
          <li>Add and verify your phone number for account security</li>
          <li>Set up your payout method and connect your bank account so you can receive earnings</li>
        </ul>
      </div>
      <div style="background:#f9fafb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5845D8;">
        <p style="margin:0; font-size:14px; color:#374151; line-height:1.6;">
          Your account is fully active from the moment you set your password. You'll have <strong>14 days</strong> to
          upload your CAC/registration document and complete identity verification for the business representative —
          after that, the account is restricted until verification is complete and approved.
        </p>
      </div>
      <div style="background:#eef2ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5845D8;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">Demo videos: how to use Bago</p>
        <p style="margin:0; font-size:14px; color:#374151;">
          New to Bago? Watch our short walkthrough videos to see how everything works:
          <a href="${BAGO_DEMO_VIDEOS_URL}" style="color:#5845D8; font-weight:600;">${BAGO_DEMO_VIDEOS_URL}</a>
        </p>
      </div>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        You can also browse our full tutorial channel:
        <a href="${BAGO_YOUTUBE_URL}" style="color:#5845D8; font-weight:600;">${BAGO_YOUTUBE_URL}</a>
      </p>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        If you have any questions, our support team is here to help.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: `Welcome to Bago, ${displayName} — set up your account`,
      html: generateEmailTemplate('Welcome to Bago', content, 'Set your password', `${FRONTEND_URL}/forgot-password`),
    });
    console.log(`✅ Sent admin-created business account email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send admin-created business account email:', err);
    return false;
  }
}

export async function sendBusinessWelcomeEmail(userEmail, userName, businessName) {
  [userEmail, userName, businessName] = [userEmail, userName, businessName].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const displayName = businessName || 'your business';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Welcome to Bago! <strong>${displayName}</strong> has been verified and your business account is now fully active.
      </p>
      <div style="background:#f0fdf4; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #22c55e;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">You can now:</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>Post trips under your business, exempt from individual travel-document proof</li>
          <li>Post trips across multiple dates at once</li>
          <li>Download financial reports from your dashboard</li>
          <li>Receive earnings into your Bago wallet</li>
        </ul>
      </div>
      <div style="background:#eef2ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5845D8;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">Demo videos: how to use Bago</p>
        <p style="margin:0; font-size:14px; color:#374151;">
          New to Bago? Watch our short walkthrough videos to see how everything works:
          <a href="${BAGO_DEMO_VIDEOS_URL}" style="color:#5845D8; font-weight:600;">${BAGO_DEMO_VIDEOS_URL}</a>
        </p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Sign in on the Bago app or website with <strong>${userEmail}</strong> and the password you created during registration.
        If you have any questions, our support team is here to help.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: `🎉 Welcome to Bago, ${displayName}!`,
      html: generateEmailTemplate('Welcome to Bago', content, 'Go to Dashboard', `${FRONTEND_URL}/dashboard`),
    });
    console.log(`✅ Sent business welcome email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send business welcome email:', err);
    return false;
  }
}

// Sent a few days before an admin-created business account's 14-day grace
// period ends, if verification (KYC + CAC) still isn't complete.
export async function sendBusinessGracePeriodReminderEmail(userEmail, userName, businessName, daysLeft) {
  [userEmail, userName, businessName, daysLeft] = [userEmail, userName, businessName, daysLeft].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const displayName = businessName || 'your business';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        <strong>${displayName}</strong>'s Bago account is still awaiting verification. You have
        <strong>${daysLeft} day${daysLeft === 1 ? '' : 's'}</strong> left to complete it before your account is restricted.
      </p>
      <div style="background:#fffbeb; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #f59e0b;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">Still needed:</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>Upload your CAC or business registration certificate</li>
          <li>Complete identity verification for the business representative</li>
        </ul>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Head to Business Verification in your Bago dashboard to finish up.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: `Action needed: ${daysLeft} day${daysLeft === 1 ? '' : 's'} left to verify ${displayName} on Bago`,
      html: generateEmailTemplate('Verification Reminder', content, 'Complete Verification', `${FRONTEND_URL}/dashboard`),
    });
    console.log(`✅ Sent business grace period reminder email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send business grace period reminder email:', err);
    return false;
  }
}

// Sent once an admin-created business account's 14-day grace period has
// expired without KYC + CAC verification being complete.
export async function sendBusinessAccountRestrictedEmail(userEmail, userName, businessName) {
  [userEmail, userName, businessName] = [userEmail, userName, businessName].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const displayName = businessName || 'your business';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        The 14-day grace period for <strong>${displayName}</strong> has ended without verification being completed.
        Your account is now restricted — you can't post trips, receive bookings, or withdraw funds until this is resolved.
      </p>
      <div style="background:#fef2f2; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #ef4444;">
        <p style="margin:0 0 8px; font-size:14px; color:#111827; font-weight:600;">To restore access:</p>
        <ul style="margin:0; padding-left:20px; font-size:14px; color:#374151; line-height:1.8;">
          <li>Upload your CAC or business registration certificate</li>
          <li>Complete identity verification for the business representative</li>
        </ul>
        <p style="margin:12px 0 0; font-size:13px; color:#6b7280;">Once submitted, our team will review and approve your account.</p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Head to Business Verification in your Bago dashboard to finish up.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: `${displayName}'s Bago account is restricted — verification required`,
      html: generateEmailTemplate('Account Restricted', content, 'Complete Verification', `${FRONTEND_URL}/dashboard`),
    });
    console.log(`✅ Sent business account restricted email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send business account restricted email:', err);
    return false;
  }
}

export async function sendKycSubmittedEmail(userEmail, userName) {
  [userEmail, userName] = [userEmail, userName].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your identity verification has been <strong>submitted successfully</strong> and is currently under review. This usually takes a short while — we'll notify you as soon as it's approved.
      </p>
      <div style="background:#eff6ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #3b82f6;">
        <p style="margin:0; font-size:14px; color:#374151; line-height:1.6;">
          There's nothing else you need to do right now. Once your identity is confirmed, you'll receive another email and a notification in the app.
        </p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        If you have questions, our support team is here to help.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: '⏳ Identity Verification Submitted – We\'re reviewing your details',
      html: generateEmailTemplate('Verification Submitted', content, 'Open Bago App', FRONTEND_URL),
    });
    console.log(`✅ Sent KYC submitted email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send KYC submitted email:', err);
    return false;
  }
}

export async function sendKycDeclinedEmail(userEmail, userName, reason = '') {
  [userEmail, userName, reason] = [userEmail, userName, reason].map(neutralizeMarkup);
  if (!resend) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const reasonText = reason?.trim() || 'We could not verify the document details provided.';
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your identity verification was <strong>not approved</strong>. You can try again with a valid, clear document and matching details.
      </p>
      <div style="background:#fef2f2; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #ef4444;">
        <p style="margin:0 0 8px; font-size:14px; color:#991b1b; font-weight:600;">Reason</p>
        <p style="margin:0; font-size:14px; color:#374151; line-height:1.6;">${reasonText}</p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        If you believe this is a mistake, contact support and we'll help review it.
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <no-reply@sendwithbago.com>',
      to: userEmail,
      subject: 'Identity Verification Was Not Approved',
      html: generateEmailTemplate('Verification Not Approved', content, 'Try Again', `${FRONTEND_URL}/dashboard`),
    });
    console.log(`✅ Sent KYC declined email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send KYC declined email:', err);
    return false;
  }
}

/**
 * Sends the receiver their 4-digit handover PIN.
 * They read this PIN to the traveler at delivery; the traveler enters it in
 * their app to release escrow instantly without waiting for the sender.
 */
export async function sendHandoverPINEmail(receiverEmail, receiverName, senderName, packageDetails, trackingNumber, handoverPin) {
  [receiverEmail, receiverName, senderName, packageDetails, trackingNumber, handoverPin] = [receiverEmail, receiverName, senderName, packageDetails, trackingNumber, handoverPin].map(neutralizeMarkup);
  if (!resend || !receiverEmail || !handoverPin) return false;

  try {
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${receiverName || 'there'}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        <strong>${senderName || 'A sender'}</strong> is sending you a package via Bago. When the traveler arrives, give them the 4-digit PIN below so they can confirm delivery and get paid instantly.
      </p>
      <div style="background:#f6f3ff; padding:28px; border-radius:8px; margin:24px 0; text-align:center; border-left:4px solid #5240E8;">
        <p style="margin:0 0 8px; font-size:13px; color:#3721a8; font-weight:600; text-transform:uppercase; letter-spacing:1px;">Your Handover PIN</p>
        <p style="margin:0; font-size:48px; font-weight:800; color:#5240E8; letter-spacing:12px;">${handoverPin}</p>
      </div>
      <div style="background:#f6f3ff; padding:16px 20px; border-radius:8px; margin:0 0 18px;">
        <p style="margin:0 0 8px; font-size:14px; color:#3721a8; font-weight:600;">Package Details</p>
        <p style="margin:0 0 4px; font-size:14px; color:#374151;">${packageDetails || 'Your package'}</p>
        <p style="margin:0; font-size:13px; color:#6b7280;">Tracking: <strong style="color:#5240E8;">${trackingNumber}</strong></p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; line-height:1.6;">
        Keep this PIN private — only share it with the traveler at the moment of handover.
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipping <no-reply@sendwithbago.com>',
      to: receiverEmail,
      subject: `🔑 Your Bago handover PIN — ${trackingNumber}`,
      html: generateEmailTemplate('Your Handover PIN', content),
    });

    console.log(`✅ Sent handover PIN email to ${receiverEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send handover PIN email:', err);
    return false;
  }
}

/**
 * Send shipment label PDF as email attachment
 */
export async function sendShipmentLabelEmail({ toEmail, toName, trackingNumber, requestId, pdfBuffer }) {
  [toEmail, toName, trackingNumber, requestId] = [toEmail, toName, trackingNumber, requestId].map(neutralizeMarkup);
  if (!resend) {
    console.warn('⚠️ Email service not configured — skipping shipment label email');
    return false;
  }
  try {
    const content = `
      <p style="margin:0 0 16px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${toName || 'there'}</strong>,
      </p>
      <p style="margin:0 0 16px; font-family:Arial,sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Your Bago shipment label is attached to this email. Please keep it safe and present it when requested at handover or customs.
      </p>
      <div style="background:#f5f3ff; border-left:4px solid #5240E8; border-radius:8px; padding:16px 20px; margin:20px 0;">
        <p style="margin:0 0 4px; font-family:Arial,sans-serif; font-size:11px; font-weight:700; color:#5240E8; text-transform:uppercase; letter-spacing:1px;">Tracking Number</p>
        <p style="margin:0; font-family:monospace; font-size:22px; font-weight:900; color:#111827; letter-spacing:3px;">${trackingNumber || requestId}</p>
      </div>
      <p style="margin:16px 0 0; font-family:Arial,sans-serif; font-size:13px; color:#6b7280;">
        Track your shipment live at <a href="${FRONTEND_URL}/track?number=${trackingNumber || requestId}" style="color:#5240E8; font-weight:600;">sendwithbago.com</a>
      </p>
    `;

    await resend.emails.send({
      from: 'Bago Shipments <shipping@sendwithbago.com>',
      to: toEmail,
      subject: `Your Bago Shipping Label — ${trackingNumber || requestId}`,
      html: generateEmailTemplate('Your Shipping Label', content, 'Track Shipment', `${FRONTEND_URL}/track?number=${trackingNumber || requestId}`),
      attachments: [{
        filename: `bago-label-${trackingNumber || requestId}.pdf`,
        content: pdfBuffer,
      }],
    });

    console.log(`✅ Shipment label emailed to ${toEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send shipment label email:', err);
    return false;
  }
}

/**
 * Sends an annual birthday greeting email to a verified user.
 */
export async function sendBirthdayEmail(userEmail, userName) {
  [userEmail, userName] = [userEmail, userName].map(neutralizeMarkup);
  if (!resend || !userEmail) return false;
  try {
    const firstName = (userName || 'there').split(' ')[0];
    const content = `
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Hi <strong style="color:#111827;">${firstName}</strong>,
      </p>
      <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        🎉 Happy Birthday from all of us at Bago! We're grateful to have you as part of our community-powered shipping network.
      </p>
      <div style="background:#f6f3ff; padding:20px; border-radius:8px; margin:24px 0; border-left:4px solid #5240E8;">
        <p style="margin:0; font-size:14px; color:#374151; line-height:1.6;">
          Here's to another year of safe deliveries and new journeys. Thank you for trusting Bago.
        </p>
      </div>
      <p style="margin:0; font-family:Arial, sans-serif; font-size:14px; color:#374151; line-height:1.6;">
        Have a wonderful day! 🎂
      </p>
    `;
    await resend.emails.send({
      from: 'Bago <updates@sendwithbago.com>',
      to: userEmail,
      subject: '🎂 Happy Birthday from Bago!',
      html: generateEmailTemplate('Happy Birthday!', content, 'Open Bago App', FRONTEND_URL),
    });
    console.log(`✅ Sent birthday email to ${userEmail}`);
    return true;
  } catch (err) {
    console.error('❌ Failed to send birthday email:', err);
    return false;
  }
}
