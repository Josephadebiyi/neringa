import { query, queryOne, withTransaction } from './db.js';
import { recordOperationalEvent } from './operationalRecords.js';
import { ensureTripCapacityColumns } from './tripCapacity.js';
import { maskPublicUserName } from '../privacy/publicUser.js';

const DEFAULT_AFRICAN_CURRENCIES = ['NGN', 'GHS', 'KES', 'UGX', 'TZS', 'ZAR', 'RWF'];

function toNumber(value, fallback = 0) {
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue : fallback;
}

// This schema check (and the two below it) is idempotent DDL that only ever
// needs to succeed once per process lifetime — but every trip read/write call
// was re-running it on every single call, including the expensive setval
// subquery that scans the whole trips table. For a business posting many
// dates in one request, that redundant work was the dominant cost (dozens of
// round trips per date), slow enough to blow past client-side HTTP timeouts
// even though the trip was still created successfully server-side. Memoize
// so it actually runs once, not once per row.
let tripReferenceColumnEnsured = false;
async function ensureTripReferenceColumn(executor = { query }) {
  if (tripReferenceColumnEnsured) return;
  await executor.query(`
    alter table public.trips
      add column if not exists trip_number text
  `);
  await executor.query(`
    create sequence if not exists public.trips_trip_number_seq
      as integer
      start with 1
      increment by 1
      minvalue 1
      maxvalue 9999
      no cycle
  `);
  await executor.query(`
    select setval(
      'public.trips_trip_number_seq',
      greatest(
        1,
        coalesce((
          select max(nullif(regexp_replace(trip_number, '[^0-9]', '', 'g'), '')::int)
          from public.trips
        ), 0) + 1
      ),
      false
    )
  `);
  await executor.query(`
    create unique index if not exists trips_trip_number_unique
      on public.trips (trip_number)
      where trip_number is not null
  `);
  tripReferenceColumnEnsured = true;
}

// batch_id groups trips created together from one multi-date post (or a
// single date, which is just a batch of one) — lets admin and the traveler's
// own dashboard show "1 posting, N dates" instead of N separate trip rows.
let tripBatchColumnEnsured = false;
export async function ensureTripBatchColumn(executor = { query }) {
  if (tripBatchColumnEnsured) return;
  await executor.query(`
    alter table public.trips
      add column if not exists batch_id uuid
  `);
  await executor.query(`
    create index if not exists trips_batch_id_idx
      on public.trips (batch_id)
      where batch_id is not null
  `);
  tripBatchColumnEnsured = true;
}

async function nextTripNumber() {
  const row = await queryOne(
    `select lpad(nextval('public.trips_trip_number_seq')::text, 4, '0') as trip_number`,
  );
  return row?.trip_number;
}

function normalizeReviewRow(row) {
  if (!row) return null;

  const reviewer = row.user_id
    ? maskPublicUserName({
        _id: row.user_id,
        id: row.user_id,
        firstName: row.user_first_name,
        lastName: row.user_last_name,
        accountType: row.user_account_type,
        companyName: row.user_company_name,
        tradingName: row.user_trading_name,
        email: row.user_email,
        image: row.user_image_url,
        avatar: row.user_image_url,
        selectedAvatar: row.user_selected_avatar,
      }, 'User')
    : null;

  return {
    user: reviewer,
    rating: toNumber(row.rating),
    comment: row.comment,
    date: row.created_at,
  };
}

function normalizeTripStatus(row) {
  const rawStatus = (row?.status || 'pending_admin_review').toString().toLowerCase();
  if (['active', 'verified', 'approved', 'live'].includes(rawStatus)) {
    return row?.travel_document_verified === true ? 'active' : 'pending';
  }
  if (['pending_admin_review', 'pending_review', 'admin_review'].includes(rawStatus)) {
    return 'pending';
  }
  return rawStatus;
}

