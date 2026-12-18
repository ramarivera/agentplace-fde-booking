import * as Effect from "effect/Effect";
import { Stack, localState } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { DEFAULT_TENANT_ID, DEFAULT_TENANT_NAME } from "./src/domain/catalog.ts";

/**
 * Multi-tenant Alchemy v2 (Infrastructure-as-Effects) stack.
 *
 * Provisions an isolated Cloudflare stack per customer tenant:
 *   - D1 SQLite Idempotency Ledger (with automatic SQL migrations)
 *   - External Mock CRM Worker
 *   - Effect v4 Conductor Booking Gateway + Mission Control Worker
 *
 * Example:
 *   TENANT_ID=apex-home STAGE=dev bun run alchemy:deploy
 *   TENANT_ID=acme-dental TENANT_NAME="Acme Dental" STAGE=prod bun run alchemy:deploy
 */
const TENANT_ID = (process.env.TENANT_ID ?? DEFAULT_TENANT_ID).toLowerCase();
const TENANT_NAME = process.env.TENANT_NAME ?? DEFAULT_TENANT_NAME;
const STAGE = (process.env.STAGE ?? "dev").toLowerCase();

export default Stack(
  `agentplace-fde-${TENANT_ID}`,
  {
    providers: Cloudflare.providers(),
    state: localState(),
  },
  Effect.gen(function* () {
    const ledgerDb = yield* Cloudflare.D1.Database("ledger-db", {
      name: `${TENANT_ID}-ledger-${STAGE}`,
      migrations: "./migrations",
    });

    const mockCrm = yield* Cloudflare.Worker("mock-crm", {
      name: `${TENANT_ID}-mock-crm-${STAGE}`,
      main: "src/workers/mock-crm.ts",
      env: {
        TENANT_ID,
      },
    });

    const bookingGateway = yield* Cloudflare.Worker("booking-gateway", {
      name: `${TENANT_ID}-booking-gateway-${STAGE}`,
      main: "src/workers/booking-gateway.ts",
      env: {
        LEDGER_DB: ledgerDb,
        CRM_SERVICE: mockCrm,
        TENANT_ID,
        TENANT_NAME,
        STAGE,
        CRM_BASE_URL: "https://mock-crm.internal",
      },
    });

    return {
      tenantId: TENANT_ID,
      stage: STAGE,
      gatewayUrl: bookingGateway.url,
      mockCrmUrl: mockCrm.url,
    };
  })
);
