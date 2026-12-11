import 'dart:math' as math;
// This app uses live accounts and the configured backend in every build.
// Demo fixtures remain available for isolated tests only.

import 'package:dio/dio.dart';

const bool kDemoMode = false;

class DemoData {
  DemoData._();

  static const String userId = 'demo-user-001';

  static final Map<String, dynamic> user = {
    '_id': userId,
    'email': 'demo@bago.app',
    'firstName': 'Tolu',
    'lastName': 'Adeyemi',
    'phone': '+2348000000000',
    'country': 'Nigeria',
    'role': 'sender',
    'isVerified': true,
    'emailVerified': true,
    'phoneVerified': true,
    'kycStatus': 'approved',
    'acceptedTerms': true,
    'currency': 'NGN',
    'walletCurrency': 'NGN',
    'walletBalance': 86000,
    'escrowBalance': 24500,
    'rating': 4.9,
    'ratingCount': 18,
    'bio': 'Sending gifts home and abroad with Bago.',
    'createdAt': '2026-03-02T09:00:00.000Z',
  };

  static Map<String, dynamic> _person(String id, String first, String last,
          {double rating = 4.8, String? bio}) =>
      {
        '_id': id,
        'firstName': first,
        'lastName': last,
        'email': '${first.toLowerCase()}@example.com',
        'rating': rating,
        'averageRating': rating,
        'isVerified': true,
        'kycStatus': 'approved',
        if (bio != null) 'bio': bio,
      };

  static final Map<String, dynamic> _daniel = _person(
      'demo-trav-daniel', 'Daniel', 'Okafor',
      rating: 4.9, bio: 'Flying Lagos ⇄ London every month.');
  static final Map<String, dynamic> _amara = _person(
      'demo-trav-amara', 'Amara', 'Nwosu',
      rating: 5.0, bio: 'Nurse in Manchester, home for the holidays.');
  static final Map<String, dynamic> _kwame = _person(
      'demo-trav-kwame', 'Kwame', 'Mensah',
      rating: 4.7, bio: 'Accra ⇄ Toronto, careful with fragile items.');
  static final Map<String, dynamic> _sarah = _person(
      'demo-trav-sarah', 'Sarah', 'Williams',
      rating: 4.8, bio: 'Business trips to Houston twice a month.');

  static Map<String, dynamic> _trip(
    String id,
    Map<String, dynamic> traveler, {
    required String fromCity,
    required String fromCountry,
    required String toCity,
    required String toCountry,
    required String date,
    required double kg,
    required double pricePerKg,
    String means = 'Flight',
  }) =>
      {
        '_id': id,
        'tripNumber': 'BG-${id.hashCode.abs() % 900000 + 100000}',
        'user': traveler,
        'userId': traveler['_id'],
        'fromLocation': fromCity,
        'fromCountry': fromCountry,
        'toLocation': toCity,
        'toCountry': toCountry,
        'departureDate': date,
        'arrivalDate': date,
        'totalKg': kg + 4,
        'availableKg': kg,
        'pricePerKg': pricePerKg,
        'currency': 'NGN',
        'status': 'active',
        'travelMeans': means,
        'averageRating': traveler['rating'],
        'completedTripCount': 12,
        'createdAt': '2026-11-01T10:00:00.000Z',
        'updatedAt': '2026-11-01T10:00:00.000Z',
      };

  static final Map<String, dynamic> _chinedu = _person(
      'demo-trav-chinedu', 'Chinedu', 'Eze',
      rating: 4.9, bio: 'Lagos ⇄ Abuja by road every week.');
  static final Map<String, dynamic> _funke = _person(
      'demo-trav-funke', 'Funke', 'Bello',
      rating: 4.8, bio: 'Driving to Abuja for work most Fridays.');
  static final Map<String, dynamic> _emeka = _person(
      'demo-trav-emeka', 'Emeka', 'Obi',
      rating: 4.9, bio: 'Port Harcourt ⇄ Lagos, oil & gas rotations.');

  static final List<Map<String, dynamic>> trips = [
    // Same city (Bago 2.0): Lekki to Ikeja by motorcycle
    _trip('demo-trip-local', _funke,
        fromCity: 'Lagos',
        fromCountry: 'Nigeria',
        toCity: 'Lagos',
        toCountry: 'Nigeria',
        date: '2026-11-28T09:00:00.000Z',
        kg: 15,
        pricePerKg: 800,
        means: 'motorcycle'),
    // Within Nigeria
    _trip('demo-trip-ng1', _chinedu,
        fromCity: 'Lagos',
        fromCountry: 'Nigeria',
        toCity: 'Abuja',
        toCountry: 'Nigeria',
        date: '2026-11-20T06:30:00.000Z',
        kg: 25,
        pricePerKg: 1500,
        means: 'Bus'),
    _trip('demo-trip-ng2', _funke,
        fromCity: 'Lagos',
        fromCountry: 'Nigeria',
        toCity: 'Abuja',
        toCountry: 'Nigeria',
        date: '2026-11-21T07:00:00.000Z',
        kg: 10,
        pricePerKg: 1800,
        means: 'Car'),
    _trip('demo-trip-ng3', _emeka,
        fromCity: 'Port Harcourt',
        fromCountry: 'Nigeria',
        toCity: 'Lagos',
        toCountry: 'Nigeria',
        date: '2026-11-22T10:15:00.000Z',
        kg: 15,
        pricePerKg: 2200),
    // International
    _trip('demo-trip-1', _daniel,
        fromCity: 'Lagos',
        fromCountry: 'Nigeria',
        toCity: 'London',
        toCountry: 'United Kingdom',
        date: '2026-11-24T09:30:00.000Z',
        kg: 12,
        pricePerKg: 4200),
    _trip('demo-trip-2', _amara,
        fromCity: 'Lagos',
        fromCountry: 'Nigeria',
        toCity: 'Manchester',
        toCountry: 'United Kingdom',
        date: '2026-11-26T13:15:00.000Z',
        kg: 8,
        pricePerKg: 3900),
    _trip('demo-trip-3', _kwame,
        fromCity: 'Accra',
        fromCountry: 'Ghana',
        toCity: 'Toronto',
        toCountry: 'Canada',
        date: '2026-11-28T22:40:00.000Z',
        kg: 20,
        pricePerKg: 4500),
    _trip('demo-trip-4', _sarah,
        fromCity: 'Abuja',
        fromCountry: 'Nigeria',
        toCity: 'Houston',
        toCountry: 'United States',
        date: '2026-12-02T07:05:00.000Z',
        kg: 15,
        pricePerKg: 5100),
  ];

