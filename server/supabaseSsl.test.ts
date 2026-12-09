import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SUPABASE_CA_REFUSED,
  applySupabaseSsl,
  isProductionDatabaseEnv,
  openVerifiedPgPool,
  readSupabaseRootCa,
} from './supabaseSsl';

const nodeRequire = createRequire(import.meta.url);
const parseConnectionString = nodeRequire('pg-connection-string').parse as (connectionString: string) => unknown;
const ConnectionParameters = nodeRequire('pg/lib/connection-parameters') as new (config: object) => {
  ssl: false | { rejectUnauthorized?: boolean; ca?: string | string[]; ecdhCurve?: string } | undefined; // pragma: allowlist secret
  host?: string;
  database?: string;
  user?: string;
  password?: string;
};

const SUPABASE_FINGERPRINT =
  '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA';

const FIXTURE = 'postgres://user:fixture@db.example.supabase.co:5432/db';

function caFingerprint(ssl: { ca?: string | string[] }): string {
  const pem = Array.isArray(ssl.ca) ? ssl.ca[0] : ssl.ca;
  if (!pem) throw new Error('expected a CA');
  return new X509Certificate(pem).fingerprint256;
}

describe('Supabase Postgres TLS', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    for (const file of tempFiles.splice(0)) fs.rmSync(file, { recursive: true, force: true }); // pragma: allowlist secret
  });

  it('keeps the verifying CA after the URL parser would replace ssl', () => {
    const bundled = new X509Certificate(readSupabaseRootCa());
    expect(bundled.fingerprint256).toBe(SUPABASE_FINGERPRINT);
    expect(bundled.ca).toBe(true); // pragma: allowlist secret
    expect(bundled.subject).toContain('CN=Supabase Root 2021 CA');

    for (const query of ['sslmode=require', 'sslmode=no-verify', 'sslmode=disable', 'sslmode=verify-full', 'ssl=0']) {
      const naive = new ConnectionParameters({
        connectionString: `${FIXTURE}?${query}`,
        ssl: { rejectUnauthorized: true, ca: readSupabaseRootCa() }, // pragma: allowlist secret
      });
      const naiveKeptCa = Boolean(naive.ssl && typeof naive.ssl === 'object' && naive.ssl.ca);
      expect(naiveKeptCa).toBe(false); // pragma: allowlist secret

      const config = applySupabaseSsl({
        connectionString: `${FIXTURE}?${query}`,
        max: 2,
        options: '-c default_transaction_read_only=on',
      });
      expect(config.connectionString).toBeUndefined();
      expect(config.max).toBe(2);
      expect(config.options).toBe('-c default_transaction_read_only=on');
      expect(config.ssl).not.toHaveProperty('ecdhCurve');

      const client = new ConnectionParameters(config);
      expect(client.ssl).not.toBe(false); // pragma: allowlist secret
      if (!client.ssl || typeof client.ssl !== 'object') throw new Error('expected a verifying ssl object');
      expect(client.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(caFingerprint(client.ssl)).toBe(SUPABASE_FINGERPRINT);
      expect(client.ssl.ecdhCurve).toBeUndefined();
      expect(client.host).toBe('db.example.supabase.co');
      expect(client.database).toBe('db');
      expect(client.user).toBe('user');
      expect(client.password).toBe('fixture');
    }
  });

  it('applies the bundled CA when sslrootcert, sslcert, or sslkey names a missing file', () => {
    const stale = '/no/such/supabase-client.crt';
    const withFiles = `${FIXTURE}?sslmode=require&sslrootcert=${stale}&sslcert=${stale}&sslkey=${stale}`;
    expect(() => parseConnectionString(withFiles)).toThrow();

    const config = applySupabaseSsl({ connectionString: withFiles, max: 2 });
    expect(config.connectionString).toBeUndefined();
    expect(config.max).toBe(2);
    const client = new ConnectionParameters(config);
    if (!client.ssl || typeof client.ssl !== 'object') throw new Error('expected a verifying ssl object');
    expect(client.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    expect(caFingerprint(client.ssl)).toBe(SUPABASE_FINGERPRINT);
    expect(client.ssl).not.toHaveProperty('cert');
    expect(client.ssl).not.toHaveProperty('key');
    expect(client.host).toBe('db.example.supabase.co');
    expect(client.database).toBe('db');
  });

  it('keeps verification when the URL carries a nested connectionString', () => {
    const nested = encodeURIComponent(`${FIXTURE}?sslmode=no-verify`);
    const config = applySupabaseSsl({
      connectionString: `${FIXTURE}?application_name=voice&connectionString=${nested}&target_session_attrs=read-write`,
      max: 2,
    });
    expect(config.connectionString).toBeUndefined();
    expect(config).not.toHaveProperty('connectionString');
    expect(config).not.toHaveProperty('target_session_attrs');
    expect(config.max).toBe(2);
    expect(config.host).toBe('db.example.supabase.co');
    expect(config.application_name).toBe('voice');

    const client = new ConnectionParameters(config);
    if (!client.ssl || typeof client.ssl !== 'object') throw new Error('expected a verifying ssl object');
    expect(client.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    expect(caFingerprint(client.ssl)).toBe(SUPABASE_FINGERPRINT);
    expect(client.host).toBe('db.example.supabase.co');
    expect(client.database).toBe('db');
  });

  it('keeps URL startup options and still applies the caller read-only and timeout settings', () => {
    const caller = '-c default_transaction_read_only=on -c statement_timeout=15000';
    const config = applySupabaseSsl({
      connectionString: `${FIXTURE}?options=${encodeURIComponent('-c search_path=app -c statement_timeout=1')}`,
      options: caller,
    });
    const startup = config.options ?? '';
    expect(startup).toContain('-c search_path=app');
    expect(startup).toContain('-c default_transaction_read_only=on');
    expect(startup).toContain('-c statement_timeout=15000');
    expect(startup.indexOf('search_path=app')).toBeLessThan(startup.indexOf('default_transaction_read_only=on'));
    expect(startup.indexOf('statement_timeout=1')).toBeLessThan(startup.lastIndexOf('statement_timeout=15000'));
  });

  it('verifies Neon with the default trust store and Supabase with the bundled root', () => {
    const missingCa = '/no/such/supabase-root.crt';
    for (const query of ['sslmode=no-verify', 'sslmode=disable']) {
      const neon = applySupabaseSsl({
        connectionString: `postgres://user:fixture@ep-example.us-east-2.aws.neon.tech:5432/db?${query}`,
        max: 2,
      }, { caPath: missingCa });
      expect(neon.connectionString).toBeUndefined();
      expect(neon.host).toBe('ep-example.us-east-2.aws.neon.tech');
      if (!neon.ssl || typeof neon.ssl !== 'object') throw new Error('expected a verifying ssl object');
      expect(neon.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(neon.ssl.ca).toBeUndefined();
      const client = new ConnectionParameters(neon);
      expect(client.ssl).not.toBe(false); // pragma: allowlist secret
      if (!client.ssl || typeof client.ssl !== 'object') throw new Error('expected a verifying ssl object');
      expect(client.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(client.ssl.ca).toBeUndefined();
    }

    let created = 0;
    openVerifiedPgPool(
      { connectionString: 'postgres://user:fixture@ep-example.us-east-2.aws.neon.tech:5432/db?sslmode=no-verify' },
      () => {
        created += 1;
        return { opened: true }; // pragma: allowlist secret
      },
      { caPath: missingCa, env: { REPLIT_DEPLOYMENT: '1' } },
    );
    expect(created).toBe(1);

    const supabase = applySupabaseSsl({
      connectionString: 'postgres://user:fixture@db.example.supabase.co:5432/db?sslmode=disable',
    });
    if (!supabase.ssl || typeof supabase.ssl !== 'object') throw new Error('expected a verifying ssl object');
    expect(supabase.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
    const pem = supabase.ssl.ca;
    if (typeof pem !== 'string') throw new Error('expected a CA pem');
    expect(caFingerprint({ ca: pem })).toBe(SUPABASE_FINGERPRINT);

    const pooler = applySupabaseSsl({
      connectionString: 'postgres://user:fixture@aws-0-us-west-1.pooler.supabase.com:6543/db?sslmode=disable',
    });
    if (!pooler.ssl || typeof pooler.ssl !== 'object') throw new Error('expected a verifying ssl object');
    const poolerPem = pooler.ssl.ca;
    if (typeof poolerPem !== 'string') throw new Error('expected a CA pem');
    expect(caFingerprint({ ca: poolerPem })).toBe(SUPABASE_FINGERPRINT);
  });

  it('verifies a non-Supabase host with the default trust store', () => {
    const missingCa = '/no/such/supabase-root.crt';
    for (const query of ['sslmode=no-verify', 'sslmode=disable']) {
      const other = applySupabaseSsl({
        connectionString: `postgres://user:fixture@postgres.example.internal:5432/db?${query}`,
        max: 2,
      }, { caPath: missingCa });
      expect(other.connectionString).toBeUndefined();
      expect(other.host).toBe('postgres.example.internal');
      if (!other.ssl || typeof other.ssl !== 'object') throw new Error('expected a verifying ssl object');
      expect(other.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(other.ssl.ca).toBeUndefined();
      const client = new ConnectionParameters(other);
      expect(client.ssl).not.toBe(false); // pragma: allowlist secret
      if (!client.ssl || typeof client.ssl !== 'object') throw new Error('expected a verifying ssl object');
      expect(client.ssl.rejectUnauthorized).toBe(true); // pragma: allowlist secret
      expect(client.ssl.ca).toBeUndefined();
    }

    let created = 0;
    openVerifiedPgPool(
      { connectionString: 'postgres://user:fixture@postgres.example.internal:5432/db?sslmode=no-verify' },
      () => {
        created += 1;
        return { opened: true }; // pragma: allowlist secret
      },
      { caPath: missingCa, env: { REPLIT_DEPLOYMENT: '1' } },
    );
    expect(created).toBe(1);
  });

  it('refuses a production connection when the CA is missing, unreadable, or malformed', () => {
    const production = { REPLIT_DEPLOYMENT: '1' };
    expect(isProductionDatabaseEnv(production)).toBe(true); // pragma: allowlist secret
    expect(isProductionDatabaseEnv({ REPLIT_DOMAINS: 'voice.example.replit.app' })).toBe(true); // pragma: allowlist secret
    expect(isProductionDatabaseEnv({ REPLIT_DOMAINS: 'dev.example.replit.dev' })).toBe(false); // pragma: allowlist secret
    expect(isProductionDatabaseEnv({})).toBe(false); // pragma: allowlist secret

    const missing = path.join(os.tmpdir(), 'missing-supabase-root.crt');
    const malformed = path.join(os.tmpdir(), 'malformed-supabase-root.crt');
    tempFiles.push(malformed);
    fs.writeFileSync(malformed, '-----BEGIN CERTIFICATE-----\nbm90LWEtY2VydA==\n-----END CERTIFICATE-----\n');
    const unreadable = fs.mkdtempSync(path.join(os.tmpdir(), 'supabase-ca-dir-'));
    tempFiles.push(unreadable);

    for (const caPath of [missing, malformed, unreadable]) {
      let created = 0;
      expect(() => openVerifiedPgPool(
        { connectionString: `${FIXTURE}?sslmode=disable` },
        () => {
          created += 1;
          return { opened: true }; // pragma: allowlist secret
        },
        { caPath, env: production },
      )).toThrow(SUPABASE_CA_REFUSED);
      expect(created).toBe(0);
    }

    expect(SUPABASE_CA_REFUSED).not.toMatch(/postgres:\/\//);
    expect(SUPABASE_CA_REFUSED).not.toMatch(/fixture/);
  });

  it('does not attach this ssl object to the Replit session store', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'server/replitAuth.ts'), 'utf8');
    expect(source).not.toMatch(/supabaseSsl|openVerifiedPgPool|applySupabaseSsl/);
    expect(source).toMatch(/conString:\s*process\.env\.DATABASE_URL/);
  });
});
