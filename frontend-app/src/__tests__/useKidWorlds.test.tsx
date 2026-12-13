import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mockGet = jest.fn();
const mockAddRun = jest.fn();
jest.mock('@/api/kidWorlds', () => ({
  kidWorlds: {
    get: (...a: unknown[]) => mockGet(...a),
    addRun: (...a: unknown[]) => mockAddRun(...a),
  },
}));
const mockToastError = jest.fn();
jest.mock('@/lib/toast', () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a) },
}));

import { useKidWorlds } from '@/hooks/useKidWorlds';

const WORLDS = { worlds: [], bands: [], runs: [] };

function setup(...args: [childId?: string]) {
  const childId = args.length ? args[0] : 'c1';
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useKidWorlds(childId), { wrapper });
}

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue(WORLDS);
  mockAddRun.mockReset();
  mockToastError.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('useKidWorlds', () => {
  it("loads the child's worlds", async () => {
    const { result } = setup();
    expect(result.current.worlds).toBeNull();
    await waitFor(() => expect(result.current.worlds).toEqual(WORLDS));
    expect(mockGet).toHaveBeenCalledWith('c1');
  });

  it('asks for nothing without a child, and saves nothing', async () => {
    const { result } = setup(undefined);
    let saved: unknown = 'unset';
    await act(async () => {
      saved = await result.current.addRun(0, [1]);
    });
    expect(saved).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockAddRun).not.toHaveBeenCalled();
  });

  it("saves a finished world and keeps the server's answer", async () => {
    const next = { ...WORLDS, runs: [{ total: 80, scores: [80], at: 'now' }] };
    mockAddRun.mockResolvedValue(next);
    const { result } = setup();
    await waitFor(() => expect(result.current.worlds).toEqual(WORLDS));
    let saved: unknown;
    await act(async () => {
      saved = await result.current.addRun(2, [80, 90]);
    });
    expect(mockAddRun).toHaveBeenCalledWith('c1', 2, [80, 90]);
    expect(saved).toEqual(next);
    expect(result.current.worlds).toEqual(next);
    expect(result.current.saving).toBe(false);
  });

  it('says so when the save fails', async () => {
    mockAddRun.mockRejectedValue(new Error('offline'));
    const { result } = setup();
    let saved: unknown = 'unset';
    await act(async () => {
      saved = await result.current.addRun(0, [1]);
    });
    expect(saved).toBeNull();
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(result.current.saving).toBe(false);
  });
});