  static Map<String, dynamic> _request(
    String id,
    Map<String, dynamic> trip, {
    required String status,
    required String title,
    required String category,
    required double weight,
    required String tracking,
    String? conversationId,
  }) {
    final traveler = trip['user'] as Map<String, dynamic>;
    final package = {
      '_id': '$id-pkg',
      'title': title,
      'description': title,
      'category': category,
      'packageWeight': weight,
      'value': 60000,
      'fromCity': trip['fromLocation'],
      'fromCountry': trip['fromCountry'],
      'toCity': trip['toLocation'],
      'toCountry': trip['toCountry'],
      'receiverName': 'Bisi Adeyemi',
      'receiverPhone': '+447000000000',
      'deliveryAddress': '${trip['toLocation']} city centre',
    };
    final amount = weight * (trip['pricePerKg'] as num).toDouble();
    return {
      '_id': id,
      'requestId': id,
      'status': status,
      'trackingNumber': tracking,
      'package': package,
      'packageId': package['_id'],
      'trip': trip,
      'tripId': trip['_id'],
      'sender': user,
      'senderId': userId,
      'carrier': traveler,
      'traveler': traveler,
      'travelerId': traveler['_id'],
      'travelerName': '${traveler['firstName']} ${traveler['lastName']}',
      'senderTotalAmount': amount + 168,
      'travelerPayout': amount,
      'insuranceCost': 168,
      'currency': 'NGN',
      'paymentStatus': 'paid',
      'fromCity': trip['fromLocation'],
      'fromCountry': trip['fromCountry'],
      'toCity': trip['toLocation'],
      'toCountry': trip['toCountry'],
      'title': title,
      'category': category,
      'weight': weight,
      'estimatedDeparture': trip['departureDate'],
      'estimatedArrival': trip['arrivalDate'],
      if (conversationId != null) 'conversationId': conversationId,
      'createdAt': '2026-11-10T08:00:00.000Z',
      'updatedAt': '2026-11-11T16:20:00.000Z',
    };
  }

  static Map<String, dynamic> _courierRequest() {
    final trip = {
      ..._tripById('demo-trip-local'),
      '_id': 'demo-trip-my-local',
      'user': user,
      'userId': userId,
    };
    final r = _request('demo-req-courier', trip,
        status: 'package_received',
        title: 'Lunch order for Bisi',
        category: 'Food',
        weight: 1.5,
        tracking: 'BAGO-48214077',
        conversationId: 'demo-chat-courier');
    final sender = _funke;
    return {
      ...r,
      'sender': sender,
      'senderId': sender['_id'],
      'carrier': user,
      'traveler': user,
      'travelerId': userId,
      'travelerName': '${user['firstName']} ${user['lastName']}',
    };
  }

  static Map<String, dynamic> _tripById(String id) =>
      trips.firstWhere((t) => t['_id'] == id);

  static final List<Map<String, dynamic>> requests = [
    _request('demo-req-local', _tripById('demo-trip-local'),
        status: 'intransit',
        title: 'Phone charger & cables',
        category: 'Electronics',
        weight: 1,
        tracking: 'BAGO-48214001',
        conversationId: 'demo-chat-local'),
    // The demo user is the courier on this one: open it and "Share live
    // location" to put this device's real GPS on the map.
    _courierRequest(),
    _request('demo-req-1', _tripById('demo-trip-1'),
        status: 'intransit',
        title: 'Birthday gift box',
        category: 'Gifts',
        weight: 2,
        tracking: 'BAGO-48213907',
        conversationId: 'demo-chat-1'),
    _request('demo-req-2', _tripById('demo-trip-ng1'),
        status: 'accepted',
        title: 'Documents & passport photos',
        category: 'Documents',
        weight: 0.5,
        tracking: 'BAGO-48213955',
        conversationId: 'demo-chat-2'),
    _request('demo-req-3', _tripById('demo-trip-3'),
        status: 'delivered',
        title: 'Ankara fabrics',
        category: 'Clothing',
        weight: 3,
        tracking: 'BAGO-48213812',
        conversationId: 'demo-chat-3'),
  ];

  static Map<String, dynamic> _msg(
          String id, String chatId, String from, String text, String at) =>
      {
        '_id': id,
        'conversationId': chatId,
        'sender': from,
        'senderId': from,
        'content': text,
        'type': 'text',
        'isRead': true,
        'createdAt': at,
      };

