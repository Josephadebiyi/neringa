import 'package:intl/intl.dart';
import '../../../l10n/runtime_tr.dart';
import '../../../l10n/app_localizations.dart';
import '../../../core/theme/app_palette.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shimmer/shimmer.dart';

import '../../../core/theme/app_colors.dart';
import '../../../core/theme/app_text_styles.dart';
import '../../../shared/utils/name_formatter.dart';
import '../../../shared/utils/status_formatter.dart';
import '../models/trip_model.dart';

class TripTicketCard extends ConsumerWidget {
  const TripTicketCard({
    super.key,
    required this.trip,
    required this.onTap,
    this.actionLabel,
    this.ownerView = false,
    this.authoritativeSenderPrice,
  });

  final TripModel trip;
  final VoidCallback onTap;
  final String? actionLabel;
  final bool ownerView;
  final String? authoritativeSenderPrice;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final from = _cityLabel(trip.fromLocation);
    final to = _cityLabel(trip.toLocation);
    final fromCode = _codeFor(from);
    final toCode = _codeFor(to);
    final date = _formatDate(trip.departureDate);
    final statusColor = _statusColor(trip.status);
    final bookedKg = trip.soldKg + trip.reservedKg;
    final isHistory = ownerView && trip.isHistorical;
    final tripNumber = trip.displayTripNumber;

