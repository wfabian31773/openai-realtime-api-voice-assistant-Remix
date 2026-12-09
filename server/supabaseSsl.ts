/**
 * TLS for the live Supabase Postgres pools.
 *
 * node-postgres builds its config with
 * `Object.assign({}, config, parse(connectionString))`. A sslmode, ssl,
 * sslrootcert, sslcert, or sslkey on the URL replaces a supplied ssl object.
 * sslmode=disable and ssl=0 turn TLS off. sslmode=no-verify leaves TLS on
 * and turns certificate checking off. applySupabaseSsl() drops the connection
 * string and sets ssl itself, so the URL cannot replace it.
 *
 * The bundled file is the public Supabase root (CN=Supabase Root 2021 CA).
 * It is not a private key. Node replaces its default trust store when `ca`
 * is set, so this root is the trust anchor for these pools.
 *
 * A missing, unreadable, or malformed file refuses the connection in every
 * environment, including production. There is no unverified fallback: a
 * missed production signal would otherwise connect without checking the
 * certificate. This module does not set ecdhCurve, ciphers, or minVersion.
 *
 * The Replit session store in server/replitAuth.ts does not use this helper.
 * That store passes DATABASE_URL through. Copying this ssl object onto it
 * is a separate change and is intentionally not done here.
 */
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { PoolConfig } from 'pg';

const require = createRequire(import.meta.url);
const parseConnectionString = require('pg-connection-string').parse as (
  connectionString: string,
) => Record<string, unknown>;

const BUNDLED_FILE = 'supabase-prod-ca-2021.crt';

export const SUPABASE_CA_REFUSED =
  '[DB FATAL] Supabase root CA is missing, unreadable, or malformed. Refusing to connect.';

export const SUPABASE_URL_REFUSED =
  '[DB FATAL] Postgres connection settings could not be read. Refusing to connect.';

const SSL_QUERY_KEYS = new Set([
  'ssl',
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslpassword',
  'uselibpqcompat',
  'sslnegotiation',
]);

// pg-connection-string reads these files during parse. A stale path throws
// before this helper can discard them and apply the bundled CA. A
// connectionString query parameter is removed too: pg parses that nested
// URL after the caller's ssl object and replaces it.
const STRIPPED_QUERY_KEYS = new Set([...SSL_QUERY_KEYS, 'connectionstring']);

// Keys ConnectionParameters reads. Anything else, including a nested
// connectionString, stays off the config pg receives.
const PARSED_CONNECTION_FIELDS = new Set([
  'host',
  'port',
  'user',
  'password',
  'database',
  'binary',
  'options',
  'client_encoding',
  'replication',
  'application_name',
  'fallback_application_name',
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'query_timeout',
]);

export function isProductionDatabaseEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.REPLIT_DEPLOYMENT === '1') return true; // pragma: allowlist secret
  const domains = env.REPLIT_DOMAINS || '';
  return domains.includes('.replit.app') && !domains.includes('.replit.dev');
}

export function bundledSupabaseCaPath(): string {
  const fromModule = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../certs', BUNDLED_FILE);
  if (fs.existsSync(fromModule)) return fromModule;
  return path.resolve(process.cwd(), 'certs', BUNDLED_FILE);
}

function caPemsFromText(text: string): string[] {
  if (!text.includes('-----BEGIN CERTIFICATE-----')) return [];
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks) return [];
  const pems: string[] = [];
  for (const block of blocks) {
    const cert = new X509Certificate(block);
    if (!cert.ca) return [];
    pems.push(`${cert.toString().trim()}\n`);
  }
  return pems;
}

export function readSupabaseRootCa(caPath = bundledSupabaseCaPath()): string {
  let text: string;
  try {
    text = fs.readFileSync(caPath, 'utf8');
  } catch {
    throw new Error(SUPABASE_CA_REFUSED);
  }
  try {
    const pems = caPemsFromText(text);
    if (pems.length === 0) throw new Error(SUPABASE_CA_REFUSED);
    return pems.join('');
  } catch (err) {
    if (err instanceof Error && err.message === SUPABASE_CA_REFUSED) throw err;
    throw new Error(SUPABASE_CA_REFUSED);
  }
}