function normalizeTripRow(row, reviews = []) {
  if (!row) return null;

  const normalizedReviews = reviews.filter(Boolean);
  const totalReviews = normalizedReviews.length;
  const averageRating = totalReviews
    ? Number((normalizedReviews.reduce((sum, review) => sum + toNumber(review.rating), 0) / totalReviews).toFixed(2))
    : 0;

  const user = row.user_id
    ? maskPublicUserName({
        _id: row.user_id,
        id: row.user_id,
        firstName: row.user_first_name,
        lastName: row.user_last_name,
        accountType: row.user_account_type,
        companyName: row.user_company_name,
        tradingName: row.user_trading_name,
        email: row.user_email,
        image: row.user_image_url,
        avatar: row.user_image_url,
        selectedAvatar: row.user_selected_avatar,
        bio: row.user_bio || null,
      }, 'Traveler')
    : null;
  const status = normalizeTripStatus(row);

  return {
    id: row.id,
    _id: row.id,
    tripNumber: row.trip_number,
    trip_number: row.trip_number,
    batchId: row.batch_id,
    userId: row.user_id,
    user,
    isBusinessService: row.is_business_service === true,
    serviceName: row.service_name || null,
    fromLocation: row.from_location,
    fromCountry: row.from_country,
    toLocation: row.to_location,
    toCountry: row.to_country,
    collectionCity: row.collection_city,
    collectionCountry: row.collection_country,
    departureDate: row.departure_date,
    arrivalDate: row.arrival_date,
    totalKg: toNumber(row.total_kg, toNumber(row.available_kg)),
    availableKg: toNumber(row.available_kg),
    soldKg: toNumber(row.sold_kg),
    reservedKg: toNumber(row.reserved_kg),
    remainingKg: toNumber(row.available_kg),
    travelMeans: row.travel_means,
    status,
    request: toNumber(row.request_count),
    reviews: normalizedReviews,
    totalReviews,
    averageRating,
    pricePerKg: toNumber(row.price_per_kg),
    currency: row.currency,
    landmark: row.landmark,
    travelDocument: row.travel_document_url,
    travelDocumentVerified: row.travel_document_verified,
    travelDocumentUploadedAt: row.travel_document_uploaded_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activeShipmentCount: toNumber(row.active_shipment_count),
    bookingStatusSummary: row.booking_status_summary || 'No active bookings',
    grossSales: toNumber(row.gross_sales),
    commissionAmount: toNumber(row.commission_amount),
    travelerEarnings: toNumber(row.traveler_earnings),
    payoutAmount: toNumber(row.traveler_earnings),
    payoutStatus: row.payout_status || 'pending',
  };
}

