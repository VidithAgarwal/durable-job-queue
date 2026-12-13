import { describe, expect, it } from 'vitest';
import { loadConfig, loadWorkerConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('reads settings from the environment', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://x', PORT: '4000', HOST: '0.0.0.0' });
    expect(config).toEqual({ databaseUrl: 'postgres://x', port: 4000, host: '0.0.0.0' });
  });

  it('uses sensible defaults for PORT and HOST', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://x' });
    expect(config.port).toBe(3000);
    expect(config.host).toBe('127.0.0.1');
  });

  it('fails clearly when DATABASE_URL is missing', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is not set/);
  });

  it.each(['abc', '0', '70000', '3.5'])('rejects invalid PORT "%s"', (port) => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', PORT: port })).toThrow(/PORT must be/);
  });
});

describe('loadWorkerConfig', () => {
  it('defaults the lease to 30 s and reads LEASE_MS', () => {
    expect(loadWorkerConfig({})).toEqual({ leaseMs: 30_000 });
    expect(loadWorkerConfig({ LEASE_MS: '2000' })).toEqual({ leaseMs: 2_000 });
  });

  it.each(['abc', '999', '600001', '1500.5'])('rejects invalid LEASE_MS "%s"', (value) => {
    expect(() => loadWorkerConfig({ LEASE_MS: value })).toThrow(/LEASE_MS must be/);
  });
});
