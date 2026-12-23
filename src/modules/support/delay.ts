import { haversineM } from '../../lib/geo.ts';
import { travelSeconds } from '../tracking/eta.ts';
import { config } from '../../config.ts';
import type { OrderRow } from '../orders/model.ts';

/**
 * Delay classification for ops. Deterministic on purpose: an ops dashboard needs the same
 * input to always give the same label, and every label must be traceable to timestamps.
 *
 * The order's life is split into stages, each with an expected duration. A stage that
 * overran (finished or still running) is a delay reason; the largest overrun is primary.
 */
export const DELAY_REASONS = {
  AWAITING_PAYMENT: 'Payment has not been confirmed yet',
  RESTAURANT_SLOW_TO_ACCEPT: 'The restaurant took longer than usual to accept the order',
  KITCHEN_PREP_DELAY: 'The kitchen is taking longer than its usual preparation time',
  NO_RIDER_AVAILABLE: 'No free rider was available near the restaurant',
  RIDER_OFFERS_TIMING_OUT: 'Riders were offered the order but did not respond in time',
  RIDER_DECLINED: 'Nearby riders declined the order',
  RIDER_SLOW_TO_PICKUP: 'The rider is taking longer than expected to reach the restaurant',
  RIDER_SLOW_IN_TRANSIT: 'The rider is taking longer than expected to reach the customer',
  RIDER_OFFLINE: "The assigned rider's location has not updated recently",
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayFacts {
  order: OrderRow;
  offers: { expired: number; rejected: number; total: number; first_distance_m: number | null };
  noRiderEvents: number;
  riderLastSeenMs: number | null;
  etaAt: string | null;
  now?: number;
}

export interface DelayClassification {
  is_late: boolean;
  at_risk: boolean;
  minutes_late: number;
  promised_at: string;
  projected_at: string | null;
  primary_reason: DelayReason | null;
  reasons: Array<{ code: DelayReason; explanation: string; overrun_seconds: number; stage: string }>;
}

export function classifyDelay(f: DelayFacts): DelayClassification {
  const o = f.order;
  const now = f.now ?? Date.now();
  const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const slowMps = config.eta.defaultSpeedKmh / 3.6;
  const grace = 60;
  const reasons: DelayClassification['reasons'] = [];
  const stage = (name: string, start: number | null, end: number | null, expectedS: number, code: DelayReason) => {
    if (start === null) return;
    const elapsed = ((end ?? now) - start) / 1000;
    const overrun = elapsed - expectedS;
    if (overrun > grace) reasons.push({ code, explanation: DELAY_REASONS[code], overrun_seconds: Math.round(overrun), stage: name });
  };
  const active = !['DELIVERED', 'CANCELLED'].includes(o.status);
  const endOr = (d: Date | null) => t(d) ?? (active ? null : t(o.delivered_at ?? o.cancelled_at));

  stage('payment', t(o.created_at), t(o.paid_at) ?? (o.status === 'PLACED' ? null : t(o.accepted_at)), 5 * 60, 'AWAITING_PAYMENT');
  if (o.paid_at) stage('restaurant_accept', t(o.paid_at), endOr(o.accepted_at), 5 * 60, 'RESTAURANT_SLOW_TO_ACCEPT');
  if (o.accepted_at) stage('preparation', t(o.accepted_at), endOr(o.ready_at), (o.prep_minutes ?? 12) * 60, 'KITCHEN_PREP_DELAY');
  if (o.ready_at) {
    let code: DelayReason = 'NO_RIDER_AVAILABLE';
    if (f.offers.expired > 0 && f.offers.expired >= f.offers.rejected) code = 'RIDER_OFFERS_TIMING_OUT';
    else if (f.offers.rejected > 0) code = 'RIDER_DECLINED';
    stage('dispatch', t(o.ready_at), endOr(o.assigned_at), 3 * 60, code);
  }
  if (o.assigned_at) {
    const toPickup = travelSeconds(f.offers.first_distance_m ?? 1500, slowMps) + 180;
    stage('to_restaurant', t(o.assigned_at), endOr(o.picked_up_at), toPickup, 'RIDER_SLOW_TO_PICKUP');
  }
  if (o.picked_up_at) {
    const leg = haversineM({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.dropoff_lat, lng: o.dropoff_lng });
    stage('to_customer', t(o.picked_up_at), endOr(o.delivered_at), travelSeconds(leg, slowMps) + 180, 'RIDER_SLOW_IN_TRANSIT');
  }
  if (active && o.rider_id && (f.riderLastSeenMs === null || now - f.riderLastSeenMs > config.riders.offlineAfterSeconds * 1000)) {
    reasons.unshift({ code: 'RIDER_OFFLINE', explanation: DELAY_REASONS.RIDER_OFFLINE, overrun_seconds: f.riderLastSeenMs ? Math.round((now - f.riderLastSeenMs) / 1000) : 0, stage: 'tracking' });
  }
  reasons.sort((a, b) => (a.code === 'RIDER_OFFLINE' ? -1 : b.code === 'RIDER_OFFLINE' ? 1 : b.overrun_seconds - a.overrun_seconds));

  const promised = new Date(o.promised_at).getTime();
  const projected = active ? Math.max(now, f.etaAt ? new Date(f.etaAt).getTime() : now) : t(o.delivered_at) ?? t(o.cancelled_at) ?? now;
  const late = o.status !== 'CANCELLED' && projected > promised;
  return {
    is_late: late,
    at_risk: !late && reasons.length > 0,
    minutes_late: late ? Math.round((projected - promised) / 60000) : 0,
    promised_at: new Date(promised).toISOString(),
    projected_at: o.status === 'CANCELLED' ? null : new Date(projected).toISOString(),
    primary_reason: reasons[0]?.code ?? null,
    reasons,
  };
}