const baseTripSelect = `
  select
    t.id,
    t.trip_number,
    t.batch_id,
    t.user_id,
    t.from_location,
    t.from_country,
    t.to_location,
    t.to_country,
    t.collection_city,
    t.collection_country,
    t.price_per_kg,
    t.currency,
    t.landmark,
    t.is_business_service,
    t.service_name,
    t.departure_date,
    t.arrival_date,
    coalesce(nullif(t.total_kg, 0), greatest(coalesce(t.available_kg, 0) + coalesce(trip_stats.sold_kg, 0) + coalesce(trip_stats.reserved_kg, 0), coalesce(t.available_kg, 0))) as total_kg,
    greatest(0, coalesce(nullif(t.total_kg, 0), greatest(coalesce(t.available_kg, 0) + coalesce(trip_stats.sold_kg, 0) + coalesce(trip_stats.reserved_kg, 0), coalesce(t.available_kg, 0))) - coalesce(trip_stats.sold_kg, 0) - coalesce(trip_stats.reserved_kg, 0)) as available_kg,
    coalesce(trip_stats.sold_kg, 0) as sold_kg,
    coalesce(trip_stats.reserved_kg, 0) as reserved_kg,
    t.travel_means,
    t.status,
    t.request_count,
    t.travel_document_url,
    t.travel_document_verified,
    t.travel_document_uploaded_at,
    t.created_at,
    t.updated_at,
    p.first_name as user_first_name,
    p.last_name as user_last_name,
    p.account_type as user_account_type,
    p.company_name as user_company_name,
    p.trading_name as user_trading_name,
    p.email as user_email,
    p.image_url as user_image_url,
    p.selected_avatar as user_selected_avatar,
    p.bio as user_bio,
    trip_stats.active_shipment_count,
    trip_stats.booking_status_summary,
    coalesce(trip_stats.traveler_earnings, 0) as gross_sales,
    0::numeric as commission_amount,
    coalesce(trip_stats.traveler_earnings, 0) as traveler_earnings,
    case
      when coalesce(trip_stats.completed_booking_count, 0) > 0 and coalesce(trip_stats.active_shipment_count, 0) = 0 then 'paid'
      when coalesce(trip_stats.completed_booking_count, 0) > 0 then 'partially_paid'
      when coalesce(trip_stats.active_shipment_count, 0) > 0 then 'pending'
      else 'pending'
    end as payout_status
  from public.trips t
  left join public.profiles p on p.id = t.user_id
  left join lateral (
    select
      coalesce(sum(case when sr.status = 'pending' then coalesce(pkg.package_weight, 0) else 0 end), 0) as reserved_kg,
      coalesce(sum(case when sr.status in ('accepted', 'package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering', 'completed') then coalesce(pkg.package_weight, 0) else 0 end), 0) as sold_kg,
      coalesce(sum(case when sr.status in ('accepted', 'package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering') then coalesce(pkg.package_weight, 0) else 0 end), 0) as pending_kg,
      coalesce(sum(
        case
          when sr.status in ('accepted', 'package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering', 'completed')
            then coalesce(sr.traveler_payout, sr.amount, 0)
          else 0
        end
      ), 0) as traveler_earnings,
      count(*) filter (where sr.status in ('pending', 'accepted', 'package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering'))::int as active_shipment_count,
      count(*) filter (where sr.status = 'pending')::int as pending_booking_count,
      count(*) filter (where sr.status = 'accepted')::int as accepted_booking_count,
      count(*) filter (where sr.status in ('package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering'))::int as in_transit_booking_count,
      count(*) filter (where sr.status = 'completed')::int as completed_booking_count,
      trim(
        both ' ' from concat_ws(
          ' · ',
          case when count(*) filter (where sr.status = 'pending') > 0 then (count(*) filter (where sr.status = 'pending'))::text || ' pending' end,
          case when count(*) filter (where sr.status = 'accepted') > 0 then (count(*) filter (where sr.status = 'accepted'))::text || ' approved' end,
          case when count(*) filter (where sr.status in ('package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering')) > 0 then (count(*) filter (where sr.status in ('package_received', 'delivery_started', 'intransit', 'arrived_at_hub', 'delivering')))::text || ' in transit' end,
          case when count(*) filter (where sr.status = 'completed') > 0 then (count(*) filter (where sr.status = 'completed'))::text || ' delivered' end
        )
      ) as booking_status_summary
    from public.shipment_requests sr
    left join public.packages pkg on pkg.id = sr.package_id
    where sr.trip_id = t.id
  ) trip_stats on true
`;

async function fetchTripReviews(tripId) {
  const result = await query(
    `
      select
        r.trip_id,
        r.user_id,
        r.rating,
        r.comment,
        r.created_at,
        p.first_name as user_first_name,
        p.last_name as user_last_name,
        p.account_type as user_account_type,
        p.company_name as user_company_name,
        p.trading_name as user_trading_name,
        p.email as user_email,
        p.image_url as user_image_url,
        p.selected_avatar as user_selected_avatar
      from public.trip_reviews r
      left join public.profiles p on p.id = r.user_id
      where r.trip_id = $1
      order by r.created_at desc
    `,
    [tripId],
  );

  return result.rows.map(normalizeReviewRow);
}

export async function getTripPricingSettings() {
  const settings = await queryOne(
    `
      select supported_african_currencies, max_global_price_usd, max_african_price_ngn
      from public.app_settings
      order by created_at asc
      limit 1
    `,
  );

  return {
    supportedAfricanCurrencies: settings?.supported_african_currencies || DEFAULT_AFRICAN_CURRENCIES,
    maxGlobalPriceUsd: toNumber(settings?.max_global_price_usd, 15),
    maxAfricanPriceNgn: toNumber(settings?.max_african_price_ngn, 6000),
  };
}

