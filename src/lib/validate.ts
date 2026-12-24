import { z } from 'zod';
import { AppError } from './errors.ts';

/** Parse with zod and map failures to the API's VALIDATION_ERROR format. */
export function parseOr400<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Request validation failed',
      r.error.issues.map((i) => ({ path: '/' + i.path.join('/'), message: i.message })),
    );
  }
  return r.data;
}

/** A number, or a string holding one. Unlike z.coerce.number(), "" and true are errors, not 0 and 1. */
export const zNum = z.union([z.number(), z.string().trim().regex(/^-?\d+(\.\d+)?$/, 'must be a number').transform(Number)]);
/** Redis GEO (Web Mercator) can't index latitudes beyond this. */
const MAX_LAT = 85.05112878;
export const zLat = zNum.pipe(z.number().min(-MAX_LAT).max(MAX_LAT));
export const zLng = zNum.pipe(z.number().min(-180).max(180));
export const zUuid = z.string().uuid();
export const IdParams = z.object({ id: z.string().min(1).max(64) });
