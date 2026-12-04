import type { ServerWebSocket } from "bun";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// Standalone bridge v2. Requires Bun 1.3.9 or later.

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const APP_TOKEN = /^xapp-hue-[A-Za-z0-9_-]{43}$/;
const WORLD_TOKEN = /^hue_world_[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/;
const ACK_MS = 3_000;
const MAX_ACK_BODY_BYTES = 65_536;
const PULL_WAIT_MS = 20_000;

type Config = {
  origin: string;
  worldId: string;
  worldToken: string;
  subscriptionId: string;
  appId: string;
  appToken: string;
  port: number;
};
type Socket = ServerWebSocket<AbortController>;
type Answer =
  | { outcome: "response"; status: 200; durationMs: number; body?: string }
  | { outcome: "timeout" | "connection_failed"; durationMs: number };

class BridgeError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseDelivery(body: unknown, config: Config) {
  if (!isObject(body) || !Array.isArray(body.deliveries) || body.deliveries.length > 1)
    throw new BridgeError("Hue returned an invalid listen pull");
  if (body.deliveries.length === 0) return null;
  const delivery: unknown = body.deliveries[0];
  if (
    !isObject(delivery) ||
    delivery.subscriptionId !== config.subscriptionId ||
    delivery.worldId !== config.worldId ||
    typeof delivery.deliveryId !== "string" ||
    !UUID.test(delivery.deliveryId) ||
    !isObject(delivery.request) ||
    typeof delivery.request.body !== "string" ||
    !isObject(delivery.request.headers)
  )
    throw new BridgeError("Hue returned a delivery outside the configured World and subscription");
  const { kind, deliveryId: id } = delivery;
  const { body: requestBody, headers } = delivery.request;
  let payload: unknown;
  switch (kind) {
    case "slash_command":
      payload = Object.fromEntries(new URLSearchParams(requestBody));
      break;
    case "interactivity":
      payload = JSON.parse(new URLSearchParams(requestBody).get("payload") ?? "null");
      break;
    case "url_verification":
    case "event_callback":
      payload = JSON.parse(requestBody);
      break;
    default:
      throw new BridgeError("Hue returned an unsupported Slack delivery kind");
  }
  if (!isObject(payload)) throw new BridgeError("Hue returned an invalid Slack payload");
  if (kind === "url_verification") {
    if (payload.type !== "url_verification" || typeof payload.challenge !== "string")
      throw new BridgeError("Hue returned an invalid challenge");
    return { id, kind: "challenge" as const, challenge: payload.challenge };
  }
  if (payload.api_app_id !== config.appId)
    throw new BridgeError("Hue returned an event outside the configured Slack app");
  // The deprecated verification token belongs to the signed HTTP request.
  const { token: _token, ...socketPayload } = payload;
  if (kind === "slash_command" && typeof payload.command === "string") {
    return {
      id,
      kind: "socket" as const,
      frame: { type: "slash_commands", accepts_response_payload: true, payload: socketPayload },
    };
  }
  if (
    kind === "interactivity" &&
    (payload.type === "block_actions" || payload.type === "view_submission")
  ) {
    return {
      id,
      kind: "socket" as const,
      frame: { type: "interactive", accepts_response_payload: true, payload: socketPayload },
    };
  }
  if (kind !== "event_callback" || payload.type !== "event_callback" || !isObject(payload.event))
    throw new BridgeError("Hue returned an invalid Slack socket payload");
  const retryAttempt = typeof delivery.retryNum === "number" ? delivery.retryNum : 0;
  const retryHeader = headers["x-slack-retry-reason"];
  const retryReason = retryAttempt > 0 && typeof retryHeader === "string" ? retryHeader : null;
  return {
    id,
    kind: "socket" as const,
    frame: {
      type: "events_api",
      accepts_response_payload: false,
      payload: socketPayload,
      retry_attempt: retryAttempt,
      // The listen API carries HTTP retry headers. Socket Mode calls an ack timeout "timeout".
      retry_reason: retryReason === "http_timeout" ? "timeout" : retryReason,
    },
  };
}

export function startSlackSocketBridge(config: Config) {
  const origin = new URL(config.origin);
  if (
    origin.username ||
    origin.password ||
    origin.href !== `${origin.origin}/` ||
    (origin.protocol !== "https:" &&
      !(
        origin.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname)
      ))
  )
    throw new BridgeError("Use an HTTPS Hue origin or a loopback HTTP test origin");
  if (
    !WORLD_TOKEN.test(config.worldToken) ||
    !UUID.test(config.worldId) ||
    !UUID.test(config.subscriptionId)
  )
    throw new BridgeError("Configure a World ID, World token, and World listen subscription ID");
  if (!APP_TOKEN.test(config.appToken) || !/^A[A-Z0-9]+$/.test(config.appId))
    throw new BridgeError("Configure the World Slack app ID and a generated xapp-hue- app token");

  const auth = Buffer.from(`Bearer ${config.appToken}`);
  const deliveriesPath = `/api/v1/event-subscriptions/${config.subscriptionId}/deliveries`;
  let connection: AbortController | undefined;
  let activeSocket: Socket | undefined;
  let ticket: { value: string; expiresAt: number } | undefined;
  let pending:
    | {
        socket: Socket;
        envelopeId: string;
        finish: (result: Answer["outcome"], payload?: unknown) => void;
      }
    | undefined;
  let deliveryLoop = Promise.resolve();
  let stopping = false;
  const finished = Promise.withResolvers<string | undefined>();

  function post(path: string, body: object, signal: AbortSignal) {
    return fetch(new URL(`${deliveriesPath}/${path}`, origin), {
      method: "POST",
      headers: { authorization: `Bearer ${config.worldToken}`, "content-type": "application/json" },
      redirect: "error",
      signal,
      body: JSON.stringify(body),
    }).catch(() => null);
  }

  function dispatch(
    socket: Socket,
    delivery: Extract<NonNullable<ReturnType<typeof parseDelivery>>, { kind: "socket" }>,
  ) {
    return new Promise<Answer>((resolve) => {
      if (socket.data.signal.aborted) {
        resolve({ outcome: "connection_failed", durationMs: 0 });
        return;
      }
      const startedAt = performance.now();
      const envelopeId = randomUUID();
      const timer = setTimeout(() => finish("timeout"), ACK_MS);
      function finish(result: Answer["outcome"], payload?: unknown) {
        let body: string | undefined;
        if (
          result === "response" &&
          delivery.frame.accepts_response_payload &&
          payload !== undefined
        ) {
          if (!isObject(payload)) return;
          // Bolt sends an empty object for ack() with no reply.
          if (Object.keys(payload).length > 0) {
            try {
              body = JSON.stringify(payload);
            } catch {
              return;
            }
            if (Buffer.byteLength(body) > MAX_ACK_BODY_BYTES) return;
          }
        }
        clearTimeout(timer);
        pending = undefined;
        const durationMs = Math.floor(performance.now() - startedAt);
        if (result === "response") {
          resolve(
            durationMs > ACK_MS
              ? { outcome: "timeout", durationMs: ACK_MS }
              : { outcome: "response", status: 200, durationMs, body },
          );
        } else {
          resolve({ outcome: result, durationMs: Math.min(durationMs, ACK_MS) });
        }
      }
      pending = { socket, envelopeId, finish };
      if (
        socket.send(
          JSON.stringify({
            envelope_id: envelopeId,
            ...delivery.frame,
          }),
        ) === 0
      )
        finish("connection_failed");
    });
  }

  async function deliver(socket: Socket) {
    const signal = socket.data.signal;
    while (!signal.aborted) {
      const response = await post(
        "pull",
        { waitMs: PULL_WAIT_MS, max: 1 },
        AbortSignal.any([signal, AbortSignal.timeout(PULL_WAIT_MS + 10_000)]),
      );
      if (signal.aborted) return;
      if (!response?.ok) {
        const status = response?.status;
        const busy =
          status === 409 && response?.headers.get("x-hue-diagnostic") === "pull_in_progress";
        await response?.body?.cancel();
        if (status && status < 500 && status !== 429 && !busy)
          throw new BridgeError(`Hue refused the listen pull (HTTP ${status})`);
        const retryAfter = Number(response?.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter)
          ? Math.min(60_000, Math.max(1_000, retryAfter * 1_000))
          : 1_000;
        await delay(waitMs, undefined, { signal }).catch(() => {});
        continue;
      }
      const delivery = parseDelivery(await response.json(), config);
      if (!delivery || signal.aborted) continue;
      const answer: Answer =
        delivery.kind === "challenge"
          ? { outcome: "response", status: 200, durationMs: 0, body: delivery.challenge }
          : await dispatch(socket, delivery);
      // The same acknowledgement can be repeated if Hue received it but its answer was lost.
      for (let attempt = 0; attempt < 2; attempt++) {
        const ack = await post(`${delivery.id}/ack`, answer, AbortSignal.timeout(5_000));
        await ack?.body?.cancel();
        if (ack?.ok || ack?.status === 409) break;
        if (ack && ack.status < 500 && ack.status !== 429)
          throw new BridgeError(`Hue refused the listen acknowledgement (HTTP ${ack.status})`);
      }
    }
  }

  const server = Bun.serve<AbortController>({
    hostname: "127.0.0.1",
    port: config.port,
    fetch(request, server) {
      const url = new URL(request.url);
      if (request.headers.has("origin")) return new Response(null, { status: 403 });
      if (url.pathname === "/api/apps.connections.open" && request.method === "POST") {
        const bearer = Buffer.from(request.headers.get("authorization") ?? "");
        if (bearer.length !== auth.length || !timingSafeEqual(bearer, auth))
          return Response.json({ ok: false, error: bearer.length ? "invalid_auth" : "not_authed" });
        if (connection || stopping)
          return Response.json({ ok: false, error: "service_unavailable" });
        ticket = { value: randomBytes(32).toString("base64url"), expiresAt: Date.now() + 30_000 };
        return Response.json(
          { ok: true, url: `ws://127.0.0.1:${server.port}/link/?ticket=${ticket.value}` },
          { headers: { "cache-control": "no-store" } },
        );
      }
      if (url.pathname !== "/link/") return new Response(null, { status: 404 });
      if (
        connection ||
        stopping ||
        !ticket ||
        ticket.expiresAt <= Date.now() ||
        url.searchParams.get("ticket") !== ticket.value
      )
        return new Response(null, { status: 401 });
      connection = new AbortController();
      if (server.upgrade(request, { data: connection })) {
        ticket = undefined;
        return;
      }
      connection = undefined;
      return new Response(null, { status: 400 });
    },
    websocket: {
      maxPayloadLength: MAX_ACK_BODY_BYTES + 1_024,
      open(socket) {
        activeSocket = socket;
        socket.send(
          JSON.stringify({
            type: "hello",
            connection_info: { app_id: config.appId },
            num_connections: 1,
          }),
        );
        deliveryLoop = deliveryLoop
          .then(() => deliver(socket))
          .catch((error: unknown) => {
            if (socket.data.signal.aborted) return;
            stopping = true;
            socket.terminate();
            finished.resolve(
              error instanceof BridgeError
                ? error.message
                : "Hue returned an unreadable listen response",
            );
          });
      },
      message(socket, message) {
        if (typeof message !== "string" || pending?.socket !== socket) return;
        let ack: unknown;
        try {
          ack = JSON.parse(message);
        } catch {
          return;
        }
        if (isObject(ack) && ack.envelope_id === pending.envelopeId)
          pending.finish("response", ack.payload);
      },
      close(socket) {
        activeSocket = undefined;
        socket.data.abort();
        connection = undefined;
        if (pending?.socket === socket) pending.finish("connection_failed");
      },
    },
  });
  // Slack's SDK expects server pings even while the client is sending its own.
  const heartbeat = setInterval(() => activeSocket?.ping(), 10_000);
  return {
    apiUrl: new URL("/api/", server.url).href,
    finished: finished.promise,
    async stop() {
      stopping = true;
      clearInterval(heartbeat);
      connection?.abort();
      // Bun 1.3.9 can leave the stop promise pending after closing an upgraded connection.
      void server.stop(true);
      await deliveryLoop;
      finished.resolve(undefined);
    },
  };
}

if (import.meta.main) {
  try {
    const bridge = startSlackSocketBridge({
      origin: process.env.HUE_BASE_URL ?? "https://app.hue.run",
      worldId: process.env.HUE_WORLD_ID ?? "",
      worldToken: process.env.HUE_WORLD_TOKEN ?? "",
      subscriptionId: process.env.HUE_SLACK_SOCKET_SUBSCRIPTION_ID ?? "",
      appId: process.env.HUE_SLACK_SOCKET_APP_ID ?? "",
      appToken: process.env.HUE_SLACK_SOCKET_APP_TOKEN ?? "",
      port: Number(process.env.HUE_SLACK_SOCKET_PORT ?? 3091),
    });
    process.once("SIGINT", () => void bridge.stop());
    process.once("SIGTERM", () => void bridge.stop());
    console.info(`HUE_SLACK_SOCKET_API_URL=${bridge.apiUrl}`);
    const error = await bridge.finished;
    if (error) {
      await bridge.stop();
      console.error(error);
      process.exitCode = 1;
    }
  } catch {
    console.error(
      "Could not start the Slack Socket Mode bridge. Check its World, app, origin, and port configuration.",
    );
    process.exitCode = 1;
  }
}