export async function createTripRecord({
  userId,
  fromLocation,
  fromCountry,
  toLocation,
  toCountry,
  collectionCity = null,
  collectionCountry = null,
  departureDate,
  arrivalDate,
  availableKg,
  travelMeans,
  pricePerKg,
  currency,
  landmark,
  travelDocument,
  proofExempt = false,
  batchId = null,
  // Every trip normally starts 'pending_admin_review' — even business-account
  // ones (proofExempt only skips the travel-document requirement). Admin-
  // initiated trip creation is the one legitimate exception: the admin IS the
  // approver, so that path passes status: 'active' directly.
  status = 'pending_admin_review',
  travelDocumentVerified = proofExempt,
  // A business's standing per-kg service (e.g. "Express"), not tied to one
  // route/date — reuses the trips table + this same status/document pipeline
  // so it goes through the identical checkout-preview pricing as a real trip.
  isBusinessService = false,
  serviceName = null,
}) {
  await ensureTripCapacityColumns({ query });
  await ensureTripReferenceColumn({ query });
  await ensureTripBatchColumn({ query });

  let trip;
  for (let attempt = 0; attempt < 8 && !trip; attempt += 1) {
    const tripNumber = await nextTripNumber();
    try {
      trip = await queryOne(
        `
          insert into public.trips (
            user_id,
            trip_number,
            batch_id,
            from_location,
            from_country,
            to_location,
            to_country,
            collection_city,
            collection_country,
            departure_date,
            arrival_date,
            total_kg,
            available_kg,
            sold_kg,
            reserved_kg,
            travel_means,
            price_per_kg,
            currency,
            landmark,
            travel_document_url,
            travel_document_uploaded_at,
            travel_document_verified,
            status,
            is_business_service,
            service_name
          )
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,0,0,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
          returning id
        `,
        [
          userId,
          tripNumber,
          batchId,
          fromLocation,
          fromCountry,
          toLocation,
          toCountry,
          collectionCity,
          collectionCountry,
          departureDate,
          arrivalDate,
          availableKg,
          travelMeans,
          pricePerKg,
          currency,
          landmark,
          travelDocument,
          travelDocument ? departureDate : null,
          travelDocumentVerified,
          status,
          isBusinessService,
          serviceName,
        ],
      );
      await recordOperationalEvent(null, {
        entityType: 'trip',
        entityId: trip.id,
        eventType: 'created',
        status,
        actorUserId: userId,
        travelerId: userId,
        tripId: trip.id,
        currency,
        packageWeight: availableKg,
        metadata: {
          tripNumber,
          fromLocation,
          fromCountry,
          proofExempt,
          toLocation,
          toCountry,
          departureDate,
          arrivalDate,
          pricePerKg,
          travelMeans,
        },
      });
    } catch (error) {
      if (error?.code !== '23505') throw error;
    }
  }

  if (!trip) {
    throw new Error('Could not allocate a trip number. Please try again.');
  }

  return getTripById(trip.id);
}

export async function listTripsByUserId(userId) {
  await ensureTripCapacityColumns({ query });
  await ensureTripReferenceColumn({ query });
  await ensureTripBatchColumn({ query });

  // Auto-archive trips whose departure date has passed and are still active/verified
  await query(
    `UPDATE public.trips
     SET status = 'completed', updated_at = NOW()
     WHERE user_id = $1
       AND departure_date < NOW()
       AND status IN ('active', 'verified', 'pending_admin_review')`,
    [userId],
  );

  const result = await query(
    `${baseTripSelect}
      where t.user_id = $1
      order by t.created_at desc`,
    [userId],
  );

  return Promise.all(
    result.rows.map(async (row) => normalizeTripRow(row, await fetchTripReviews(row.id))),
  );
}

export async function getTripById(tripId) {
  await ensureTripCapacityColumns({ query });
  await ensureTripReferenceColumn({ query });
  await ensureTripBatchColumn({ query });
  const row = await queryOne(`${baseTripSelect} where t.id = $1`, [tripId]);
  if (!row) return null;
  return normalizeTripRow(row, await fetchTripReviews(tripId));
}

export async function getTripOwnedByUser(tripId, userId) {
  await ensureTripCapacityColumns({ query });
  await ensureTripReferenceColumn({ query });
  await ensureTripBatchColumn({ query });
  const row = await queryOne(`${baseTripSelect} where t.id = $1 and t.user_id = $2`, [tripId, userId]);
  if (!row) return null;
  return normalizeTripRow(row, await fetchTripReviews(tripId));
}

export async function updateTripRecord(tripId, userId, updates) {
  await ensureTripCapacityColumns({ query });
  await ensureTripReferenceColumn({ query });
  await ensureTripBatchColumn({ query });
  const fields = [];
  const values = [];
  let index = 1;

  for (const [column, value] of Object.entries(updates)) {
    fields.push(`${column} = $${index}`);
    values.push(value);
    index += 1;
  }

  if (!fields.length) {
    return getTripOwnedByUser(tripId, userId);
  }

  values.push(tripId, userId);

  const updated = await queryOne(
    `
      update public.trips
      set ${fields.join(', ')}, updated_at = timezone('utc', now())
      where id = $${index} and user_id = $${index + 1}
      returning id
    `,
    values,
  );

  if (!updated) return null;
  return getTripById(updated.id);
}