  static final Map<String, List<Map<String, dynamic>>> messages = {
    'demo-chat-local': [
      _msg('local-1', 'demo-chat-local', userId,
          'Hello, is my delivery on the way?', '2026-11-29T12:00:00.000Z')
    ],
    'demo-chat-courier': [
      _msg('courier-1', 'demo-chat-courier', _funke['_id'].toString(),
          'Please let me know when you arrive.', '2026-11-29T12:00:00.000Z')
    ],
    'demo-chat-1': [
      _msg(
          'm1',
          'demo-chat-1',
          userId,
          'Hi Daniel! Can you take a 2kg gift box to London on the 24th?',
          '2026-11-10T08:02:00.000Z'),
      _msg(
          'm2',
          'demo-chat-1',
          'demo-trav-daniel',
          'Of course! Happy to help. I can pick it up in Lekki on Saturday.',
          '2026-11-10T08:05:00.000Z'),
      _msg(
          'm3',
          'demo-chat-1',
          userId,
          'Perfect, payment is done. It\'s held safely in escrow.',
          '2026-11-10T08:07:00.000Z'),
      _msg(
          'm4',
          'demo-chat-1',
          'demo-trav-daniel',
          'Got it 👍 Just landed at Heathrow, delivering tomorrow morning.',
          '2026-11-11T16:20:00.000Z'),
    ],
    'demo-chat-2': [
      _msg(
          'm5',
          'demo-chat-2',
          'demo-trav-chinedu',
          'Hello! I accepted your request. I leave Jibowu park at 6:30am.',
          '2026-11-11T11:00:00.000Z'),
      _msg(
          'm6',
          'demo-chat-2',
          userId,
          'Thank you Chinedu! I\'ll drop it by 6am.',
          '2026-11-11T11:03:00.000Z'),
    ],
    'demo-chat-3': [
      _msg(
          'm7',
          'demo-chat-3',
          'demo-trav-kwame',
          'Delivered! Your sister loved the fabrics 😊',
          '2026-11-09T18:30:00.000Z'),
      _msg('m8', 'demo-chat-3', userId, 'Thank you so much Kwame! ⭐⭐⭐⭐⭐',
          '2026-11-09T18:34:00.000Z'),
    ],
  };

  static List<Map<String, dynamic>> get conversations => [
        for (final r in requests)
          {
            '_id': r['conversationId'],
            'sender': user,
            'senderId': userId,
            'traveler': r['traveler'],
            'travelerId': r['travelerId'],
            'request': r,
            'requestId': r['_id'],
            'activeRequests': [r],
            'lastMessage': messages[r['conversationId']]!.last,
            'unreadCount': r['conversationId'] == 'demo-chat-1' ? 1 : 0,
            'createdAt': r['createdAt'],
            'updatedAt': messages[r['conversationId']]!.last['createdAt'],
          }
      ];

  static final Map<String, dynamic> wallet = {
    'success': true,
    'balance': 86000,
    'walletBalance': 86000,
    'escrowBalance': 24500,
    'escrowDisplayBalance': 24500,
    'currency': 'NGN',
    'walletDisplayCurrency': 'NGN',
    'history': <Map<String, dynamic>>[],
  };

  static const List<Map<String, dynamic>> _demoTransports = [
    {
      'key': 'walking',
      'label': 'Walking',
      'kinds': ['local'],
      'maxKg': 5,
      'role': 'self',
      'usesVehicle': false
    },
    {
      'key': 'bicycle',
      'label': 'Bicycle',
      'kinds': ['local'],
      'maxKg': 15,
      'role': 'driver',
      'usesVehicle': true
    },
    {
      'key': 'scooter',
      'label': 'Scooter',
      'kinds': ['local'],
      'maxKg': 20,
      'role': 'driver',
      'usesVehicle': true
    },
    {
      'key': 'motorcycle',
      'label': 'Motorcycle',
      'kinds': ['local', 'intercity'],
      'maxKg': 40,
      'role': 'driver',
      'usesVehicle': true
    },
    {
      'key': 'car',
      'label': 'Car',
      'kinds': ['local', 'intercity', 'international'],
      'maxKg': 200,
      'role': 'driver',
      'usesVehicle': true
    },
    {
      'key': 'van',
      'label': 'Van',
      'kinds': ['local', 'intercity', 'international'],
      'maxKg': 1000,
      'role': 'driver',
      'usesVehicle': true
    },
    {
      'key': 'truck',
      'label': 'Truck',
      'kinds': ['local', 'intercity', 'international'],
      'maxKg': 10000,
      'role': 'driver',
      'usesVehicle': true
    },
    {
      'key': 'bus',
      'label': 'Bus',
      'kinds': ['intercity', 'international'],
      'maxKg': 30,
      'role': 'passenger',
      'usesVehicle': false
    },
    {
      'key': 'train',
      'label': 'Train',
      'kinds': ['intercity', 'international'],
      'maxKg': 30,
      'role': 'passenger',
      'usesVehicle': false
    },
    {
      'key': 'flight',
      'label': 'Airplane',
      'kinds': ['intercity', 'international'],
      'maxKg': 46,
      'role': 'passenger',
      'usesVehicle': false
    },
    {
      'key': 'ship',
      'label': 'Ship',
      'kinds': ['intercity', 'international'],
      'maxKg': 100,
      'role': 'passenger',
      'usesVehicle': false
    },
  ];

