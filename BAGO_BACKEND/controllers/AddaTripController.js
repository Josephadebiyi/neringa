import { resolveTripRoute, routeDistanceKm } from '../services/verifiedTripRoute.js';
import { submitShipmentReview } from '../services/shipmentReviews.js';
import crypto from 'crypto';
import cloudinary from 'cloudinary';
import { findProfileById } from '../lib/postgres/profiles.js';
import {
  createTripRecord,
  listTripsByUserId,
  getTripById,
  getTripOwnedByUser,
  updateTripRecord,
  deleteTripRecord,
  addTripReview,
  getReviewsForUser,
  listActiveAdminEmails,
  userHasCompletedTripRequest,
} from '../lib/postgres/trips.js';
import { getShipmentRequestById } from '../lib/postgres/shipping.js';
import { sendNewTripAdminNotification } from '../services/emailNotifications.js';
import { validateTripInput, isSameRoute } from '../lib/trips/validateTripInput.js';
import { checkTripRules, normalizeTransport, storedTransport, routeKind, requiresTripProof } from '../lib/trips/tripRules.js';
import { isFeatureEnabled } from '../services/featureFlags.js';
import { getVehicle, licenceRequirement, vehicleSnapshot } from '../services/vehicleService.js';
import { query } from '../lib/postgres/db.js';
import { resourceTypeForMimetype, mimeTypeFromDataUri } from '../lib/cloudinaryDocuments.js';

// Upload base64 travel document to Cloudinary and return the secure URL.
// The mobile app explicitly offers "Choose PDF" (boarding pass/booking) as
// well as photos — forcing resource_type 'image' + format 'jpg' regardless
// of what was actually uploaded either mangled PDFs into a single-page JPG
// or tripped Cloudinary's PDF-as-image delivery block. 'raw' avoids both.
async function uploadTravelDocument(base64DataUri, userId) {
  if (!base64DataUri || !base64DataUri.startsWith('data:')) return base64DataUri;
  const mime = mimeTypeFromDataUri(base64DataUri);
  const result = await cloudinary.v2.uploader.upload(base64DataUri, {
    folder: 'bago/travel_documents',
    public_id: `trip_proof_${userId}_${Date.now()}`,
    resource_type: resourceTypeForMimetype(mime),
  });
  return result.secure_url;
}

const tripHasPassed = (trip) => {
  const raw = trip?.arrivalDate || trip?.departureDate;
  if (!raw) return false;
  const end = new Date(raw);
  if (Number.isNaN(end.getTime())) return false;
  const today = new Date();
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  const currentDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return endDay < currentDay;
};

const tripIsLockedHistory = (trip) => {
  const status = String(trip?.status || '').toLowerCase();
  return ['completed', 'cancelled', 'canceled', 'declined', 'expired', 'history'].includes(status) || tripHasPassed(trip);
};