function withoutStrippedQuery(connectionString: string): string {
  const queryAt = connectionString.indexOf('?');
  if (queryAt === -1) return connectionString;
  const params = new URLSearchParams(connectionString.slice(queryAt + 1));
  for (const key of [...params.keys()]) {
    if (STRIPPED_QUERY_KEYS.has(key.toLowerCase())) params.delete(key);
  }
  const rest = params.toString();
  return rest ? `${connectionString.slice(0, queryAt)}?${rest}` : connectionString.slice(0, queryAt);
}

function fieldsFromParsed(parsed: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!PARSED_CONNECTION_FIELDS.has(key)) continue;
    if (value === undefined || value === null || value === '') continue;
    if (key === 'port') {
      const port = typeof value === 'number' ? value : Number(value);
      if (Number.isInteger(port)) out.port = port;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export interface SupabaseSslOptions {
  /** Test-only path. Production callers omit this and use the bundled root. */
  caPath?: string;
  /** Test-only environment. Production callers omit this and use process.env. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Pool config pg will actually use. The returned object has no
 * connectionString, so the URL parser cannot replace `ssl`.
 */
export function applySupabaseSsl(config: PoolConfig, options?: SupabaseSslOptions): PoolConfig {
  const source: PoolConfig = { ...config };
  const connectionString = typeof source.connectionString === 'string' ? source.connectionString : '';
  delete source.connectionString;
  delete source.ssl;

  if (!connectionString) return { ...source, ssl: sslForHost(source.host, options?.caPath) };

  let parsed: Record<string, unknown>;
  try {
    parsed = parseConnectionString(withoutStrippedQuery(connectionString));
  } catch {
    throw new Error(SUPABASE_URL_REFUSED);
  }
  const parsedFields = fieldsFromParsed(parsed);
  // Only Supabase hosts are signed by the bundled root. Every other host,
  // including Neon, keeps verification on and uses Node's default trust store.
  const ssl = sslForHost(parsedFields.host, options?.caPath);
  const poolConfig: PoolConfig = { ...parsedFields, ...source, ssl };
  // The caller spread would otherwise replace URL startup options. Keep the
  // URL settings (search_path and the like) and put the caller's options
  // after them, so read-only and statement_timeout still take effect.
  const startupOptions = mergedStartupOptions(parsedFields.options, source.options);
  if (startupOptions) poolConfig.options = startupOptions;
  delete poolConfig.connectionString;
  return poolConfig;
}

function mergedStartupOptions(urlOptions: unknown, callerOptions: unknown): string | undefined {
  const url = typeof urlOptions === 'string' ? urlOptions.trim() : '';
  const caller = typeof callerOptions === 'string' ? callerOptions.trim() : '';
  if (url && caller) return `${url} ${caller}`;
  return url || caller || undefined;
}

function isSupabaseHost(host: unknown): boolean {
  if (typeof host !== 'string') return false; // pragma: allowlist secret
  const name = host.toLowerCase().replace(/\.+$/, '');
  return name === 'supabase.co' || name.endsWith('.supabase.co')
    || name === 'supabase.com' || name.endsWith('.supabase.com');
}

function supabaseSsl(caPath?: string) {
  return { rejectUnauthorized: true, ca: readSupabaseRootCa(caPath) }; // pragma: allowlist secret
}

function sslForHost(host: unknown, caPath?: string) {
  if (isSupabaseHost(host)) return supabaseSsl(caPath);
  return { rejectUnauthorized: true }; // pragma: allowlist secret
}

function sslVerifies(ssl: PoolConfig['ssl'], supabase: boolean): boolean {
  if (!ssl || typeof ssl !== 'object' || ssl.rejectUnauthorized !== true) return false; // pragma: allowlist secret
  // A custom CA replaces Node's trust store. Supabase must present the bundled
  // root. Every other host must keep the default store.
  if (supabase) return Boolean(ssl.ca);
  return ssl.ca == null;
}

/**
 * Reads the CA and builds the verifying config before `create` runs.
 * A bad Supabase CA throws first, so that pool is not constructed.
 */
export function openVerifiedPgPool<T>(
  config: PoolConfig,
  create: (config: PoolConfig) => T,
  options?: SupabaseSslOptions,
): T {
  const verified = applySupabaseSsl(config, options);
  // Production must not construct a pool that is plaintext or unverified.
  // A Supabase host with a bad CA throws before the pool is constructed.
  // This check is the production gate on the object pg would use.
  if (isProductionDatabaseEnv(options?.env) && !sslVerifies(verified.ssl, isSupabaseHost(verified.host))) {
    throw new Error(SUPABASE_CA_REFUSED);
  }
  return create(verified);
}