  static Map<String, dynamic> _demoNearby(double lat, double lng) {
    const people = [
      (
        'Funke',
        'motorcycle',
        'Red Bajaj Boxer',
        0.6,
        0.004,
        0.003,
        2500.0,
        4.9,
        48
      ),
      ('Tunde', 'bicycle', 'Blue bicycle', 1.1, -0.006, 0.008, 1500.0, 4.7, 12),
      (
        'Swift Couriers',
        'van',
        'White Toyota Hiace',
        1.9,
        0.012,
        -0.010,
        null,
        4.8,
        310
      ),
      (
        'Amaka',
        'car',
        'Silver Toyota Corolla',
        2.4,
        -0.016,
        -0.012,
        4200.0,
        5.0,
        27
      ),
      (
        'Musa',
        'motorcycle',
        'Black Honda Ace',
        2.8,
        0.020,
        0.014,
        2200.0,
        4.6,
        63
      ),
    ];
    return {
      'radiusKm': 3,
      'defaultRadiusKm': 3,
      'maxRadiusKm': 5,
      'partners': [
        for (final p in people)
          {
            'id': 'demo-courier-${p.$1.toLowerCase().replaceAll(' ', '-')}',
            'name': p.$1,
            'verified': true,
            'rating': p.$8,
            'completedDeliveries': p.$9,
            'transportMethod': p.$2,
            'vehicle': {'type': p.$2, 'make': p.$3, 'model': '', 'colour': ''},
            'distanceKm': p.$4,
            'approx': {'lat': lat + p.$5, 'lng': lng + p.$6},
            'price': p.$7 == null ? null : {'amount': p.$7, 'currency': 'NGN'},
            'quoteOnly': p.$7 == null,
          },
      ],
    };
  }

  static final List<Map<String, dynamic>> _demoVehicles = [
    _demoVehicleFrom({
      'vehicleType': 'motorcycle',
      'make': 'Bajaj',
      'model': 'Boxer',
      'colour': 'Red',
      'licencePlate': 'LSR 482 KJ',
      'usualCapacity': ['small', 'medium']
    }, 'demo-veh-1')
      ..['isDefault'] = true,
    _demoVehicleFrom({
      'vehicleType': 'car',
      'make': 'Toyota',
      'model': 'Corolla',
      'colour': 'Silver',
      'licencePlate': 'KJA 120 AB'
    }, 'demo-veh-2'),
  ];

  static Map<String, dynamic> _demoVehicleFrom(
      Map<String, dynamic> d, String id) {
    final make = '${d['make'] ?? ''}'.trim();
    final model = '${d['model'] ?? ''}'.trim();
    final type = '${d['vehicleType'] ?? 'car'}';
    return {
      'id': id,
      'vehicleType': type,
      'make': make,
      'model': model,
      'colour': d['colour'],
      'licencePlate': '${d['licencePlate'] ?? ''}'.toUpperCase(),
      'usualCapacity': d['usualCapacity'] ?? <String>[],
      'isDefault': d['isDefault'] == true,
      'verificationStatus': 'unverified',
      'label': [make, model].where((x) => x.isNotEmpty).join(' ').isEmpty
          ? type
          : [make, model].where((x) => x.isNotEmpty).join(' '),
    };
  }

  static const List<List<String>> _demoCatalog = [
    ['car', 'Toyota', 'Corolla'],
    ['car', 'Toyota', 'Camry'],
    ['car', 'Honda', 'Accord'],
    ['car', 'Hyundai', 'Elantra'],
    ['suv', 'Toyota', 'RAV4'],
    ['suv', 'Lexus', 'RX 350'],
    ['van', 'Toyota', 'Hiace'],
    ['van', 'Mercedes-Benz', 'Sprinter'],
    ['truck', 'Isuzu', 'NPR'],
    ['motorcycle', 'Bajaj', 'Boxer'],
    ['motorcycle', 'Honda', 'Ace 125'],
    ['motorcycle', 'TVS', 'Apache'],
  ];

  /// Drop-off pins saved by the sender, per delivery.
  static final Map<String, Map<String, dynamic>> _demoDropoff = {};

  // Positions from this device's real GPS while "Share live location" is on.
  static final List<Map<String, dynamic>> _realPings = [];
  static String? _realPingsFor;

  static Map<String, dynamic> _demoRealTracking(String requestId) {
    final cur = _realPings.last;
    final first = _realPings.first;
    // Drop-off about 4 km north-west of where sharing started.
    final pinned = _demoDropoff[requestId];
    final drop = pinned != null
        ? {'lat': pinned['lat'] as double, 'lng': pinned['lng'] as double}
        : {
            'lat': (first['lat'] as double) + 0.028,
            'lng': (first['lng'] as double) - 0.022
          };
    double km(Map a, Map b) {
      const r = 6371.0;
      final dLat =
          ((b['lat'] as double) - (a['lat'] as double)) * math.pi / 180;
      final dLng =
          ((b['lng'] as double) - (a['lng'] as double)) * math.pi / 180;
      final h = math.pow(math.sin(dLat / 2), 2) +
          math.cos((a['lat'] as double) * math.pi / 180) *
              math.cos((b['lat'] as double) * math.pi / 180) *
              math.pow(math.sin(dLng / 2), 2);
      return 2 * r * math.asin(math.sqrt(h));
    }

    final remaining = km(cur, drop);
    return {
      ..._demoTracking(requestId),
      'pickup': {'lat': first['lat'], 'lng': first['lng']},
      'dropoff': drop,
      'dropoffAddress': pinned?['address'] ?? 'Demo drop-off',
      'current': cur,
      'path': List<Map<String, dynamic>>.from(_realPings),
      'remainingKm': double.parse(remaining.toStringAsFixed(1)),
      'etaMinutes': (remaining * 1.3 / 22 * 60).round().clamp(1, 999),
      'alerts': <Object>[],
    };
  }

