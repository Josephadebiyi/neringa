import { attachListingQuotes } from '../services/tripListingQuotes.js';
import { searchTravelerTrips } from '../lib/postgres/shipping.js';

export const getTravelers = async (req, res) => {
  try {
    const currentUserId = req.user?.id || req.user?._id;
    const rawFrom = (req.query.fromLocation || req.query.from || '').toString().trim();
    const rawTo = (req.query.toLocation || req.query.to || '').toString().trim();
    const date = (req.query.date || '').toString().trim();
    const explicitFromCountry = (req.query.fromCountry || '').toString().trim();
    const explicitToCountry = (req.query.toCountry || '').toString().trim();

    const splitLocation = (value) => {
      if (!value) return { city: '', country: '' };
      const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
      return { city: parts[0] || '', country: (parts.length > 1 ? parts.at(-1) : '') };
    };

    const fromParts = splitLocation(rawFrom);
    const toParts = splitLocation(rawTo);

    const { trips, findUsers } = await searchTravelerTrips({
      currentUserId,
      fromLocation: rawFrom,
      toLocation: rawTo,
      fromCountry: explicitFromCountry || fromParts.country,
      toCountry: explicitToCountry || toParts.country,
      date: date || null,
    });

    try { await attachListingQuotes(trips, req.query.senderCurrency); }
    catch (error) { console.warn('Search listing quote cache unavailable:', error.message); }

    return res.status(200).json({
      message: trips.length ? 'Successfully retrieved travelers' : 'No travelers found',
      data: { findUsers, gettravelers: trips, travelers: trips, trips },
      success: true,
      error: false,
    });
  } catch (error) {
    console.error('Error fetching travelers:', error);
    return res.status(500).json({ message: 'Internal server error' });
  }
};
