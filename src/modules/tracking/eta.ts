import { config } from '../../config.ts';
import { haversineM, type LatLng } from '../../lib/geo.ts';

export type EtaPhase =
  | 'AWAITING_PAYMENT'
  | 'PREPARING'
  | 'FINDING_RIDER'
  | 'RIDER_TO_RESTAURANT'
  | 'RIDER_TO_CUSTOMER'
  | 'DELIVERED'
  | 'CANCELLED';

export interface Eta {
  phase: EtaPhase;
  eta_seconds: number | null;
  eta_at: string | null;
  distance_remaining_m: number | null;
  speed_kmh: number;
  basis: string;
}

export interface EtaInput {
  status: string;
  paymentStatus?: string;
  riderAssigned: boolean;
  pickup: LatLng;
  dropoff: LatLng;
  rider?: LatLng | null;
  riderSpeedMps?: number | null;
  prepMinutes?: number;
  acceptedAt?: Date | null;
  now?: number;
}

/** Seconds to travel a straight-line distance on city roads at speedMps. */
export function travelSeconds(distanceM: number, speedMps: number): number {
  return (distanceM * config.eta.roadFactor) / Math.max(speedMps, 1);
}

const FIND_RIDER_BUFFER_S = 180; // typical time to find & bring a rider when none is assigned yet

/**
 * ETA by phase. Uses the rider's observed (EWMA) speed when we have one, else a city default.
 * Deliberately simple and explainable; a routing engine can replace travelSeconds() later.
 */
export function computeEta(i: EtaInput): Eta {
  const now = i.now ?? Date.now();
  const defaultMps = config.eta.defaultSpeedKmh / 3.6;
  const speed = i.riderSpeedMps && i.riderSpeedMps > 0 ? i.riderSpeedMps : defaultMps;
  const handover = config.eta.handoverSeconds;
  const leg = haversineM(i.pickup, i.dropoff);
  const out = (phase: EtaPhase, seconds: number | null, dist: number | null, basis: string): Eta => ({
    phase,
    eta_seconds: seconds === null ? null : Math.max(0, Math.round(seconds)),
    eta_at: seconds === null ? null : new Date(now + Math.max(0, seconds) * 1000).toISOString(),
    distance_remaining_m: dist === null ? null : Math.round(dist),
    speed_kmh: Math.round(speed * 3.6 * 10) / 10,
    basis,
  });

  switch (i.status) {
    case 'DELIVERED':
      return out('DELIVERED', 0, 0, 'delivered');
    case 'CANCELLED':
      return out('CANCELLED', null, null, 'cancelled');
    case 'PLACED':
    case 'ACCEPTED': {
      const prep = (i.prepMinutes ?? 12) * 60;
      let prepLeft = prep;
      if (i.status === 'ACCEPTED' && i.acceptedAt) prepLeft = Math.max(60, prep - (now - i.acceptedAt.getTime()) / 1000);
      const phase: EtaPhase = i.status === 'PLACED' && i.paymentStatus !== 'PAID' ? 'AWAITING_PAYMENT' : 'PREPARING';
      return out(phase, prepLeft + FIND_RIDER_BUFFER_S + travelSeconds(leg, defaultMps) + handover, leg, 'prep + dispatch buffer + delivery leg');
    }
    case 'READY': {
      if (!i.riderAssigned || !i.rider) {
        return out('FINDING_RIDER', FIND_RIDER_BUFFER_S + travelSeconds(leg, defaultMps) + handover, leg, 'searching for rider');
      }
      const toPickup = haversineM(i.rider, i.pickup);
      return out(
        'RIDER_TO_RESTAURANT',
        travelSeconds(toPickup, speed) + handover + travelSeconds(leg, speed) + handover,
        toPickup + leg,
        'rider position → restaurant → customer',
      );
    }
    case 'PICKED_UP': {
      if (!i.rider) return out('RIDER_TO_CUSTOMER', travelSeconds(leg, speed) + handover, leg, 'no live position yet');
      const toDrop = haversineM(i.rider, i.dropoff);
      return out('RIDER_TO_CUSTOMER', travelSeconds(toDrop, speed) + handover, toDrop, 'rider position → customer');
    }
    default:
      return out('PREPARING', null, null, 'unknown');
  }
}

/** Promised delivery time at order creation. */
export function promisedSeconds(pickup: LatLng, dropoff: LatLng, prepMinutes: number): number {
  return prepMinutes * 60 + FIND_RIDER_BUFFER_S + travelSeconds(haversineM(pickup, dropoff), config.eta.defaultSpeedKmh / 3.6) + 2 * config.eta.handoverSeconds + 300;
}