  // Simulated courier: Lekki -> Ikeja over ~3 minutes, with a detour towards
  // Ajah in the middle that raises an "off route" alert, then back on route.
  static DateTime? _trackingStart;
  static Map<String, dynamic> _demoTracking(String requestId) {
    _trackingStart ??= DateTime.now();
    const route = [
      [6.4474, 3.4723],
      [6.4552, 3.4602],
      [6.4630, 3.4480],
      [6.4700, 3.4640],
      [6.4655, 3.4890],
      [6.4720, 3.4560],
      [6.4890, 3.4300],
      [6.5100, 3.4100],
      [6.5350, 3.3900],
      [6.5600, 3.3750],
      [6.5820, 3.3620],
      [6.6018, 3.3515],
    ];
    final elapsed = DateTime.now().difference(_trackingStart!).inSeconds;
    final f = ((elapsed % 180) / 180) * (route.length - 1);
    final i = f.floor().clamp(0, route.length - 2);
    final t = f - i;
    final lat = route[i][0] + (route[i + 1][0] - route[i][0]) * t;
    final lng = route[i][1] + (route[i + 1][1] - route[i][1]) * t;
    final offRoute = i >= 3 && i <= 4;
    final heading = (math.atan2(route[i + 1][1] - route[i][1],
                    route[i + 1][0] - route[i][0]) *
                180 /
                math.pi +
            360) %
        360;
    final remaining = (route.length - 1 - f) * 1.7;
    final now = DateTime.now().toUtc();
    return {
      'requestId': requestId,
      'trackingNumber': 'BAGO-48214001',
      'status': 'intransit',
      'statusLabel': 'On the way',
      'isLocal': true,
      'live': true,
      'traveler': {
        'firstName': 'Funke',
        'rating': 4.9,
        'transport': 'motorcycle',
        'vehicle': {
          'type': 'motorcycle',
          'make': 'Bajaj',
          'model': 'Boxer',
          'colour': 'Red',
          'licencePlate': 'LSR 482 KJ'
        },
      },
      'pickup': {'lat': route.first[0], 'lng': route.first[1]},
      'dropoff': {'lat': route.last[0], 'lng': route.last[1]},
      'dropoffAddress': 'Allen Avenue, Ikeja',
      'current': {
        'lat': lat,
        'lng': lng,
        'heading': heading,
        'at': now.toIso8601String()
      },
      'remainingKm': double.parse(remaining.toStringAsFixed(1)),
      'etaMinutes': (remaining * 1.3 / 22 * 60).round().clamp(1, 999),
      'path': [
        for (var k = 0; k <= i; k++) {'lat': route[k][0], 'lng': route[k][1]},
        {'lat': lat, 'lng': lng, 'at': now.toIso8601String()},
      ],
      'alerts': [
        if (offRoute)
          {
            'id': 1,
            'kind': 'off_route',
            'open': true,
            'at': now.toIso8601String()
          },
      ],
    };
  }

  // Demo Bago balances: ₦2,000 shipping credit and the demo wallet.
  static double _lastDemoTotal = 0;
  static const double _demoCredit = 2000;

  /// Same rules as the server: credits up to half of Bago's fee (20%), then
  /// the wallet (optionally capped by the sender), then the card.
  static Map<String, dynamic> _demoFunding(Map data) {
    double r2(num v) => (v * 100).round() / 100;
    final total = _lastDemoTotal > 0
        ? _lastDemoTotal
        : num.tryParse('${data['amount'] ?? 0}')?.toDouble() ?? 0;
    final fee = r2(total - total / 1.2);
    final creditMax =
        r2([_demoCredit, fee * 0.5].reduce((a, b) => a < b ? a : b));
    final walletBalance = (user['walletBalance'] as num).toDouble();
    final limit = num.tryParse('${data['walletAmount'] ?? ''}')?.toDouble();
    final walletUsable = limit == null
        ? walletBalance
        : (limit < walletBalance ? limit : walletBalance);
    final credit = data['useCredits'] == true ? creditMax : 0.0;
    final rest = r2(total - credit);
    final wallet = data['useWallet'] == true
        ? r2(walletUsable < rest ? walletUsable : rest)
        : 0.0;
    return {
      'currency': 'NGN',
      'total': total,
      'credit': credit,
      'wallet': wallet,
      'charge': r2(total - credit - wallet),
      'creditDetails': {
        'balance': _demoCredit,
        'maxUsable': creditMax,
        'reason': null
      },
      'walletDetails': {
        'balance': walletBalance,
        'usable': walletUsable,
        'reason': null
      },
    };
  }

