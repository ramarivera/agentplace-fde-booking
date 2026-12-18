import http from "node:http";
import { DEFAULT_TENANT_ID, DEFAULT_TENANT_NAME } from "./domain/catalog.ts";
import { createBookingGatewayApp } from "./workers/booking-gateway.ts";
import { createMockCrmApp } from "./workers/mock-crm.ts";

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const TENANT_ID = process.env.TENANT_ID ?? DEFAULT_TENANT_ID;
const TENANT_NAME = process.env.TENANT_NAME ?? DEFAULT_TENANT_NAME;
const STAGE = process.env.STAGE ?? "local";

const crmApp = createMockCrmApp(TENANT_ID);

const gatewayApp = createBookingGatewayApp({
  tenantId: TENANT_ID,
  tenantName: TENANT_NAME,
  stage: STAGE,
  crmBaseUrl: "http://mock-crm.local",
  crmFetch: (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return crmApp.fetch(req);
  },
});

const server = http.createServer(async (nodeReq, nodeRes) => {
  try {
    const url = `http://${nodeReq.headers.host ?? `${HOST}:${PORT}`}${nodeReq.url ?? "/"}`;
    const chunks: Uint8Array[] = [];
    if (nodeReq.method !== "GET" && nodeReq.method !== "HEAD") {
      for await (const chunk of nodeReq) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(nodeReq.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else if (typeof value === "string") {
        headers.set(key, value);
      }
    }

    const webReq = new Request(url, {
      method: nodeReq.method,
      headers,
      body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
    });

    const pathname = new URL(url).pathname;
    const webRes = pathname.startsWith("/crm/")
      ? await crmApp.fetch(webReq)
      : await gatewayApp.fetch(webReq);

    const resHeaders: Record<string, string> = {};
    webRes.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });

    nodeRes.writeHead(webRes.status, resHeaders);

    if (webRes.body) {
      const reader = webRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          nodeRes.write(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    nodeRes.end();
  } catch (err) {
    nodeRes.writeHead(500, { "content-type": "application/json" });
    nodeRes.end(JSON.stringify({ error: "LocalServerError", message: String(err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[agentplace-fde-booking] Mission Control + Gateway ready at http://${HOST}:${PORT}`);
  console.log(`[agentplace-fde-booking] Tenant: ${TENANT_NAME} (${TENANT_ID}) | Stage: ${STAGE}`);
});

process.on("SIGINT", async () => {
  server.close();
  await gatewayApp.dispose();
  process.exit(0);
});