// ✅ Add a new trip (or several, one per selected date)
export const AddAtrip = async (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "User not authenticated" });
  }
  const userid = req.user.id || req.user._id;
  let {
    fromLocation, fromCountry, toLocation, toCountry,
    collectionCity, collectionCountry,
    departureDate, departureDates, arrivalDate, availableKg, travelMeans,
    pricePerKg, currency, landmark, travelDocument,
    // Bago 2.0 (new apps only): kind of trip, saved vehicle, package sizes.
    tripKind, vehicleId, packageSizes, fromPlaceId, toPlaceId,
  } = req.body;

  try {
    // Check if user has wallet currency set
    const user = await findProfileById(userid);
    if (!user || !user.preferredCurrency) {
      return res.status(403).json({
        message: "Please set your wallet receiving currency in your profile settings before posting a trip.",
        errorType: "WALLET_CURRENCY_REQUIRED"
      });
    }

    // ── Traveler must have approved KYC before posting trips ──
    if (user.kycStatus !== 'approved') {
      return res.status(403).json({
        message: "Identity verification is required before you can post trips. Please complete KYC in your profile.",
        errorType: "KYC_REQUIRED",
        kycStatus: user.kycStatus || 'not_started',
      });
    }

    const isBusinessAccount = user.accountType === 'company';

    // Bago 2.0 rules apply when the app says what kind of trip this is.
    // Older apps don't send tripKind and keep the original behaviour.
    let rules = null;
    let vehicleRow = null;
    let verifiedKind;
    let verifiedDistanceKm;
    if (fromPlaceId || toPlaceId) {
      const route = await resolveTripRoute(fromPlaceId, toPlaceId);
      verifiedKind = route.kind;
      verifiedDistanceKm = routeDistanceKm(route.from, route.to);
      fromLocation = route.from.formatted;
      fromCountry = route.from.country;
      toLocation = route.to.formatted;
      toCountry = route.to.country;
      tripKind = verifiedKind;
    }
    if (tripKind) {
      rules = checkTripRules({
        tripKind, travelMeans, availableKg, isBusiness: isBusinessAccount,
        fromLocation, fromCountry, toLocation, toCountry, verifiedKind, verifiedDistanceKm,
      });
      if (rules.error) return res.status(rules.error.status).json(rules.error.body);
      if (rules.kind === 'local' && !(await isFeatureEnabled('local_trips', { country: user.country }))) {
        return res.status(403).json({ message: 'Trips within a city are not available in your area yet.', errorType: 'LOCAL_TRIPS_DISABLED' });
      }
      if (vehicleId) {
        vehicleRow = await getVehicle(userid, vehicleId);
        if (!vehicleRow) return res.status(404).json({ message: 'Vehicle not found.', errorType: 'VEHICLE_NOT_FOUND' });
        if (normalizeTransport(vehicleRow.vehicle_type) !== rules.transport) {
          return res.status(400).json({ message: 'The chosen vehicle does not match the way you are travelling.', errorType: 'VEHICLE_MISMATCH' });
        }
      }
      // A driving licence is needed only to drive yourself on a long trip,
      // verified once per account and reused.
      if (rules.rule.role === 'driver' && rules.kind !== 'local' && (await isFeatureEnabled('vehicles', { country: user.country }))) {
        const licence = await licenceRequirement(userid, {
          transportMethod: rules.transport, operatingRole: 'driver',
          deliveryCategory: rules.kind, country: user.country,
        });
        if (licence.required && !licence.satisfied) {
          return res.status(403).json({
            message: 'Add your driving licence to drive on trips between cities or countries.',
            errorType: 'LICENCE_REQUIRED', licenceStatus: licence.status,
          });
        }
      }
    }

    const validation = validateTripInput({
      fromLocation, fromCountry, toLocation, toCountry,
      departureDate, departureDates, arrivalDate,
      availableKg, travelMeans, pricePerKg, currency,
      allowMultipleDates: isBusinessAccount,
      allowSameCity: rules?.kind === 'local',
    });
    if (validation.error) {
      return res.status(validation.error.status).json(validation.error.body);
    }
    const { parsedDates, price, weight } = validation;
    const isLocalTrip = rules?.kind === 'local';
    // Local trips by verified users can go live without manual review when the market allows it.
    const autoApprove = isLocalTrip && (await isFeatureEnabled('local_trips_auto_approve', { country: user.country }));

    // Upload travel document to Cloudinary once — reused for every trip created below.
    const travelDocumentUrl = travelDocument
      ? await uploadTravelDocument(travelDocument, userid)
      : null;

    // One batch_id per submission — groups every date from this post into a
    // single "posting" for admin and the traveler's own dashboard to display
    // as one entry with a date count, rather than N separate trip rows.
    const batchId = crypto.randomUUID();

    const createdTrips = [];
    for (const { departureAt, arrivalAt } of parsedDates) {
      const trip = await createTripRecord({
        userId: userid,
        fromLocation,
        fromCountry,
        toLocation,
        toCountry,
        collectionCity: collectionCity || null,
        collectionCountry: collectionCountry || null,
        departureDate: departureAt,
        arrivalDate: arrivalAt,
        availableKg: weight,
        travelMeans: rules ? storedTransport(rules.transport) : travelMeans.trim().toLowerCase(),
        pricePerKg: price,
        currency,
        landmark: landmark || '',
        travelDocument: travelDocumentUrl,
        // Trips inside one city don't need a travel document.
        proofExempt: !requiresTripProof(rules?.kind || routeKind({ fromLocation, fromCountry, toLocation, toCountry }), rules?.transport || travelMeans, isBusinessAccount),
        batchId,
        ...(autoApprove && { status: 'active' }),
      });
      // createTripRecord already returns the fully hydrated trip — re-fetching
      // it here was a redundant extra round trip per date, doubling the cost
      // of every bulk business post for no reason.
      createdTrips.push(trip);
    }

    if (rules) {
      const sizes = Array.isArray(packageSizes)
        ? packageSizes.filter((size) => ['small', 'medium', 'large', 'extra_large'].includes(size))
        : null;
      await query(
        `UPDATE public.trips
         SET delivery_category = $2, operating_role = $3, vehicle_id = $4, vehicle_snapshot = $5,
             package_sizes = COALESCE($6, package_sizes), updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [createdTrips.map((t) => t.id), rules.kind, rules.rule.role, vehicleRow?.id || null,
          vehicleRow ? vehicleSnapshot(vehicleRow) : null, sizes],
      );
      for (const t of createdTrips) {
        t.deliveryCategory = rules.kind;
        t.vehicleSnapshot = vehicleRow ? vehicleSnapshot(vehicleRow) : null;
      }
    }

    // Notify admins — fire-and-forget so a slow/large admin list or a slow
    // email provider never blocks (or times out) the traveler's post-trip
    // response. A single summarized email for bulk posts, one per trip otherwise.
    (async () => {
      try {
        const adminEmails = await listActiveAdminEmails();
        const travelerName = user.firstName || 'A user';
        const notifyPayload = createdTrips.length === 1
          ? createdTrips[0]
          : { ...createdTrips[0], bulkCount: createdTrips.length };
        await Promise.all(
          adminEmails.map((email) =>
            sendNewTripAdminNotification(email, travelerName, notifyPayload).catch(() => {})
          ),
        );
      } catch (adminErr) {
        console.error('Failed to notify admins:', adminErr.message);
      }
    })();

    if (autoApprove) {
      return res.status(201).json({
        message: createdTrips.length > 1 ? `${createdTrips.length} trips are live.` : 'Your trip is live.',
        trip: createdTrips[0], trips: createdTrips, count: createdTrips.length,
      });
    }
    const reviewNote = isBusinessAccount || isLocalTrip
      ? "no travel document is required, but it still needs" : "it needs";
    res.status(201).json({
      message: createdTrips.length > 1
        ? `${createdTrips.length} trips submitted — ${reviewNote} admin approval before senders can see them.`
        : `Trip submitted — ${reviewNote} admin approval before senders can see it.`,
      trip: createdTrips[0],
      trips: createdTrips,
      count: createdTrips.length,
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Get user's trips
export const MyTrips = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const trips = await listTripsByUserId(userId);

    res.status(200).json({
      message: 'Trips retrieved successfully',
      trips,
    });
  } catch (error) {
    console.error('MyTrips error:', error);
    res.status(400).json({ message: error.message });
  }
};

export const GetTripById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const trip = await getTripById(id);

    if (!trip) {
      return res.status(404).json({ message: 'Trip not found' });
    }

    res.status(200).json({
      message: 'Trip retrieved successfully',
      trip,
    });
  } catch (error) {
    next(error);
  }
};

export const UpdateTrip = async (req, res, next) => {
  const userId = req.user.id || req.user._id;
  const tripId = req.params.id;
  const {
    fromLocation, fromCountry, toLocation, toCountry,
    departureDate, arrivalDate, availableKg, travelMeans,
    pricePerKg, currency, landmark
  } = req.body;

  try {
    const existing = await getTripOwnedByUser(tripId, userId);
    if (!existing) {
      return res.status(404).json({ message: "Trip not found" });
    }

    if (tripIsLockedHistory(existing)) {
      return res.status(409).json({
        message: "This trip is now history and cannot be edited. Use Redo trip to publish it again with new dates.",
        code: "TRIP_HISTORY_LOCKED",
      });
    }

    const nextFromLocation = fromLocation ?? existing.fromLocation;
    const nextFromCountry = fromCountry ?? existing.fromCountry;
    const nextToLocation = toLocation ?? existing.toLocation;
    const nextToCountry = toCountry ?? existing.toCountry;

    if (isSameRoute(nextFromLocation, nextFromCountry, nextToLocation, nextToCountry)) {
      return res.status(400).json({
        message: "Departure and destination must be different cities.",
      });
    }

    const updates = {};

    if (pricePerKg !== undefined && currency !== undefined) {
      const price = parseFloat(pricePerKg);
      if (!Number.isFinite(price) || price <= 0) {
        return res.status(400).json({ message: "Price per kg must be a positive number" });
      }
      updates.price_per_kg = price;
      updates.currency = currency;
    }

    // Handle travel document update. An edited flight/international trip is
    // reviewed again, even if the old domestic road trip was proof-exempt.
    const { travelDocument: travelDocRaw } = req.body;
    const nextKind = routeKind({ fromLocation: nextFromLocation, fromCountry: nextFromCountry, toLocation: nextToLocation, toCountry: nextToCountry });
    const needsProof = requiresTripProof(nextKind, travelMeans || existing.travelMeans, req.user.accountType === 'company' || req.user.account_type === 'company');
    if (needsProof && !travelDocRaw && !existing.travelDocument) {
      return res.status(400).json({ message: 'Upload trip proof for international trips or flights.', code: 'TRIP_PROOF_REQUIRED' });
    }
    updates.travel_document_verified = !needsProof;
    if (travelDocRaw) {
      updates.travel_document_url = await uploadTravelDocument(travelDocRaw, userId);
      updates.travel_document_uploaded_at = new Date();
    }

    if (fromLocation) updates.from_location = fromLocation;
    if (fromCountry) updates.from_country = fromCountry;
    if (toLocation) updates.to_location = toLocation;
    if (toCountry) updates.to_country = toCountry;
    if (landmark) updates.landmark = landmark;
    if (travelMeans) updates.travel_means = travelMeans.trim().toLowerCase();
    if (availableKg !== undefined) {
      const requestedTotalKg = parseFloat(availableKg);
      const lockedKg = Number(existing.soldKg || 0) + Number(existing.reservedKg || 0);

      if (!Number.isFinite(requestedTotalKg) || requestedTotalKg <= 0) {
        return res.status(400).json({ message: "Trip capacity must be greater than 0kg" });
      }

      if (requestedTotalKg < lockedKg) {
        return res.status(400).json({
          message: `You cannot reduce this trip below ${lockedKg}kg because that space is already booked.`,
        });
      }

      updates.total_kg = requestedTotalKg;
      updates.available_kg = requestedTotalKg - lockedKg;
    }

    if (departureDate) {
      const departureAt = new Date(departureDate);
      if (Number.isNaN(departureAt.getTime())) {
        return res.status(400).json({ message: "Invalid departure date" });
      }
      updates.departure_date = departureAt;
      if (!arrivalDate) updates.arrival_date = departureAt;
    }
    if (arrivalDate) {
      const arrivalAt = new Date(arrivalDate);
      if (Number.isNaN(arrivalAt.getTime())) {
        return res.status(400).json({ message: "Invalid arrival date" });
      }
      updates.arrival_date = arrivalAt;
    }

    // Edited trips must be re-reviewed by admin
    updates.status = 'pending_admin_review';

    const updated = await updateTripRecord(tripId, userId, updates);
    if (!updated) {
      return res.status(404).json({ message: "Trip not found" });
    }

    res.status(200).json({
      message: "Trip updated successfully",
      trip: updated,
    });
  } catch (error) {
    next(error);
  }
};

export const AddReviewToTrip = async (req, res, next) => {
  const userId = req.user.id || req.user._id;
  const tripId = req.params.tripId;
  const { rating, comment } = req.body;

  try {
    if (rating == null || rating < 0 || rating > 5) {
      return res.status(400).json({ message: "Rating must be between 0 and 5" });
    }

    const trip = await getTripById(tripId);
    if (!trip) {
      return res.status(404).json({ message: "Trip not found" });
    }

    const hasCompleted = await userHasCompletedTripRequest(userId, tripId);
    if (!hasCompleted) {
      return res.status(403).json({
        message: "You can only rate travelers after a successful (completed) trip."
      });
    }

    await addTripReview({ tripId, userId, rating, comment });
    const updatedTrip = await getTripById(tripId);

    res.status(200).json({
      message: "Review added successfully",
      reviews: updatedTrip.reviews,
    });
  } catch (error) {
    next(error);
  }
};

export const AddReviewToRequest = async (req, res, next) => {
  try {
    const review = await submitShipmentReview({requestId:req.params.requestId,userId:req.user.id || req.user._id,rating:req.body?.rating,comment:req.body?.comment});
    res.status(200).json({success:true,message: review.alreadySubmitted ? 'Review already submitted.' : 'Review added successfully.',review});
  } catch (error) { next(error); }
};

export const GetMyReviews = async (req, res, next) => {
  const userId = req.user.id || req.user._id;
  try {
    const reviews = await getReviewsForUser(userId);
    res.status(200).json({ success: true, reviews });
  } catch (error) {
    next(error);
  }
};

// ✅ Delete a trip
export const DeleteTrip = async (req, res, next) => {
  const userId = req.user.id || req.user._id;
  const tripId = req.params.id;

  try {
    const deleted = await deleteTripRecord(tripId, userId);
    if (!deleted) {
      return res.status(404).json({ message: "Trip not found" });
    }

    res.status(200).json({ message: "Trip deleted successfully", tripId });
  } catch (error) {
    if (error.code === 'TRIP_HAS_BOOKINGS') {
      return res.status(409).json({ message: error.message, code: error.code });
    }
    if (error.code === 'TRIP_ALREADY_DEPARTED') {
      return res.status(409).json({ message: error.message, code: error.code });
    }
    console.error("Delete trip error:", error);
    next(error);
  }
};
