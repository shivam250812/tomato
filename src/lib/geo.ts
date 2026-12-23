export interface LatLng {
  lat: number;
  lng: number;
}

const R = 6371_000; // earth radius, m

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Random point uniformly distributed in a disc of radiusM around center. */
export function randomPointNear(center: LatLng, radiusM: number, rand = Math.random): LatLng {
  const r = radiusM * Math.sqrt(rand());
  const theta = rand() * 2 * Math.PI;
  const dLat = (r * Math.cos(theta)) / 111_320;
  const dLng = (r * Math.sin(theta)) / (111_320 * Math.cos((center.lat * Math.PI) / 180));
  return { lat: center.lat + dLat, lng: center.lng + dLng };
}

/** Move from `from` towards `to` by at most stepM metres. */
export function stepTowards(from: LatLng, to: LatLng, stepM: number): LatLng {
  const d = haversineM(from, to);
  if (d <= stepM || d === 0) return { ...to };
  const f = stepM / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}