export async function deleteTripRecord(tripId, userId) {
  const trip = await queryOne(
    `SELECT departure_date FROM public.trips WHERE id = $1 AND user_id = $2`,
    [tripId, userId],
  );
  if (!trip) return false;

  // Block deletion if departure date has passed — move to history instead
  if (trip.departure_date && new Date(trip.departure_date) < new Date()) {
    // Auto-archive: mark as completed so it appears in history
    await query(
      `UPDATE public.trips SET status = 'completed', updated_at = NOW() WHERE id = $1`,
      [tripId],
    );
    throw Object.assign(new Error('This trip has already departed and has been moved to your history.'), { code: 'TRIP_ALREADY_DEPARTED' });
  }

  // Block deletion if the trip was ever booked (even once, even if cancelled/completed)
  const anyRequest = await queryOne(
    `SELECT id FROM public.shipment_requests WHERE trip_id = $1 LIMIT 1`,
    [tripId],
  );
  if (anyRequest) {
    throw Object.assign(new Error('Cannot delete a trip that has been booked. Trips with any bookings are kept for history.'), { code: 'TRIP_HAS_BOOKINGS' });
  }

  const deleted = await queryOne(
    `DELETE FROM public.trips WHERE id = $1 AND user_id = $2 RETURNING id`,
    [tripId, userId],
  );

  return Boolean(deleted);
}

export async function listActiveAdminEmails() {
  const result = await query(
    `
      select email
      from public.admin_users
      where is_active = true and email is not null and email <> ''
    `,
  );

  return result.rows.map((row) => row.email).filter(Boolean);
}

export async function userHasCompletedTripRequest(userId, tripId) {
  const record = await queryOne(
    `
      select id
      from public.shipment_requests
      where sender_id = $1 and trip_id = $2 and status = 'completed'
      limit 1
    `,
    [userId, tripId],
  );

  return Boolean(record);
}

export async function addTripReview({ tripId, userId, rating, comment }) {
  return withTransaction(async (client) => {
    const review = await client.query(
      `
        insert into public.trip_reviews (trip_id, user_id, rating, comment)
        values ($1, $2, $3, $4)
        returning id
      `,
      [tripId, userId, rating, comment || null],
    );

    return review.rows[0];
  });
}

export async function getReviewsForUser(userId) {
  const result = await query(
    `
      select
        r.id,
        r.rating,
        r.comment,
        r.created_at,
        t.from_location,
        t.to_location,
        p.first_name as reviewer_first_name,
        p.last_name  as reviewer_last_name,
        p.image_url  as reviewer_image_url,
        p.selected_avatar as reviewer_avatar
      from public.trip_reviews r
      inner join public.trips t on t.traveler_id = $1 and t.id = r.trip_id
      left  join public.profiles p on p.id = r.user_id
      UNION ALL
      SELECT sr.id, sr.rating, sr.comment, sr.created_at, t.from_location, t.to_location,
        p.first_name AS reviewer_first_name, p.last_name AS reviewer_last_name,
        p.image_url AS reviewer_image_url, p.selected_avatar AS reviewer_avatar
      FROM public.shipment_reviews sr
      JOIN public.shipment_requests req ON req.id = sr.request_id
      JOIN public.trips t ON t.id = req.trip_id
      LEFT JOIN public.profiles p ON p.id = sr.reviewer_id
      WHERE sr.target_user_id = $1 AND sr.reviewer_role = 'traveler'
      ORDER BY created_at DESC
      LIMIT 50
    `,
    [userId],
  );

  return result.rows.map((row) => ({
    id: row.id,
    rating: parseFloat(row.rating) || 0,
    comment: row.comment || null,
    createdAt: row.created_at,
    route: row.from_location && row.to_location ? `${row.from_location} → ${row.to_location}` : null,
    reviewer: {
      firstName: row.reviewer_first_name,
      lastName: row.reviewer_last_name,
      imageUrl: row.reviewer_image_url || null,
      selectedAvatar: row.reviewer_avatar || null,
    },
  }));
}
