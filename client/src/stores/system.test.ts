import { describe, it, expect, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSystemStore } from './system';
import { fetchApi } from '../utils/api';

vi.mock('../utils/api', () => ({ fetchApi: vi.fn() }));

describe('package job tracking', () => {
  it('stops polling an interrupted install, keeps its log and clears the error on retry', async () => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    const system = useSystemStore();
    vi.mocked(fetchApi)
      .mockResolvedValueOnce({ jobId: 'test' })
      .mockResolvedValueOnce({
        status: 'interrupted',
        error: 'Server restarted',
        log: ['Downloading'],
      })
      .mockResolvedValue({ installed: true });
    try {
      const result = system.installPackage('snapclient').catch((err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(2100);
      expect(system.loading).toBe(false);
      expect(await result).toBe('Server restarted');
      expect(system.jobLog).toEqual(['Downloading']);
      await system.installPackage('snapclient');
      expect(system.error).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});