    return GestureDetector(
      onTap: onTap,
      child: Opacity(
        opacity: isHistory ? 0.62 : 1,
        child: Container(
          decoration: BoxDecoration(
            color: isHistory
                ? AppPalette.of(context).gray100
                : AppPalette.of(context).white,
            borderRadius: BorderRadius.circular(24),
            border: isHistory
                ? Border.all(color: AppPalette.of(context).border)
                : null,
            boxShadow: isHistory
                ? []
                : [
                    BoxShadow(
                      color: AppColors.primary.withValues(alpha: 0.08),
                      blurRadius: 24,
                      offset: const Offset(0, 12),
                    ),
                  ],
          ),
          child: Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(18, 18, 18, 14),
                child: Column(
                  children: [
                    Row(
                      children: [
                        _ModeBadge(icon: _travelMeansIcon(trip.travelMeans)),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            trip.isBusinessService && !ownerView
                                ? '${trip.serviceName ?? tr('Service')} · ${trip.carrierName ?? 'Business'}'
                                : ownerView && tripNumber.isNotEmpty
                                    ? '${tr('Trip')} #$tripNumber · ${isHistory ? tr('History') : tr(formatTripStatusLabel(trip.status))}'
                                    : ownerView
                                        ? tr(formatTripStatusLabel(trip.status))
                                        : trip.carrierIsBusiness
                                            ? (trip.carrierName ?? 'Business')
                                            : NameFormatter.firstNameOnly(
                                            trip.carrierName,
                                            fallback: 'Traveler',
                                          ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: AppTextStyles.labelMd.copyWith(
                              color: ownerView
                                  ? statusColor
                                  : AppPalette.of(context).gray700,
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                        ),
                        if (!ownerView && authoritativeSenderPrice == null)
                          const _PriceShimmer()
                        else
                          Text(
                            ownerView
                                ? '${trip.currency} ${trip.pricePerKg.toStringAsFixed(0)}/kg'
                                : authoritativeSenderPrice!,
                            style: AppTextStyles.h3.copyWith(
                              color: AppPalette.of(context).black,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                      ],
                    ),
                    const SizedBox(height: 18),
                    if (trip.isBusinessService)
                      Row(
                        children: [
                          Icon(Icons.public_rounded,
                              size: 18, color: AppPalette.of(context).gray400),
                          const SizedBox(width: 8),
                          Text(
                            AppLocalizations.of(context)
                                .uiShipsToAnyDestination,
                            style: AppTextStyles.bodySm.copyWith(
                              color: AppPalette.of(context).gray500,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ],
                      )
                    else
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(
                            child: _AirportBlock(
                              code: fromCode,
                              city: from,
                              alignEnd: false,
                            ),
                          ),
                          SizedBox(
                            width: 110,
                            child: Column(
                              children: [
                                const SizedBox(height: 12),
                                _RouteLine(
                                    icon: _travelMeansIcon(trip.travelMeans)),
                                const SizedBox(height: 8),
                                Text(
                                  date,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: AppTextStyles.caption.copyWith(
                                    color: AppPalette.of(context).gray400,
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          Expanded(
                            child: _AirportBlock(
                              code: toCode,
                              city: to,
                              alignEnd: true,
                            ),
                          ),
                        ],
                      ),
                  ],
                ),
              ),
              CustomPaint(
                painter: _TicketDividerPainter(
                  line: AppPalette.of(context).border,
                  // Notches show the page behind the card.
                  cutout: AppPalette.of(context).pageBackground,
                ),
                child: const SizedBox(height: 18, width: double.infinity),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(18, 0, 18, 18),
                child: Row(
                  children: [
                    Expanded(
                      child: Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          if (trip.isBusinessService)
                            _MiniPill(
                              icon: Icons.all_inclusive_rounded,
                              label: AppLocalizations.of(context)
                                  .uiUnlimitedCapacity,
                            )
                          else
                            _MiniPill(
                              icon: Icons.luggage_rounded,
                              label: AppLocalizations.of(context).uiFKgFree(
                                  trip.availableKg.toStringAsFixed(0)),
                            ),
                          if (ownerView && !trip.isBusinessService)
                            _MiniPill(
                              icon: Icons.inventory_2_outlined,
                              label: AppLocalizations.of(context)
                                  .uiFKgBooked2(bookedKg.toStringAsFixed(0)),
                            )
                          else if (trip.averageRating != null)
                            _MiniPill(
                              icon: Icons.star_rounded,
                              label: trip.averageRating!.toStringAsFixed(1),
                            ),
                          if (!ownerView)
                            _MiniPill(
                              icon: trip.completedTripCount > 0
                                  ? Icons.verified_rounded
                                  : Icons.person_add_alt_1_rounded,
                              label: trip.completedTripCount > 0
                                  ? '${trip.completedTripCount} completed ${trip.completedTripCount == 1 ? 'trip' : 'trips'}'
                                  : tr('New traveler'),
                            ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 12),
                    Container(
                      height: 38,
                      padding: const EdgeInsets.symmetric(horizontal: 14),
                      decoration: BoxDecoration(
                        // Black pill in light mode, brand purple in dark.
                        color: AppPalette.of(context).dark
                            ? AppColors.primary
                            : AppColors.black,
                        borderRadius: BorderRadius.circular(18),
                      ),
                      alignment: Alignment.center,
                      child: Text(
                        actionLabel ?? (ownerView ? tr('Details') : tr('Select')),
                        style: AppTextStyles.labelSm.copyWith(
                          color: Colors.white,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  static String _cityLabel(String raw) {
    final parts = raw
        .split(',')
        .map((part) => part.trim())
        .where((part) => part.isNotEmpty)
        .toList();
    return parts.isEmpty ? raw : parts.first;
  }

  static String _codeFor(String city) {
    final letters = city
        .replaceAll(RegExp(r'[^A-Za-z]'), '')
        .toUpperCase()
        .padRight(3, 'X');
    return letters.substring(0, 3);
  }

  static String _formatDate(String raw) {
    try {
      final dt = DateTime.parse(raw).toLocal();
      return DateFormat.yMMMd().format(dt);
    } catch (_) {
      return raw;
    }
  }

  static Color _statusColor(String status) {
    final normalized = status.toLowerCase();
    if (['active', 'approved', 'verified', 'live'].contains(normalized)) {
      return const Color(0xFF059669);
    }
    if (normalized.contains('pending')) return const Color(0xFFD97706);
    if (normalized.contains('cancel')) return AppColors.gray500;
    return AppColors.primary;
  }

  static IconData _travelMeansIcon(String means) {
    switch (means.trim().toLowerCase()) {
      case 'bus':
        return Icons.directions_bus_rounded;
      case 'train':
        return Icons.train_rounded;
      case 'ship':
      case 'boat':
        return Icons.directions_boat_rounded;
      case 'car':
        return Icons.directions_car_rounded;
      case 'business_service':
        return Icons.storefront_rounded;
      default:
        return Icons.flight_rounded;
    }
  }
}

class _ModeBadge extends StatelessWidget {
  const _ModeBadge({required this.icon});

  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 42,
      height: 42,
      decoration: BoxDecoration(
        color: AppPalette.of(context).tint(const Color(0xFFEFFBF8)),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Icon(icon, color: AppPalette.of(context).primary, size: 22),
    );
  }
}

class _AirportBlock extends StatelessWidget {
  const _AirportBlock({
    required this.code,
    required this.city,
    required this.alignEnd,
  });

  final String code;
  final String city;
  final bool alignEnd;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment:
          alignEnd ? CrossAxisAlignment.end : CrossAxisAlignment.start,
      children: [
        Text(
          code,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppTextStyles.displaySm.copyWith(
            color: AppPalette.of(context).black,
            fontWeight: FontWeight.w900,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          city,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppTextStyles.bodySm.copyWith(
            color: AppPalette.of(context).gray500,
            fontWeight: FontWeight.w700,
          ),
        ),
      ],
    );
  }
}

class _RouteLine extends StatelessWidget {
  const _RouteLine({required this.icon});

  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Container(
          width: 9,
          height: 9,
          decoration: BoxDecoration(
            color: const Color(0xFFCBD5E1),
            borderRadius: BorderRadius.circular(9),
          ),
        ),
        const Expanded(
          child: CustomPaint(
            painter: _DashedLinePainter(color: Color(0xFFCBD5E1)),
            child: SizedBox(height: 1),
          ),
        ),
        Icon(icon, size: 17, color: AppPalette.of(context).primary),
        const Expanded(
          child: CustomPaint(
            painter: _DashedLinePainter(color: Color(0xFFCBD5E1)),
            child: SizedBox(height: 1),
          ),
        ),
        Container(
          width: 9,
          height: 9,
          decoration: BoxDecoration(
            color: AppPalette.of(context).white,
            border: Border.all(color: const Color(0xFFCBD5E1), width: 2),
            borderRadius: BorderRadius.circular(9),
          ),
        ),
      ],
    );
  }
}

// A brand-consistent placeholder for the sender price while the authoritative
// quote loads — deliberately never shows a number, since a wrong estimate
// that changes a moment later reads worse than a short, honest loading state.
class _PriceShimmer extends StatelessWidget {
  const _PriceShimmer();

  @override
  Widget build(BuildContext context) {
    return Shimmer.fromColors(
      baseColor: AppPalette.of(context).gray200,
      highlightColor: AppPalette.of(context).gray100,
      child: Container(
        width: 64,
        height: 20,
        decoration: BoxDecoration(
          color: AppPalette.of(context).gray200,
          borderRadius: BorderRadius.circular(6),
        ),
      ),
    );
  }
}

class _MiniPill extends StatelessWidget {
  const _MiniPill({required this.icon, required this.label});

  final IconData icon;
  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
      decoration: BoxDecoration(
        color: AppPalette.of(context).tint(const Color(0xFFF7F8FA)),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 14, color: AppPalette.of(context).gray500),
          const SizedBox(width: 5),
          Text(
            label,
            style: AppTextStyles.caption.copyWith(
              color: AppPalette.of(context).gray700,
              fontWeight: FontWeight.w800,
            ),
          ),
        ],
      ),
    );
  }
}

class _DashedLinePainter extends CustomPainter {
  const _DashedLinePainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..strokeWidth = 1.4
      ..strokeCap = StrokeCap.round;
    var x = 0.0;
    while (x < size.width) {
      canvas.drawLine(Offset(x, size.height / 2),
          Offset((x + 4).clamp(0, size.width), size.height / 2), paint);
      x += 8;
    }
  }

  @override
  bool shouldRepaint(covariant _DashedLinePainter oldDelegate) =>
      oldDelegate.color != color;
}

class _TicketDividerPainter extends CustomPainter {
  _TicketDividerPainter({required this.line, required this.cutout});

  final Color line;
  final Color cutout;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = line
      ..strokeWidth = 1
      ..strokeCap = StrokeCap.round;
    var x = 22.0;
    while (x < size.width - 22) {
      canvas.drawLine(Offset(x, size.height / 2),
          Offset((x + 5).clamp(0, size.width - 22), size.height / 2), paint);
      x += 10;
    }
    final cutoutPaint = Paint()..color = cutout;
    canvas.drawCircle(Offset(0, size.height / 2), 11, cutoutPaint);
    canvas.drawCircle(Offset(size.width, size.height / 2), 11, cutoutPaint);
  }

  @override
  bool shouldRepaint(covariant _TicketDividerPainter oldDelegate) =>
      oldDelegate.line != line || oldDelegate.cutout != cutout;
}
