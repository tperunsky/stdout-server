import type { AppConfig } from "./config";
import { log, warn } from "./logger";
import {
  messageByteLength,
  parseProducerEnvelope,
  parseRegisterSessionCommand,
  toMessageText,
  trimTrailingWhitespace,
} from "./protocol";
import { SessionHub, type SocketData } from "./session-hub";

export interface HttpWsServerHandle {
  port: number;
  stop: () => void;
}

function plainResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
    },
  });
}

function isWebSocketUpgrade(req: Request): boolean {
  const upgrade = req.headers.get("upgrade");
  return typeof upgrade === "string" && upgrade.toLowerCase() === "websocket";
}

function resolveClientIp(
  req: Request,
  serverContext: { requestIP: (req: Request) => { address: string } | null },
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const entries = forwarded
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const last = entries[entries.length - 1];
      if (last) {
        return last;
      }
    }
  }

  return serverContext.requestIP(req)?.address ?? "unknown";
}

async function readRequestTextWithLimit(req: Request, maxPayloadBytes: number): Promise<string | null> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxPayloadBytes) {
      return null;
    }
  }

  if (!req.body) {
    return "";
  }

  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    totalBytes += value.byteLength;
    if (totalBytes > maxPayloadBytes) {
      await reader.cancel();
      return null;
    }

    text += decoder.decode(value, { stream: true });
  }

  text += decoder.decode();
  return text;
}

async function handleHttpIngest(req: Request, hub: SessionHub, maxPayloadBytes: number): Promise<Response> {
  const requestText = await readRequestTextWithLimit(req, maxPayloadBytes);
  if (requestText === null) {
    return plainResponse(`Payload too large. Max size is ${maxPayloadBytes} bytes`, 413);
  }

  const rawBody = trimTrailingWhitespace(requestText);
  if (!rawBody) {
    return plainResponse("Request body is empty", 400);
  }

  const envelope = parseProducerEnvelope(rawBody);
  if (!envelope) {
    return plainResponse("Expected JSON payload with keys s and m", 400);
  }

  const publishResult = hub.publish(envelope.sessionId, envelope.payload);
  if (!publishResult.hasSubscribers) {
    warn(`Invalid session id supplied: ${envelope.sessionId}`);
  }

  return new Response(null, { status: 204 });
}

function preflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
    },
  });
}

function withCors(response: Response): Response {
  response.headers.set("access-control-allow-origin", "*");
  return response;
}

export function startHttpWsServer(config: AppConfig, hub: SessionHub): HttpWsServerHandle {
  const server = Bun.serve<SocketData>({
    hostname: config.host,
    port: config.httpWsPort,
    tls: config.tls
      ? {
          cert: config.tls.cert,
          key: config.tls.key,
        }
      : undefined,
    fetch(req, serverContext) {
      const url = new URL(req.url);

      if (isWebSocketUpgrade(req)) {
        const clientIp = resolveClientIp(req, serverContext, config.trustProxy);
        const connectionCheck = hub.canAcceptConnection(clientIp);
        if (!connectionCheck.ok) {
          warn(`Rejected WebSocket upgrade (${connectionCheck.reason}) from ${clientIp}`);
          const status = connectionCheck.reason === "max_connections_per_ip" ? 429 : 503;
          return plainResponse("Too many WebSocket connections", status);
        }

        const upgraded = serverContext.upgrade(req, {
          data: {
            connectedAt: Date.now(),
            clientIp,
          },
        });

        if (upgraded) {
          return;
        }

        return plainResponse("WebSocket upgrade failed", 400);
      }

      if (req.method === "GET" && url.pathname === "/health") {
        return plainResponse("ok", 200);
      }

      if (config.httpIngestPaths.has(url.pathname)) {
        if (req.method === "OPTIONS") {
          return preflightResponse();
        }

        if (req.method === "POST") {
          return handleHttpIngest(req, hub, config.maxPayloadBytes).then(withCors);
        }
      }

      return plainResponse("Not Found", 404);
    },
    websocket: {
      maxPayloadLength: config.maxPayloadBytes,
      backpressureLimit: config.wsBackpressureLimitBytes,
      closeOnBackpressureLimit: true,
      idleTimeout: config.wsIdleTimeoutSeconds,
      open(ws) {
        const connectionCheck = hub.onOpen(ws);
        if (!connectionCheck.ok) {
          warn(`Closed WebSocket connection (${connectionCheck.reason}) from ${ws.data.clientIp}`);
          ws.close(1013, "Too many connections");
          return;
        }
        log("New WebSocket connection opened");
      },
      message(ws, message) {
        const payloadSize = messageByteLength(message);
        if (payloadSize > config.maxPayloadBytes) {
          warn(`Discarded oversized WebSocket payload (${payloadSize} bytes)`);
          ws.close(1009, "Payload too large");
          return;
        }

        const rawMessage = trimTrailingWhitespace(toMessageText(message));
        if (!rawMessage) {
          return;
        }

        const sessionId = parseRegisterSessionCommand(rawMessage);
        if (sessionId !== null) {
          const registrationResult = hub.register(ws, sessionId);
          if (registrationResult.ok) {
            log(`Connection is now registered with session id ${registrationResult.sessionId}`);
          } else if (registrationResult.reason === "already_registered") {
            warn(`Connection is already registered with session id ${registrationResult.sessionId}`);
          } else if (registrationResult.reason === "session_id_too_long") {
            warn(`Rejected WebSocket registration with oversized session id (max ${config.maxSessionIdLength} bytes)`);
            ws.close(1008, "Session ID too long");
          } else if (registrationResult.reason === "session_full") {
            warn(`Rejected WebSocket registration for full session ${registrationResult.sessionId}`);
            ws.close(1008, "Session subscriber limit reached");
          } else {
            warn("WebSocket registration command is missing a session id");
          }
          return;
        }

        const envelope = parseProducerEnvelope(rawMessage);
        if (!envelope) {
          warn("Discarded invalid WebSocket payload");
          return;
        }

        if (Buffer.byteLength(envelope.sessionId, "utf8") > config.maxSessionIdLength) {
          warn(`Discarded WebSocket payload with oversized session id (max ${config.maxSessionIdLength} bytes)`);
          return;
        }

        hub.markActive(ws);
        const publishResult = hub.publish(envelope.sessionId, envelope.payload, ws);
        if (!publishResult.hasSubscribers) {
          warn(`No subscribers for session id: ${envelope.sessionId}`);
        }
      },
      close(ws) {
        hub.remove(ws);
        log("WebSocket connection has disconnected");
      },
    },
  });

  const evictionIntervalMs = Math.min(Math.max(Math.floor(config.wsRegistrationTimeoutMs / 2), 50), 5000);
  const evictionTimer = setInterval(() => {
    const evicted = hub.evictStaleUnregistered(Date.now(), config.wsRegistrationTimeoutMs);
    if (evicted > 0) {
      warn(`Closed ${evicted} unregistered WebSocket connection(s) after registration timeout`);
    }
  }, evictionIntervalMs);
  evictionTimer.unref?.();

  const protocolLabel = config.tls ? "HTTPS/WSS" : "HTTP/WS";
  log(`Running ${protocolLabel} server on ${config.host}:${server.port}`);

  return {
    port: server.port ?? config.httpWsPort,
    stop: () => {
      clearInterval(evictionTimer);
      server.stop(true);
    },
  };
}
