import { createHash } from 'node:crypto';

export type Booking = {
  serviceSlug: string;
  customer: { name: string; email?: string; phone?: string };
  preferredTime: string;
  notes?: string;
};

function identifier(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

// Only the session's own numbered requests are addressable. Never follow a supplied URL.
export async function sendBooking(session: string, requestNumber: number, booking?: Booking) {
  const secret = process.env.FORMLAB_WEBHOOK_SECRET;
  const target = process.env.FORMLAB_WEBHOOK_URL;
  const misconfigured = { result: 'misconfigured' };
  if (!target || !secret || !session) return misconfigured;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return misconfigured;
  }
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/api/bookings' || url.search || url.hash) return misconfigured;

  const key = createHash('sha256').update(JSON.stringify([session, requestNumber])).digest('hex');
  const lookup = '/api/reconcile/' + key;
  if (!booking) url.pathname = lookup;
  let traceId: string | undefined;
  let status: number | undefined;
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        'X-Webhook-Secret': secret,
        ...(booking ? { 'Content-Type': 'application/json', 'Idempotency-Key': key } : {}),
      },
      body: booking ? JSON.stringify(booking) : undefined,
    });
    status = response.status;
    traceId = identifier(response.headers.get('X-Trace-Id'));
    if (status === 401) return { ...misconfigured, status, traceId };
    if (status === 409) return { result: 'conflict', status, traceId };
    const body = await response.json() as {
      traceId?: string;
      crmRecord?: { crmRecordId?: string };
      issues?: { field: string; message: string }[];
      error?: string;
      reconcileEndpoint?: string;
    };
    const receipt = identifier(body.traceId);
    traceId = receipt ?? traceId;
    const crmRecordId = identifier(body.crmRecord?.crmRecordId);
    if ((status === 201 || status === 200) && receipt && crmRecordId) {
      return { result: 'recorded', status, traceId: receipt, crmRecordId };
    }
    if (status === 400 && Array.isArray(body.issues) && body.issues.length) {
      const issues = body.issues.map(({ field, message }) => ({ field, message }));
      return { result: 'invalid', status, traceId, issues };
    }
    const canReconcile = Boolean(booking && status === 502 &&
      body.error === 'OutcomeUnknownError' && body.reconcileEndpoint === lookup);
    return { result: 'unconfirmed', status, traceId, canReconcile };
  } catch {
    return { result: 'unconfirmed', status, traceId };
  }
}
