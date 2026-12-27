import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import net from "node:net";
import type { AppConfig } from "./config";
import { startHttpWsServer, type HttpWsServerHandle } from "./http-ws-server";
import { SessionHub } from "./session-hub";

const activeServers: HttpWsServerHandle[] = [];

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()?.stop();
  }
});

function createTestServer(overrides: Partial<AppConfig> = {}): {
  server: HttpWsServerHandle;
  hub: SessionHub;
  wsUrl: string;
  ingestUrl: string;
} {
  const config: AppConfig = {
    host: "127.0.0.1",
    httpWsPort: 0,
    httpIngestPaths: new Set(["/log", "/log/"]),
    maxPayloadBytes: 4096,
    wsBackpressureLimitBytes: 8192,
    wsIdleTimeoutSeconds: 30,
    wsRegistrationTimeoutMs: 5000,
    maxSessionIdLength: 32,
    maxConnections: 100,
    maxConnectionsPerIp: undefined,
    maxSubscribersPerSession: 10,
    trustProxy: false,
    ...overrides,
  };

  const hub = new SessionHub({
    maxConnections: config.maxConnections,
    maxConnectionsPerIp: config.maxConnectionsPerIp,
    maxSubscribersPerSession: config.maxSubscribersPerSession,
    maxSessionIdLength: config.maxSessionIdLength,
    backpressureLimitBytes: config.wsBackpressureLimitBytes,
  });

  const server = startHttpWsServer(config, hub);
  activeServers.push(server);

  return {
    server,
    hub,
    wsUrl: `ws://127.0.0.1:${server.port}`,
    ingestUrl: `http://127.0.0.1:${server.port}/log`,
  };
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = (err) => reject(err);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 3000): Promise<CloseEvent> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve(new CloseEvent("close"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket close")), timeoutMs);
    ws.onclose = (ev) => {
      clearTimeout(timer);
      resolve(ev);
    };
  });
}

function waitForMessage(ws: WebSocket, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket message")), timeoutMs);
    ws.onmessage = (ev) => {
      clearTimeout(timer);
      resolve(String(ev.data));
    };
  });
}

function makeMaskedWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, mask, masked]);
}

