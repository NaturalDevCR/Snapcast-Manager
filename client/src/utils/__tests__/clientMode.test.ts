import { describe, expect, it } from 'vitest';
import { isClientView, clientModeRedirect } from '../clientMode';

describe('isClientView', () => {
  it('is always true on a client-only install, whatever the route', () => {
    expect(isClientView('client', '/', {})).toBe(true);
    expect(isClientView('client', '/logs', {})).toBe(true);
    expect(isClientView('client', '/security', {})).toBe(true);
  });

  it.each(['server', 'both'] as const)('follows the route in %s mode', (mode) => {
    expect(isClientView(mode, '/', {})).toBe(false);
    expect(isClientView(mode, '/routing', {})).toBe(false);
    expect(isClientView(mode, '/logs', {})).toBe(false);
    expect(isClientView(mode, '/client', {})).toBe(true);
    expect(isClientView(mode, '/logs', { filter: 'snapclient' })).toBe(true);
  });
});

describe('clientModeRedirect', () => {
  it.each(['server', 'both'] as const)('never redirects in %s mode', (mode) => {
    expect(clientModeRedirect(mode, '/', {})).toBeNull();
    expect(clientModeRedirect(mode, '/routing', {})).toBeNull();
    expect(clientModeRedirect(mode, '/logs', {})).toBeNull();
  });

  it('sends server pages to /client on a client-only install', () => {
    for (const path of ['/', '/routing', '/server', '/pipe-sources', '/watchdogs', '/diagnostics', '/tools']) {
      expect(clientModeRedirect('client', path, {})).toBe('/client');
    }
  });

  it('keeps client-mode pages where they are', () => {
    expect(clientModeRedirect('client', '/client', {})).toBeNull();
    expect(clientModeRedirect('client', '/logs', { filter: 'snapclient' })).toBeNull();
    expect(clientModeRedirect('client', '/security', {})).toBeNull();
  });

  it('skips the snapserver onboarding wizard on a client-only install', () => {
    expect(clientModeRedirect('client', '/onboarding', {})).toBe('/client');
    expect(clientModeRedirect('both', '/onboarding', {})).toBeNull();
  });

  it('opens /logs on the snapclient view on a client-only install', () => {
    expect(clientModeRedirect('client', '/logs', {})).toEqual({ path: '/logs', query: { filter: 'snapclient' } });
  });
});
