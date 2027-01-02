import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAuthStore } from '../auth';
import { fetchApi } from '../../utils/api';

const answer = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  ));

describe('auth', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.setItem('token', 'old');
  });

  it('keeps the session after a password change by taking the new token', async () => {
    answer(200, { message: 'ok', token: 'new' });
    const store = useAuthStore();
    await store.changePassword('a', 'b');
    expect(store.token).toBe('new');
    expect(localStorage.getItem('token')).toBe('new');
  });

  it('a refused login reports the reason and does not touch the session', async () => {
    answer(401, { error: 'Invalid credentials' });
    await expect(useAuthStore().login('admin', 'nope')).rejects.toThrow('Invalid credentials');
    expect(localStorage.getItem('token')).toBe('old');
  });

  it('any other 401 still ends the session', async () => {
    answer(401, { error: 'x' });
    await expect(fetchApi('/system/info')).rejects.toThrow('Unauthorized');
    expect(localStorage.getItem('token')).toBeNull();
  });

  it('a validation error says what is wrong', async () => {
    answer(400, { error: 'Request validation failed', issues: [{ path: 'port', message: 'port must be 1-65535' }] });
    await expect(fetchApi('/x')).rejects.toThrow('port must be 1-65535');
  });
});
