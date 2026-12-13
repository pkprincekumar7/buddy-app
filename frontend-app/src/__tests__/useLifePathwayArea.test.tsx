import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from '@/api/errors';

const mockGet = jest.fn();
const mockRun = jest.fn();
jest.mock('@/api/transform', () => ({
  ...jest.requireActual<object>('@/api/transform'),
  transform: { get: (...a: unknown[]) => mockGet(...a) },
  runTransformGeneration: (...a: unknown[]) => mockRun(...a),
}));
const mockToastError = jest.fn();
jest.mock('@/lib/toast', () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a) },
}));

import { useLifePathwayArea } from '@/hooks/useLifePathwayArea';
import { GROWTH_AREAS, type GrowthArea } from '@/lib/growthAreaData';
import { MILESTONE_SLOTS } from '@/lib/lifePathwayData';
import type { TransformArea } from '@/api/transform';

const [A, B] = GROWTH_AREAS as [GrowthArea, GrowthArea];
const AGES = [6, 7, 8, 10, 13, 15] as const;

const milestone = (title: string) => ({
  title,
  guided: 'guided path',
  power: 'what superpower does',
  drift: 'routine path',
});
/** Every slot filled, titled after the tag. */
const milestones = (tag: string) =>
  Object.fromEntries(MILESTONE_SLOTS.map(s => [s, milestone(`${tag} ${s}`)]));
const area = (areaId: string, ms: unknown) =>
  ({
    area_id: areaId,
    life_pathway_milestones: ms,
  } as unknown as TransformArea);

/** Lets a generation that settles at once run its course inside act. */
const flush = () => act(async () => {});

function deferred() {
  let resolve: (v: 'completed' | 'failed') => void = () => {};
  const promise = new Promise<'completed' | 'failed'>(res => (resolve = res));
  return { promise, resolve };
}

interface Props {
  area: GrowthArea | null;
  areas: TransformArea[];
  enabled: boolean;
  childId?: string;
}

function setup(initial: Partial<Props> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const props: Props = {
    area: A,
    areas: [],
    enabled: true,
    childId: 'c1',
    ...initial,
  };
  const rendered = renderHook(
    (p: Props) =>
      useLifePathwayArea({
        childId: p.childId,
        area: p.area,
        areas: p.areas,
        ages: AGES,
        enabled: p.enabled,
      }),
    { initialProps: props, wrapper },
  );
  return { ...rendered, invalidate };
}

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue({ areas: [] });
  mockRun.mockReset();
  mockToastError.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useLifePathwayArea', () => {
  it('is unavailable with no area selected', () => {
    const { result } = setup({ area: null });
    expect(result.current.status).toBe('unavailable');
    expect(result.current.generated).toBeNull();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('uses milestones already stored on the area, without generating', () => {
    const { result } = setup({ areas: [area(A.id, milestones('stored'))] });
    expect(result.current.status).toBe('ready');
    expect(result.current.generated).toHaveLength(MILESTONE_SLOTS.length);
    expect(result.current.generated?.[0]?.title).toBe('stored y1');
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('reads the legacy shape keyed by age', () => {
    const legacy = { milestones: [{ age: '8', ...milestone('at eight') }] };
    const { result } = setup({ areas: [area(A.id, legacy)] });
    expect(result.current.status).toBe('ready');
    expect(result.current.generated?.[2]?.title).toBe('at eight');
    expect(result.current.generated?.[0]).toBeNull();
  });

  it('waits while disabled', () => {
    const { result } = setup({ enabled: false });
    expect(mockRun).not.toHaveBeenCalled();
    expect(result.current.status).toBe('loading');
  });

  it('generates, shows progress, then reads the milestones back and refreshes the page data', async () => {
    jest.useFakeTimers();
    const job = deferred();
    mockRun.mockReturnValue(job.promise);
    mockGet.mockResolvedValue({ areas: [area(A.id, milestones('fresh'))] });
    const { result, invalidate } = setup();

    expect(mockRun).toHaveBeenCalledWith(
      'c1',
      'life_pathway',
      expect.objectContaining({ areaId: A.id }),
    );
    expect(result.current.status).toBe('loading');
    act(() => {
      jest.advanceTimersByTime(4000);
    });
    expect(result.current.progressMessage).toBe(
      'Mapping a personalised journey…',
    );

    await act(async () => {
      job.resolve('completed');
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['lifePathwayData', 'c1'],
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.generated?.[0]?.title).toBe('fresh y1');
    expect(result.current.progressMessage).toBe('');
  });

  it('falls back when the result is unusable, and does not try that area again', async () => {
    mockRun.mockResolvedValue('completed');
    mockGet.mockResolvedValue({ areas: [area(A.id, {})] });
    const { result, rerender } = setup();
    await flush();
    expect(result.current.status).toBe('unavailable');

    rerender({ area: A, areas: [], enabled: true, childId: 'c1' });
    expect(mockRun).toHaveBeenCalledTimes(1);
  });

  it('falls back when the milestones cannot be read back', async () => {
    mockRun.mockResolvedValue('completed');
    mockGet.mockRejectedValue(new Error('offline'));
    const { result } = setup();
    await flush();
    expect(result.current.status).toBe('unavailable');
  });

  it('falls back when the job fails', async () => {
    mockRun.mockResolvedValue('failed');
    const { result } = setup();
    await flush();
    expect(result.current.status).toBe('unavailable');
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('toasts the hourly limit', async () => {
    mockRun.mockRejectedValue(
      new ApiError(429, { code: 'llm_limit', msg: 'limit' }),
    );
    const { result } = setup();
    await flush();
    expect(result.current.status).toBe('unavailable');
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  it("doesn't toast other errors", async () => {
    mockRun.mockRejectedValue(new Error('boom'));
    const { result } = setup();
    await flush();
    expect(result.current.status).toBe('unavailable');
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('leaves an aborted generation alone', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    mockRun.mockRejectedValue(abort);
    const { result } = setup();
    await flush();
    expect(result.current.status).toBe('loading');
  });

  it('runs one area at a time and picks up the selected one when the first settles', async () => {
    const first = deferred();
    const second = deferred();
    mockRun
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    mockGet
      .mockResolvedValueOnce({ areas: [area(A.id, milestones('a'))] })
      .mockResolvedValueOnce({ areas: [area(B.id, milestones('b'))] });
    const { result, rerender } = setup();

    rerender({ area: B, areas: [], enabled: true, childId: 'c1' });
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('loading');
    expect(result.current.progressMessage).toBe('');

    await act(async () => {
      first.resolve('completed');
    });
    expect(mockRun).toHaveBeenCalledTimes(2);
    expect(mockRun.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({ areaId: B.id }),
    );

    await act(async () => {
      second.resolve('completed');
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.generated?.[0]?.title).toBe('b y1');

    // Going back to A shows what it generated, from the hook's own cache.
    rerender({ area: A, areas: [], enabled: true, childId: 'c1' });
    expect(result.current.generated?.[0]?.title).toBe('a y1');
  });
});
