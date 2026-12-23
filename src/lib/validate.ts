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

export const zLat = z.coerce.number().min(-90).max(90);
export const zLng = z.coerce.number().min(-180).max(180);
export const zUuid = z.string().uuid();
export const IdParams = z.object({ id: z.string().min(1).max(64) });
