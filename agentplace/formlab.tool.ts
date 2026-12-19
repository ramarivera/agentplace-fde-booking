import { z } from 'zod';
import { ToolModel } from '../../agent/agent-library.ts';
import { sendBooking } from './formlab-gateway.ts';

const requestNumber = z.number().int().positive().describe(
  'Start at 1. Reuse for retries and lookup. Increment only for a separate approved request.',
);
const submit = z.object({
  requestNumber,
  serviceSlug: z.enum(['whole-body-cryotherapy', 'infrared-sauna', 'contrast-therapy',
    'compression-recovery', 'red-light-therapy']),
  customer: z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().max(254).optional(),
    phone: z.string().trim().optional(),
  }).describe('Full name and at least one of email or phone. Omit unused contact fields.'),
  preferredTime: z.string().trim().min(6).max(120),
  notes: z.string().max(1000).optional(),
});
const reconcile = z.object({ requestNumber });

export class SubmitFormLabBooking extends ToolModel<z.infer<typeof submit>> {
  private readonly session: string;

  constructor(session: string) {
    super({
      name: 'submit_formlab_booking',
      description: 'Record one approved FormLab request. Staff confirm availability later.',
      parametersSchema: submit,
      toolType: 'function',
      isStreaming: false,
      skipOffload: true,
    });
    this.session = session;
  }

  async execute({ requestNumber, serviceSlug, customer, preferredTime, notes }: z.infer<typeof submit>) {
    const { name, email, phone } = customer;
    if (!email && !phone) {
      return { output: JSON.stringify({
        result: 'invalid',
        issues: [{ field: 'customer', message: 'Provide a name and at least one contact method.' }],
      }) };
    }
    const booking = {
      serviceSlug,
      customer: { name, email: email || undefined, phone: phone || undefined },
      preferredTime,
      notes,
    };
    return { output: JSON.stringify(await sendBooking(this.session, requestNumber, booking)) };
  }
}

export class ReconcileFormLabBooking extends ToolModel<z.infer<typeof reconcile>> {
  private readonly session: string;

  constructor(session: string) {
    super({
      name: 'reconcile_formlab_booking',
      description: 'Look up the same request once when submit returns canReconcile true.',
      parametersSchema: reconcile,
      toolType: 'function',
      isStreaming: false,
      skipOffload: true,
    });
    this.session = session;
  }

  async execute({ requestNumber }: z.infer<typeof reconcile>) {
    return { output: JSON.stringify(await sendBooking(this.session, requestNumber)) };
  }
}
