import type { Deps } from '../../deps.ts';
import { JobWorker } from './queue.ts';
import { dispatchOrder, expireOffer } from '../dispatch/service.ts';

export function createWorker(deps: Deps, concurrency?: number): JobWorker {
  return new JobWorker(deps.db, concurrency)
    .on('dispatch', (p: { orderId: string }) => dispatchOrder(deps, p.orderId))
    .on('expire_offer', (p: { offerId: string }) => expireOffer(deps, p.offerId));
}
