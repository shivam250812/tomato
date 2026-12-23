import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import { withTx } from '../../infra/db.ts';
import { config } from '../../config.ts';
import { AppError, errors } from '../../lib/errors.ts';
import { addEvent, loadOrder, orderView } from '../orders/model.ts';

/**
 * Verify `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 *   - forged (wrong secret / tampered body)      → 400 INVALID_SIGNATURE
 *   - replayed outside the tolerance window       → 400 SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE
 *   - replayed inside the window (same event id)  → processed once; repeats are rejected with
 *     409 WEBHOOK_REPLAYED and have no side effects (WEBHOOK_DUPLICATE_STATUS=200 for Stripe-style 200)
 */
export function verifySignature(header: string | undefined, rawBody: string, secret = config.webhookSecret, nowSec = Math.floor(Date.now() / 1000)): number {
  if (!header) throw errors.badRequest('MISSING_SIGNATURE', 'X-Signature header is required');
  let t: number | null = null;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    if (k === 'v1' && /^[0-9a-fA-F]{64}$/.test(v)) sigs.push(v.toLowerCase());
  }
  if (t === null || sigs.length === 0) throw errors.badRequest('INVALID_SIGNATURE', 'Malformed X-Signature header');
  if (Math.abs(nowSec - t) > config.webhookToleranceSeconds) {
    throw errors.badRequest('SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE', `Signature timestamp is outside the ${config.webhookToleranceSeconds}s tolerance (possible replay)`);
  }
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const ok = sigs.some((s) => {
    const given = Buffer.from(s, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) throw errors.badRequest('INVALID_SIGNATURE', 'Signature verification failed');
  return t;
}

export function signPayload(rawBody: string, secret = config.webhookSecret, t = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

const EventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.coerce.number().nonnegative().optional(),
  }).passthrough(),
});

/** Amount may be sent in major units (12.49) or minor units (1249). */
function amountMatches(amount: number, totalCents: number): boolean {
  return Math.abs(amount - totalCents / 100) < 0.005 || Math.round(amount) === totalCents && Number.isInteger(amount);
}

export async function handleWebhook(deps: Deps, signatureHeader: string | undefined, rawBody: string) {
  verifySignature(signatureHeader, rawBody); // BEFORE parsing: never act on unauthenticated bytes
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw errors.badRequest('INVALID_JSON', 'Body is not valid JSON');
  }
  const ev = EventSchema.safeParse(parsed);
  if (!ev.success) throw errors.badRequest('VALIDATION_ERROR', 'Invalid webhook event', ev.error.issues);
  const { id, type, data } = ev.data;

  const result = await withTx(deps.db, async (tx) => {
    // Idempotency: the event id is the primary key. Inserted in the same transaction as the
    // order update, so "processed" and "applied" can never disagree.
    const ins = await tx.query(
      `INSERT INTO payment_events (id, type, order_id, amount) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [id, type, data.order_id, data.amount ?? null],
    );
    if (!ins.rowCount) return { duplicate: true as const };

    const { rows } = await tx.query(`SELECT id, status, payment_status, total_cents FROM orders WHERE id = $1 FOR UPDATE`, [data.order_id]);
    const o = rows[0];
    if (!o) throw errors.notFound('order'); // rolls back the event insert, so a corrected retry works

    if (type === 'payment.succeeded') {
      if (data.amount === undefined) throw errors.badRequest('VALIDATION_ERROR', 'data.amount is required');
      if (!amountMatches(data.amount, o.total_cents)) {
        throw new AppError(400, 'AMOUNT_MISMATCH', `Paid amount ${data.amount} does not match order total ${o.total_cents / 100}`, {
          expected: o.total_cents / 100,
          received: data.amount,
        });
      }
      if (o.payment_status === 'PAID' || o.payment_status === 'REFUND_PENDING') {
        await addEvent(tx, o.id, 'PAYMENT_DUPLICATE', 'payments', { event_id: id });
        return { duplicate: false as const, already_paid: true };
      }
      const newStatus = o.status === 'CANCELLED' ? 'REFUND_PENDING' : 'PAID';
      await tx.query(`UPDATE orders SET payment_status = $2, paid_at = now() WHERE id = $1`, [o.id, newStatus]);
      await addEvent(tx, o.id, 'PAYMENT_SUCCEEDED', 'payments', { event_id: id, amount: data.amount });
      // The order is accepted only once payment has succeeded, and as a result of it.
      let orderStatus = o.status;
      if (newStatus === 'PAID' && o.status === 'PLACED' && config.payments.autoAcceptOnPayment) {
        await tx.query(`UPDATE orders SET status = 'ACCEPTED', accepted_at = now() WHERE id = $1`, [o.id]);
        await addEvent(tx, o.id, 'ACCEPTED', 'system:payment', { reason: 'payment succeeded' });
        orderStatus = 'ACCEPTED';
      }
      return { duplicate: false as const, payment_status: newStatus, order_status: orderStatus };
    }
    if (type === 'payment.failed') {
      if (o.payment_status === 'PENDING') {
        await tx.query(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`, [o.id]);
      }
      await addEvent(tx, o.id, 'PAYMENT_FAILED', 'payments', { event_id: id });
      return { duplicate: false as const, payment_status: 'FAILED' };
    }
    return { duplicate: false as const, ignored: true };
  });

  if (!result.duplicate) {
    const order = await loadOrder(deps.db, data.order_id);
    if (order) {
      const view = await orderView(deps.redis, order);
      await deps.bus.publishOrder(order.id, 'payment', { payment_status: view.payment_status }).catch(() => {});
      if (view.status === 'ACCEPTED') {
        await deps.bus.publishOrder(order.id, 'status', { status: view.status, dispatch: view.dispatch, rider: view.rider, eta: view.eta, at: new Date().toISOString() }).catch(() => {});
      }
    }
  }
  return { received: true, event_id: id, ...result };
}
