import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface TlsConfig {
  cert: string;
  key: string;
  certFile: string;
  keyFile: string;
}

export interface AppConfig {
  host: string;
  httpWsPort: number;
  httpIngestPaths: Set<string>;
  maxPayloadBytes: number;
  wsBackpressureLimitBytes: number;
  wsIdleTimeoutSeconds: number;
  wsRegistrationTimeoutMs: number;
  maxSessionIdLength: number;
  maxConnections: number;
  maxConnectionsPerIp?: number;
  maxSubscribersPerSession: number;
  trustProxy: boolean;
  tls?: TlsConfig;
}

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }

  return value;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | undefined {
  if (!raw || raw.trim() === "") {
    return undefined;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === "") {
    return fallback;
  }

  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parseHttpIngestPaths(raw: string | undefined): Set<string> {
  const paths = (raw ?? "/log,/log/")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => (entry.startsWith("/") ? entry : `/${entry}`));

  if (paths.length === 0) {
    return new Set(["/"]);
  }

  return new Set(paths);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const tlsCertFile = env.TLS_CERT_FILE?.trim();
  const tlsKeyFile = env.TLS_KEY_FILE?.trim();
  const rawPort = env.PORT ?? env.HTTP_WS_PORT ?? env.WS_PORT;

  if ((tlsCertFile && !tlsKeyFile) || (!tlsCertFile && tlsKeyFile)) {
    throw new Error("TLS_CERT_FILE and TLS_KEY_FILE must be provided together");
  }

  let tls: TlsConfig | undefined;
  if (tlsCertFile && tlsKeyFile) {
    const certFile = resolve(tlsCertFile);
    const keyFile = resolve(tlsKeyFile);

    tls = {
      certFile,
      keyFile,
      cert: readFileSync(certFile, "utf8"),
      key: readFileSync(keyFile, "utf8"),
    };
  }

  const maxPayloadBytes = parsePositiveInt(env.MAX_PAYLOAD_BYTES, 131072, "MAX_PAYLOAD_BYTES");
  const wsIdleTimeoutSeconds = parsePositiveInt(env.WS_IDLE_TIMEOUT_SECONDS, 120, "WS_IDLE_TIMEOUT_SECONDS");
  if (wsIdleTimeoutSeconds > 960) {
    throw new Error("WS_IDLE_TIMEOUT_SECONDS must not exceed 960 seconds");
  }

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    httpWsPort: parsePort(rawPort, 10661, "PORT"),
    httpIngestPaths: parseHttpIngestPaths(env.HTTP_INGEST_PATHS),
    maxPayloadBytes,
    wsBackpressureLimitBytes: parsePositiveInt(
      env.WS_BACKPRESSURE_LIMIT_BYTES,
      Math.max(maxPayloadBytes * 2, 262144),
      "WS_BACKPRESSURE_LIMIT_BYTES",
    ),
    wsIdleTimeoutSeconds,
    wsRegistrationTimeoutMs: parsePositiveInt(
      env.WS_REGISTRATION_TIMEOUT_MS,
      10000,
      "WS_REGISTRATION_TIMEOUT_MS",
    ),
    maxSessionIdLength: parsePositiveInt(env.MAX_SESSION_ID_LENGTH, 128, "MAX_SESSION_ID_LENGTH"),
    maxConnections: parsePositiveInt(env.MAX_CONNECTIONS, 1000, "MAX_CONNECTIONS"),
    maxConnectionsPerIp: parseOptionalPositiveInt(env.MAX_CONNECTIONS_PER_IP, "MAX_CONNECTIONS_PER_IP"),
    maxSubscribersPerSession: parsePositiveInt(
      env.MAX_SUBSCRIBERS_PER_SESSION,
      50,
      "MAX_SUBSCRIBERS_PER_SESSION",
    ),
    trustProxy: parseBoolean(env.TRUST_PROXY, false),
    tls,
  };
}