function openStalledWs(port: number, sessionId: string, forwardedFor?: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      const key = crypto.randomBytes(16).toString("base64");
      const xff = forwardedFor ? `X-Forwarded-For: ${forwardedFor}\r\n` : "";
      sock.write(
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${xff}\r\n`,
      );
    });
    let upgraded = false;
    sock.on("data", (chunk) => {
      if (!upgraded && chunk.toString("utf8").includes("101 Switching Protocols")) {
        upgraded = true;
        sock.write(makeMaskedWsTextFrame(`StdoutOnline-Register-Session ${sessionId}`));
        sock.pause();
        resolve(sock);
      }
    });
    sock.on("error", reject);
  });
}

describe("stdout-server WebSocket resource limits", () => {
  test("delivers HTTP ingest payloads to multiple viewers sharing a session id", async () => {
    const { wsUrl, ingestUrl } = createTestServer();
    const ws1 = await openWs(wsUrl);
    const ws2 = await openWs(wsUrl);

    ws1.send("StdoutOnline-Register-Session shared-123");
    ws2.send("StdoutOnline-Register-Session shared-123");
    await Bun.sleep(50);

    const msg1 = waitForMessage(ws1);
    const msg2 = waitForMessage(ws2);

    const res = await fetch(ingestUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ s: "shared-123", m: "hello" }),
    });
    expect(res.status).toBe(204);
    expect(await msg1).toBe('"hello"');
    expect(await msg2).toBe('"hello"');

    ws1.close();
    ws2.close();
  });

  test("closes WebSocket connections that send frames exceeding maxPayloadBytes", async () => {
    const { wsUrl } = createTestServer({ maxPayloadBytes: 1024 });
    const ws = await openWs(wsUrl);
    const closed = waitForClose(ws);

    ws.send("A".repeat(4096));
    const closeEvent = await closed;
    expect(ws.readyState).toBe(WebSocket.CLOSED);
    expect(closeEvent).toBeDefined();
  });

  test("disconnects stalled subscribers when backpressureLimit is exceeded while keeping healthy subscribers alive", async () => {
    const { server, wsUrl, ingestUrl } = createTestServer({
      maxPayloadBytes: 131072,
      wsBackpressureLimitBytes: 262144,
    });

    const healthy = await openWs(wsUrl);
    healthy.send("StdoutOnline-Register-Session bp-session");
    const stalled = await openStalledWs(server.port, "bp-session");
    await Bun.sleep(50);

    let stalledClosed = false;
    stalled.on("end", () => {
      stalledClosed = true;
    });
    stalled.on("close", () => {
      stalledClosed = true;
    });

    let healthyReceived = 0;
    healthy.onmessage = () => {
      healthyReceived += 1;
    };

    const body = JSON.stringify({ s: "bp-session", m: "X".repeat(120 * 1024) });
    for (let i = 0; i < 60; i += 1) {
      const res = await fetch(ingestUrl, { method: "POST", body });
      expect(res.status).toBe(204);
    }

    // Resume reading so TCP FIN/close from the server is observed by Node's net.Socket.
    stalled.resume();
    await Bun.sleep(200);

    expect(stalledClosed).toBe(true);
    expect(healthy.readyState).toBe(WebSocket.OPEN);
    expect(healthyReceived).toBe(60);

    stalled.destroy();
    healthy.close();
  });

  test("rejects oversized session IDs", async () => {
    const { wsUrl } = createTestServer({ maxSessionIdLength: 16 });
    const ws = await openWs(wsUrl);
    const closed = waitForClose(ws);

    ws.send(`StdoutOnline-Register-Session ${"s".repeat(17)}`);
    const ev = await closed;
    expect(ev.code).toBe(1008);
  });

  test("enforces maxSubscribersPerSession", async () => {
    const { wsUrl } = createTestServer({ maxSubscribersPerSession: 2 });
    const ws1 = await openWs(wsUrl);
    const ws2 = await openWs(wsUrl);
    ws1.send("StdoutOnline-Register-Session capped");
    ws2.send("StdoutOnline-Register-Session capped");
    await Bun.sleep(50);

    const ws3 = await openWs(wsUrl);
    const closed = waitForClose(ws3);
    ws3.send("StdoutOnline-Register-Session capped");
    const ev = await closed;
    expect(ev.code).toBe(1008);

    ws1.close();
    ws2.close();
  });

  test.each([
    ["global connection limit", { maxConnections: 2 }, 503],
    ["per-IP connection limit", { maxConnections: 10, maxConnectionsPerIp: 2 }, 429],
  ] as const)("enforces the %s on upgrade", async (_description, limits, status) => {
    const { server, wsUrl } = createTestServer(limits);
    const ws1 = await openWs(wsUrl);
    const ws2 = await openWs(wsUrl);
    await Bun.sleep(50);

    const rejected = await fetch(`http://127.0.0.1:${server.port}/`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
      },
    });
    expect(rejected.status).toBe(status);

    ws1.close();
    ws2.close();
  });

  test("uses rightmost X-Forwarded-For entry for per-IP limits when trustProxy is enabled", async () => {
    const { server } = createTestServer({ maxConnections: 10, maxConnectionsPerIp: 1, trustProxy: true });
    const sock1 = await openStalledWs(server.port, "xff-1", "198.51.100.1, 203.0.113.10");
    await Bun.sleep(50);

    // Spoofing a different leftmost IP must not bypass the per-IP limit when the proxy-appended rightmost IP matches.
    const sameIpRejected = await fetch(`http://127.0.0.1:${server.port}/`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
        "x-forwarded-for": "198.51.100.99, 203.0.113.10",
      },
    });
    expect(sameIpRejected.status).toBe(429);

    const sock2 = await openStalledWs(server.port, "xff-2", "198.51.100.1, 203.0.113.11");
    expect(sock2.destroyed).toBe(false);

    sock1.destroy();
    sock2.destroy();
  });

  test("evicts unregistered WebSocket connections after wsRegistrationTimeoutMs", async () => {
    const { wsUrl } = createTestServer({ wsRegistrationTimeoutMs: 120 });
    const ws = await openWs(wsUrl);
    const ev = await waitForClose(ws, 2000);
    expect(ev.code).toBe(1008);
  });

  test("keeps active WebSocket producers connected past wsRegistrationTimeoutMs", async () => {
    const { wsUrl } = createTestServer({ wsRegistrationTimeoutMs: 120 });
    const viewer = await openWs(wsUrl);
    viewer.send("StdoutOnline-Register-Session prod-session");
    const producer = await openWs(wsUrl);
    await Bun.sleep(30);

    const received = waitForMessage(viewer);
    producer.send(JSON.stringify({ s: "prod-session", m: "from-ws-producer" }));
    expect(await received).toBe('"from-ws-producer"');

    await Bun.sleep(250);
    expect(producer.readyState).toBe(WebSocket.OPEN);

    producer.close();
    viewer.close();
  });

  test("keeps a WebSocket producer connected past the registration timeout without a viewer", async () => {
    const { wsUrl } = createTestServer({ wsRegistrationTimeoutMs: 120, maxSessionIdLength: 16 });
    const producer = await openWs(wsUrl);

    producer.send(JSON.stringify({ s: "producer-session", m: "before-viewer" }));
    await Bun.sleep(250);
    expect(producer.readyState).toBe(WebSocket.OPEN);

    producer.close();
  });

  test.each([
    ["an oversized session ID", JSON.stringify({ s: "x".repeat(17), m: "ignored" })],
    ["an invalid producer envelope", JSON.stringify({ s: "missing-message" })],
  ])("still evicts unregistered sockets that send %s", async (_description, message) => {
    const { wsUrl } = createTestServer({ wsRegistrationTimeoutMs: 120, maxSessionIdLength: 16 });
    const ws = await openWs(wsUrl);
    const closed = waitForClose(ws, 2000);

    ws.send(message);

    const ev = await closed;
    expect(ev.code).toBe(1008);
  });
});
