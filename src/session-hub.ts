import type { ServerWebSocket } from "bun";

export interface SocketData {
  connectedAt: number;
  clientIp: string;
}

export type HubSocket = ServerWebSocket<SocketData>;

export interface SessionHubLimits {
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  maxSubscribersPerSession?: number;
  maxSessionIdLength?: number;
  backpressureLimitBytes?: number;
}

export interface ConnectionCheckResult {
  ok: boolean;
  reason?: "max_connections" | "max_connections_per_ip";
}

export interface RegistrationResult {
  ok: boolean;
  reason?: "already_registered" | "empty_session_id" | "session_id_too_long" | "session_full";
  sessionId?: string;
}

export interface PublishResult {
  hasSubscribers: boolean;
  deliveredCount: number;
  droppedSlowCount: number;
}

const DEFAULT_LIMITS: Required<Omit<SessionHubLimits, "maxConnectionsPerIp">> & {
  maxConnectionsPerIp?: number;
} = {
  maxConnections: 1000,
  maxConnectionsPerIp: undefined,
  maxSubscribersPerSession: 50,
  maxSessionIdLength: 128,
  backpressureLimitBytes: 262144,
};

export class SessionHub {
  private readonly limits: Required<Omit<SessionHubLimits, "maxConnectionsPerIp">> & {
    maxConnectionsPerIp?: number;
  };
  private readonly sessions = new Map<string, Set<HubSocket>>();
  private readonly allSockets = new Set<HubSocket>();
  private readonly unregisteredSockets = new Set<HubSocket>();
  private readonly registeredSessionBySocket = new WeakMap<HubSocket, string>();
  private readonly connectionsByIp = new Map<string, Set<HubSocket>>();

  constructor(limits: SessionHubLimits = {}) {
    this.limits = {
      ...DEFAULT_LIMITS,
      ...limits,
    };
  }

  canAcceptConnection(clientIp: string): ConnectionCheckResult {
    if (this.allSockets.size >= this.limits.maxConnections) {
      return {
        ok: false,
        reason: "max_connections",
      };
    }

    if (this.limits.maxConnectionsPerIp !== undefined) {
      const ipSockets = this.connectionsByIp.get(clientIp);
      if (ipSockets && ipSockets.size >= this.limits.maxConnectionsPerIp) {
        return {
          ok: false,
          reason: "max_connections_per_ip",
        };
      }
    }

    return { ok: true };
  }

  onOpen(socket: HubSocket): ConnectionCheckResult {
    const check = this.canAcceptConnection(socket.data.clientIp);
    if (!check.ok) {
      return check;
    }

    this.allSockets.add(socket);
    this.unregisteredSockets.add(socket);

    let ipSockets = this.connectionsByIp.get(socket.data.clientIp);
    if (!ipSockets) {
      ipSockets = new Set<HubSocket>();
      this.connectionsByIp.set(socket.data.clientIp, ipSockets);
    }
    ipSockets.add(socket);

    return { ok: true };
  }

  register(socket: HubSocket, sessionId: string): RegistrationResult {
    const normalizedSessionId = sessionId.trim();
    if (!normalizedSessionId) {
      return {
        ok: false,
        reason: "empty_session_id",
      };
    }

    if (Buffer.byteLength(normalizedSessionId, "utf8") > this.limits.maxSessionIdLength) {
      return {
        ok: false,
        reason: "session_id_too_long",
      };
    }

    const existingSessionId = this.registeredSessionBySocket.get(socket);
    if (existingSessionId) {
      return {
        ok: false,
        reason: "already_registered",
        sessionId: existingSessionId,
      };
    }

    let sessionMembers = this.sessions.get(normalizedSessionId);
    if (sessionMembers && sessionMembers.size >= this.limits.maxSubscribersPerSession) {
      return {
        ok: false,
        reason: "session_full",
        sessionId: normalizedSessionId,
      };
    }

    if (!sessionMembers) {
      sessionMembers = new Set<HubSocket>();
      this.sessions.set(normalizedSessionId, sessionMembers);
    }

    sessionMembers.add(socket);
    this.unregisteredSockets.delete(socket);
    this.registeredSessionBySocket.set(socket, normalizedSessionId);

    return {
      ok: true,
      sessionId: normalizedSessionId,
    };
  }

  markActive(socket: HubSocket): void {
    this.unregisteredSockets.delete(socket);
  }

  publish(sessionId: string, payload: unknown, excludedSocket?: HubSocket): PublishResult {
    const recipients = this.sessions.get(sessionId);
    if (!recipients || recipients.size === 0) {
      return {
        hasSubscribers: false,
        deliveredCount: 0,
        droppedSlowCount: 0,
      };
    }

    const payloadJson = JSON.stringify(payload);
    let deliveredCount = 0;
    let droppedSlowCount = 0;

    for (const recipient of Array.from(recipients)) {
      if (excludedSocket && recipient === excludedSocket) {
        continue;
      }

      if (recipient.getBufferedAmount() >= this.limits.backpressureLimitBytes) {
        droppedSlowCount += 1;
        this.dropSlowSocket(recipient);
        continue;
      }

      try {
        const sendResult = recipient.send(payloadJson);
        if (sendResult === -1) {
          if (recipient.getBufferedAmount() >= this.limits.backpressureLimitBytes) {
            droppedSlowCount += 1;
            this.dropSlowSocket(recipient);
          }
          continue;
        }
        if (sendResult > 0) {
          deliveredCount += 1;
        }
      } catch {
        // Socket cleanup is handled in close/error handlers.
      }
    }

    return {
      hasSubscribers: true,
      deliveredCount,
      droppedSlowCount,
    };
  }

  evictStaleUnregistered(now: number, maxAgeMs: number): number {
    let evictedCount = 0;

    for (const socket of Array.from(this.unregisteredSockets)) {
      if (now - socket.data.connectedAt < maxAgeMs) {
        continue;
      }

      evictedCount += 1;
      this.remove(socket);
      try {
        socket.close(1008, "Registration timeout");
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }

    return evictedCount;
  }

  remove(socket: HubSocket): void {
    if (!this.allSockets.delete(socket)) {
      return;
    }

    this.unregisteredSockets.delete(socket);

    const ipSockets = this.connectionsByIp.get(socket.data.clientIp);
    if (ipSockets) {
      ipSockets.delete(socket);
      if (ipSockets.size === 0) {
        this.connectionsByIp.delete(socket.data.clientIp);
      }
    }

    const sessionId = this.registeredSessionBySocket.get(socket);
    if (!sessionId) {
      return;
    }

    const sessionMembers = this.sessions.get(sessionId);
    if (sessionMembers) {
      sessionMembers.delete(socket);
      if (sessionMembers.size === 0) {
        this.sessions.delete(sessionId);
      }
    }

    this.registeredSessionBySocket.delete(socket);
  }

  private dropSlowSocket(socket: HubSocket): void {
    this.remove(socket);
    try {
      socket.close(1008, "Backpressure limit exceeded");
    } catch {
      // Ignore close errors on already-closed sockets.
    }
  }
}
