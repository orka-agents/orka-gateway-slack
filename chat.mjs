import { allowReply } from './content.mjs';
import { receipt } from './protocol.mjs';

const refuse = reason => receipt('nonRetryableError', undefined, reason);
const retry = reason => receipt('retryableError', undefined, reason);
const ignored = Object.freeze({ status: 'ignored' });

export function createChat({ adapter, transport, ledger, blockedTerms = [] }) {
  const policy = Object.freeze({ blockedTerms: Object.freeze([...blockedTerms]) });
  const ingress = new Map();
  const sending = new Set();

  async function submit(event) {
    try {
      if (await adapter.audience(event) !== true) return ignored;
      const envelope = { ...event };
      delete envelope.metadata;
      const { status, eventId } = await transport.postEvent(envelope);
      if (status === 'accepted' || status === 'duplicate') ledger.remember(event, eventId);
      return Object.freeze({ status });
    } catch {
      throw new Error('Gateway event submission unavailable');
    }
  }

  async function ingest(input) {
    let event;
    try {
      event = adapter.normalize(input);
    } catch {
      return ignored;
    }
    if (!event) return ignored;
    const id = event.externalEventId;
    if (ingress.has(id)) return ingress.get(id);
    if (ingress.size >= 128) throw new Error('Gateway event capacity reached');
    const pending = submit(event);
    ingress.set(id, pending);
    try {
      return await pending;
    } finally {
      ingress.delete(id);
    }
  }

  async function deliver(delivery) {
    if (delivery?.metadata?.orkaReplyGate !== 'checked-v1' || !allowReply(delivery.text, policy)) {
      return refuse('permission_denied');
    }
    const id = delivery.originatingEventId;
    if (sending.has(id) || sending.size >= 128) return retry('capacity_reached');
    sending.add(id);
    try {
      const claim = ledger.claim(delivery);
      if (claim.state === 'delivered') return receipt('delivered', claim.providerMessageId);
      if (claim.state !== 'claimed') return refuse('outcome_unknown');
      const route = ledger.route(delivery);
      if (!route) {
        ledger.release(delivery);
        return refuse('target_unavailable');
      }
      try {
        if (await adapter.audience(route) !== true) return refuse('permission_denied');
      } catch {
        ledger.release(delivery);
        return retry('target_unavailable');
      }
      let providerId;
      try {
        providerId = await adapter.send(route, delivery, (id) => ledger.complete(delivery, id));
      } catch (error) {
        if (error?.definitelyNotSent !== true) return refuse('outcome_unknown');
        ledger.release(delivery);
        return retry('provider_unavailable');
      }
      ledger.complete(delivery, providerId);
      return receipt('delivered', providerId);
    } catch (error) {
      if (error?.code === 'route_unknown') return retry('target_unavailable');
      if (error?.code === 'capacity') return retry('capacity_reached');
      return refuse('outcome_unknown');
    } finally {
      sending.delete(id);
    }
  }

  return Object.freeze({ ingest, deliver, handler: transport.handler(deliver) });
}