  /// Builds the canned response for a request, or returns null to let the
  /// request go to the network (only for public, read-only content).
  static Object? respond(RequestOptions o) {
    final path = Uri.parse(o.path).path;
    final method = o.method.toUpperCase();
    final seg = path.split('/').where((s) => s.isNotEmpty).toList();
    String last([int n = 1]) => seg.length >= n ? seg[seg.length - n] : '';

    // Public marketing content may still come from the real backend.
    if (method == 'GET' &&
        (path.contains('/banners') || path.startsWith('/api/config'))) {
      return null;
    }

    if (path.contains('/getuser') || path.contains('/kyc/status')) {
      return {
        'success': true,
        'user': user,
        'data': user,
        'status': 'approved'
      };
    }
    if (path.contains('/getWallet')) return wallet;
    if (path.contains('/getTravelers')) {
      final to =
          (o.queryParameters['toLocation'] ?? '').toString().toLowerCase();
      final from =
          (o.queryParameters['fromLocation'] ?? '').toString().toLowerCase();
      // Match either way round ("Greater London" vs "London", "FCT, Abuja").
      bool near(String a, String b) =>
          b.isEmpty || a.contains(b) || b.contains(a);
      final hits = trips.where((t) {
        final okFrom = near(t['fromLocation'].toString().toLowerCase(), from);
        final okTo = near(t['toLocation'].toString().toLowerCase(), to);
        return okFrom && okTo;
      }).toList();
      return {'success': true, 'trips': hits.isEmpty ? trips : hits};
    }
    if (path.contains('/MyTrips'))
      return {'success': true, 'trips': <Object>[]};
    if (seg.length >= 4 && seg[2] == 'Trip' && method == 'GET') {
      final trip = trips.firstWhere((t) => t['_id'] == last(),
          orElse: () => trips.first);
      return {'success': true, 'trip': trip};
    }
    if (path.contains('/recentOrder')) {
      return {'success': true, 'packages': requests};
    }
    if (path.contains('/getRequests')) {
      return {'success': true, 'requests': requests};
    }
    if (path.contains('/incoming-requests')) {
      return {'success': true, 'requests': <Object>[]};
    }
    if (seg.length >= 4 && seg[2] == 'request' && last() == 'details') {
      final r = requests.firstWhere((r) => r['_id'] == last(2),
          orElse: () => requests.first);
      return {'success': true, 'data': r};
    }
    if (path.contains('/conversations/unread')) {
      return {'success': true, 'count': 1};
    }
    if (path.contains('/conversations') && last() == 'messages') {
      return {'success': true, 'messages': messages[last(2)] ?? <Object>[]};
    }
    if (path.contains('/conversations') && last() == 'send') {
      final data = o.data is Map ? o.data as Map : const {};
      return {
        'success': true,
        'message': _msg(
            'm${DateTime.now().millisecondsSinceEpoch}',
            last(2),
            userId,
            (data['content'] ?? data['text'] ?? '').toString(),
            DateTime.now().toUtc().toIso8601String()),
      };
    }
    if (path.contains('/conversations/resolve')) {
      return {
        'success': true,
        'conversation': conversations.firstWhere(
            (c) =>
                c['requestId'] ==
                (o.data is Map ? (o.data as Map)['requestId'] : null),
            orElse: () => conversations.first)
      };
    }
    if (path.endsWith('/conversations')) {
      return {'success': true, 'conversations': conversations};
    }
    // Preview fixtures only: no real reward grants, payouts or address-provider calls.
    final demoProgram = <String, dynamic>{
      'type': 'v2',
      'currency': 'NGN',
      'campaignCurrency': 'NGN',
      'welcomeCredit': 2000,
      'firstShipmentCredit': 0,
      'cashPerReferral': 1500,
      'cashbackPercent': 2,
      'creditExpiryDays': 180,
      'maxRedemptionFeeShare': 0.5,
      'milestones': [
        {
          'key': 'verified_active_friend',
          'label':
              'Friend passed KYC and made a confirmed booking or completed a delivery trip',
          'cash': 1000,
          'threshold': 0
        },
        {
          'key': 'first_real_spend',
          'label':
              'First completed delivery paid with real money, not shipping credits',
          'cash': 500,
          'threshold': 0
        },
      ],
    };
    if (path.endsWith('/referral')) {
      return {
        'success': true,
        'data': {
          'code': 'BAGODEMO',
          'program': demoProgram,
          'settings': {'walletCurrency': 'NGN'},
          'referredUsers': [],
          'rewards': []
        }
      };
    }
    if (path.endsWith('/v2/rewards')) {
      return {
        'success': true,
        'data': {
          'enabled': true,
          'campaign': demoProgram,
          'credits': [
            {'currency': 'NGN', 'available': 2000}
          ],
          'pendingWelcome': null
        }
      };
    }
    if (path.endsWith('/v2/rewards/referrals')) {
      return {
        'success': true,
        'data': {
          'enabled': true,
          'program': demoProgram,
          'totals': {'currency': 'NGN', 'paidCash': 200, 'pendingCash': 300},
          'people': [
            {
              'name': 'Demo referral',
              'cashEarned': 500,
              'cashPossible': 1000,
              'steps': [
                {'label': 'Registration', 'done': true},
                {'label': 'Identity verified', 'done': true},
                {'label': 'First completed shipment', 'done': true},
                {
                  'label': 'NGN 10,000 in completed delivery charges',
                  'done': true
                },
                {
                  'label': 'NGN 20,000 in completed delivery charges',
                  'done': false
                },
              ]
            }
          ],
        }
      };
    }
    if (path.endsWith('/v2/search/classify')) {
      final data = o.data is Map ? o.data as Map : const {};
      final a = data['from'] is Map ? data['from'] as Map : const {};
      final b = data['to'] is Map ? data['to'] as Map : const {};
      const continents = {'NG': 'AF', 'GH': 'AF', 'ES': 'EU', 'GB': 'EU'};
      final ca = '${a['countryCode'] ?? ''}'.toUpperCase();
      final cb = '${b['countryCode'] ?? ''}'.toUpperCase();
      final broad =
          ['country', 'state', 'region', 'county'].contains(a['placeType']) ||
              ['country', 'state', 'region', 'county'].contains(b['placeType']);
      final sameCity = a['city'] != null && a['city'] == b['city'];
      return {
        'success': true,
        'data': {
          'category': ca != cb
              ? continents[ca] != null &&
                      continents[cb] != null &&
                      continents[ca] != continents[cb]
                  ? 'intercontinental'
                  : 'international'
              : !broad && sameCity
                  ? 'local'
                  : 'intercity',
          'requiresExactAddress': broad
        }
      };
    }
    final demoPlaces = [
      {
        'placeId': 'demo-lagos-state',
        'primary': 'Lagos State',
        'secondary': 'Nigeria',
        'country': 'Nigeria',
        'countryCode': 'NG',
        'region': 'Lagos',
        'placeType': 'state',
        'lat': 6.6,
        'lng': 3.6
      },
      {
        'placeId': 'demo-lagos-city',
        'primary': 'Lagos',
        'secondary': 'Lagos State, Nigeria',
        'city': 'Lagos',
        'country': 'Nigeria',
        'countryCode': 'NG',
        'region': 'Lagos',
        'placeType': 'city',
        'lat': 6.5244,
        'lng': 3.3792
      },
      {
        'placeId': 'demo-lekki',
        'primary': 'Lekki Phase 1',
        'placeType': 'suburb',
        'region': 'Lagos',
        'secondary': 'Lagos, Nigeria',
        'country': 'Nigeria',
        'countryCode': 'NG',
        'city': 'Lagos',
        'lat': 6.4474,
        'lng': 3.4723
      },
      {
        'placeId': 'demo-ikeja',
        'primary': 'Ikeja',
        'placeType': 'suburb',
        'region': 'Lagos',
        'secondary': 'Lagos, Nigeria',
        'country': 'Nigeria',
        'countryCode': 'NG',
        'city': 'Lagos',
        'lat': 6.6018,
        'lng': 3.3515
      },
      {
        'placeId': 'demo-madrid',
        'primary': 'Madrid Centro',
        'secondary': 'Madrid, Spain',
        'country': 'Spain',
        'countryCode': 'ES',
        'city': 'Madrid',
        'lat': 40.4168,
        'lng': -3.7038
      },
      {
        'placeId': 'demo-accra',
        'primary': 'Osu',
        'secondary': 'Accra, Ghana',
        'country': 'Ghana',
        'countryCode': 'GH',
        'city': 'Accra',
        'lat': 5.556,
        'lng': -0.182
      },
      {
        'placeId': 'demo-london',
        'primary': 'London',
        'secondary': 'United Kingdom',
        'country': 'United Kingdom',
        'countryCode': 'GB',
        'city': 'London',
        'lat': 51.5072,
        'lng': -0.1276
      },
    ];
    if (path.endsWith('/v2/places/autocomplete')) {
      final input = '${o.queryParameters['input'] ?? ''}'.toLowerCase();
      return {
        'success': true,
        'data': {
          'provider': 'demo',
          'attribution': 'Demo locations',
          'suggestions': demoPlaces
              .where((p) => '${p['primary']} ${p['secondary']}'
                  .toLowerCase()
                  .contains(input))
              .map((p) =>
                  {...p, 'description': '${p['primary']}, ${p['secondary']}'})
              .toList()
        }
      };
    }
    if (path.endsWith('/v2/places/details')) {
      final p = demoPlaces.firstWhere(
          (p) => p['placeId'] == o.queryParameters['placeId'],
          orElse: () => demoPlaces.first);
      return {
        'success': true,
        'data': {...p, 'formatted': '${p['primary']}, ${p['secondary']}'}
      };
    }
    // ── Bago 2.0 demo: features, trip rules, vehicles, nearby, live tracking
    if (path.endsWith('/v2/features')) {
      return {
        'success': true,
        'data': {
          for (final k in [
            'places_autocomplete',
            'rewards_v2',
            'vehicles',
            'go_online',
            'global_search',
            'booking_links',
            'live_tracking',
            'local_trips'
          ])
            k: true,
        },
      };
    }
    if (path.endsWith('/v2/trip-rules')) {
      return {
        'success': true,
        'data': {'transports': _demoTransports, 'localTripsEnabled': true}
      };
    }
    if (path.contains('/v2/vehicles/catalog')) {
      final type = '${o.queryParameters['type'] ?? ''}';
      final q = '${o.queryParameters['q'] ?? ''}'.toLowerCase();
      final list = _demoCatalog
          .where((c) =>
              (type.isEmpty || c[0] == type) &&
              '${c[1]} ${c[2]}'.toLowerCase().contains(q))
          .map((c) => {'vehicle_type': c[0], 'make': c[1], 'model': c[2]})
          .toList();
      return {'success': true, 'data': list};
    }
    if (path.endsWith('/v2/vehicles') && method == 'GET') {
      return {'success': true, 'data': _demoVehicles};
    }
    if (path.endsWith('/v2/vehicles') && method == 'POST') {
      final data = o.data is Map
          ? Map<String, dynamic>.from(o.data as Map)
          : <String, dynamic>{};
      final v = _demoVehicleFrom(
          data, 'demo-veh-${DateTime.now().millisecondsSinceEpoch}');
      if (data['isDefault'] == true || _demoVehicles.isEmpty) {
        for (final x in _demoVehicles) {
          x['isDefault'] = false;
        }
        v['isDefault'] = true;
      }
      _demoVehicles.add(v);
      return {'success': true, 'data': v};
    }
    if (path.contains('/v2/vehicles/') &&
        (method == 'PATCH' || method == 'DELETE')) {
      final id = last();
      final i = _demoVehicles.indexWhere((v) => v['id'] == id);
      if (i < 0) return {'success': false, 'message': 'Vehicle not found.'};
      if (method == 'DELETE') {
        final wasDefault = _demoVehicles[i]['isDefault'] == true;
        _demoVehicles.removeAt(i);
        if (wasDefault && _demoVehicles.isNotEmpty)
          _demoVehicles.first['isDefault'] = true;
        return {'success': true, 'data': true};
      }
      final data = o.data is Map
          ? Map<String, dynamic>.from(o.data as Map)
          : <String, dynamic>{};
      if (data['isDefault'] == true) {
        for (final x in _demoVehicles) {
          x['isDefault'] = false;
        }
      }
      final merged = {..._demoVehicles[i], ...data};
      _demoVehicles[i] = _demoVehicleFrom(merged, id)
        ..['isDefault'] = merged['isDefault'] == true;
      return {'success': true, 'data': _demoVehicles[i]};
    }
    if (path.contains('/v2/tracking/') &&
        method == 'PUT' &&
        last() == 'destination') {
      final data = o.data is Map ? o.data as Map : const {};
      final lat = num.tryParse('${data['lat']}')?.toDouble();
      final lng = num.tryParse('${data['lng']}')?.toDouble();
      if (lat != null && lng != null) {
        _demoDropoff[last(2)] = {
          'lat': lat,
          'lng': lng,
          'address': data['address']
        };
      }
      return {
        'success': true,
        'data': {'lat': lat, 'lng': lng}
      };
    }
    if (path.endsWith('/v2/nearby')) {
      final lat =
          num.tryParse('${o.queryParameters['lat']}')?.toDouble() ?? 6.4474;
      final lng =
          num.tryParse('${o.queryParameters['lng']}')?.toDouble() ?? 3.4723;
      return {'success': true, 'data': _demoNearby(lat, lng)};
    }
    // Real device GPS sent while sharing is recorded and drawn on the map.
    if (path.contains('/v2/tracking/') &&
        method == 'POST' &&
        (last() == 'start' || last() == 'ping')) {
      final data = o.data is Map ? o.data as Map : const {};
      final lat = num.tryParse('${data['lat']}')?.toDouble();
      final lng = num.tryParse('${data['lng']}')?.toDouble();
      if (lat != null && lng != null) {
        if (last() == 'start' || _realPingsFor != last(2)) {
          _realPings.clear();
          _realPingsFor = last(2);
        }
        _realPings.add({
          'lat': lat,
          'lng': lng,
          'heading': data['heading'],
          'at': DateTime.now().toUtc().toIso8601String(),
        });
      }
      return {
        'success': true,
        'data': {'newAlerts': <String>[]}
      };
    }
    if (path.contains('/v2/tracking/') &&
        method == 'POST' &&
        last() == 'stop') {
      _realPings.clear();
      return {'success': true, 'data': true};
    }
    if (path.contains('/v2/tracking/') && method == 'GET') {
      final id = last();
      if (_realPings.isNotEmpty && _realPingsFor == id) {
        return {'success': true, 'data': _demoRealTracking(id)};
      }
      if (id == 'demo-req-courier') {
        // Courier view: nothing on the map until this device shares its GPS.
        return {
          'success': true,
          'data': {
            ..._demoTracking(id),
            'trackingNumber': 'BAGO-48214077',
            'status': 'package_received',
            'statusLabel': 'Parcel picked up',
            'live': false,
            'current': null,
            'path': <Object>[],
            'alerts': <Object>[],
            'remainingKm': null,
            'etaMinutes': null,
          },
        };
      }
      final view = _demoTracking(id);
      final pinned = _demoDropoff[id];
      if (pinned != null) {
        view['dropoff'] = {'lat': pinned['lat'], 'lng': pinned['lng']};
        view['dropoffAddress'] = pinned['address'] ?? view['dropoffAddress'];
      }
      return {'success': true, 'data': view};
    }
    if (path.contains('/checkout/funding-options')) {
      final data = o.data is Map ? o.data as Map : const {};
      return {'success': true, 'data': _demoFunding(data)};
    }
    if (path.contains('/payments/flutterwave/initialize') ||
        path.contains('/payments/create-intent')) {
      final data = o.data is Map ? o.data as Map : const {};
      final split = _demoFunding(data);
      if ((data['useCredits'] == true || data['useWallet'] == true) &&
          (split['charge'] as num) <= 0) {
        return {
          'success': true,
          'fullyFunded': true,
          'paymentProvider': 'bago_wallet',
          'reference': 'BAGO-CHK-DEMO-${DateTime.now().millisecondsSinceEpoch}',
          'amount': 0,
          'funding': split,
        };
      }
    }
    if (path.contains('/checkout/shipment-preview')) {
      final data = o.data is Map ? o.data as Map : const {};
      final trip = trips.firstWhere((t) => t['_id'] == data['tripId'],
          orElse: () => trips.first);
      final weight = num.tryParse('${data['weight'] ?? 1}') ?? 1;
      final shipping = (trip['pricePerKg'] as num) * weight;
      final insurance = data['insurance'] == true ? 168 : 0;
      _lastDemoTotal = (shipping + insurance).toDouble();
      return {
        'success': true,
        'preview': {
          'senderCurrency': 'NGN',
          'senderPaymentCurrency': 'NGN',
          'paymentProcessor': 'flutterwave',
          'baseShippingAmount': shipping,
          'shippingAmount': shipping,
          'insuranceAmount': insurance,
          'insuranceBaseAmount': insurance,
          'insuranceBaseCurrency': 'NGN',
          'travelerPayout': shipping,
          'totalAmount': shipping + insurance,
        },
      };
    }
    if (path.contains('/user/reviews')) {
      return {'success': true, 'reviews': <Object>[]};
    }

    // Anything else (writes, payments, KYC, uploads) succeeds as a no-op.
    return {
      'success': true,
      'message': 'Demo mode',
      'data': <String, dynamic>{}
    };
  }
}

/// Answers every API call locally while [kDemoMode] is on.
class DemoInterceptor extends Interceptor {
  @override
  void onRequest(RequestOptions options, RequestInterceptorHandler handler) {
    final body = DemoData.respond(options);
    if (body == null) {
      handler.next(options);
      return;
    }
    Future<void>.delayed(const Duration(milliseconds: 250)).then((_) {
      handler.resolve(
        Response<dynamic>(requestOptions: options, statusCode: 200, data: body),
      );
    });
  }
}
