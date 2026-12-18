import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, FetchHttpClient } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Control } from "./index.ts"
export function controlClient(url: string, token: string) {
  const protocol = RpcClient.layerProtocolHttp({
    url,
    transformClient: (client) =>
      HttpClient.mapRequest(client, HttpClientRequest.setHeader("Authorization", "Bearer " + token)),
  }).pipe(Layer.provide(Layer.merge(FetchHttpClient.layer, RpcSerialization.layerJson)))
  const make = RpcClient.make(Control)
  return <T>(use: (client: Effect.Success<typeof make>) => Effect.Effect<T, unknown>) =>
    Effect.runPromise(make.pipe(Effect.flatMap(use), Effect.provide(protocol), Effect.scoped))
}
