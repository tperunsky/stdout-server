import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { REGISTER_SESSION_PREFIX } from "../src/protocol";

const MAX_PAYLOAD_BYTES = 1024;
const SESSION_ID = "smoke-session";

let server: Bun.Subprocess;
let httpUrl: string;
let wsUrl: string;
let viewer: WebSocket;
const received: unknown[] = [];

function findFreePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the server");
    }
    await Bun.sleep(20);
  }
}

function openSocket(): Promise<WebSocket> {
  return new Promise((done, fail) => {
    const socket = new WebSocket(wsUrl);
    socket.onopen = () => done(socket);
    socket.onerror = () => fail(new Error("WebSocket connection failed"));
  });
}

function post(body: string, path = "/log"): Promise<Response> {
  return fetch(`${httpUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.com" },
    body,
  });
}

function envelope(message: unknown): string {
  return JSON.stringify({ s: SESSION_ID, m: message });
}

beforeAll(async () => {
  const port = findFreePort();
  httpUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}`;

  server = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/main.ts")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      HTTP_INGEST_PATHS: "/log,/log/",
      MAX_PAYLOAD_BYTES: String(MAX_PAYLOAD_BYTES),
      TLS_CERT_FILE: "",
      TLS_KEY_FILE: "",
    },
    stdout: "ignore",
    stderr: "ignore",
  });

  await waitFor(() => fetch(`${httpUrl}/health`).then((res) => res.ok, () => false));

  viewer = await openSocket();
  viewer.onmessage = (event) => received.push(JSON.parse(String(event.data)));
  viewer.send(`${REGISTER_SESSION_PREFIX} ${SESSION_ID}`);

  // Registration is not acknowledged, so publish until the viewer hears it.
  await waitFor(async () => {
    await post(envelope("ready"));
    return received.length > 0;
  });
});

afterAll(() => {
  viewer?.close();
  server?.kill();
});

describe("smoke", () => {
  test("delivers HTTP messages to the registered viewer", async () => {
    for (const [path, message] of [
      ["/log", "hello"],
      ["/log/", { nested: [1, true, null] }],
    ] as const) {
      const response = await post(envelope(message), path);
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      await waitFor(() => Bun.deepEquals(received.at(-1), message));
    }
  });

  test("delivers WebSocket producer messages to the registered viewer", async () => {
    const producer = await openSocket();
    producer.send(envelope("from websocket"));
    await waitFor(() => received.at(-1) === "from websocket");
    producer.close();
  });

  test("rejects invalid and oversized HTTP payloads", async () => {
    for (const [body, status] of [
      ["", 400],
      ["not json", 400],
      [JSON.stringify({ m: "no session" }), 400],
      [envelope("x".repeat(MAX_PAYLOAD_BYTES)), 413],
    ] as const) {
      const response = await post(body);
      expect(response.status).toBe(status);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
    }
  });

  test("answers CORS preflight on ingest paths only", async () => {
    const preflight = (path: string) =>
      fetch(`${httpUrl}${path}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });

    const response = await preflight("/log");
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toBe("POST");
    expect(response.headers.get("access-control-allow-headers")).toBe("content-type");

    expect((await preflight("/other")).status).toBe(404);
  });
});
