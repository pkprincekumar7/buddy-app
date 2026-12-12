import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '@/api/errors';

const mockList = jest.fn();
const mockRun = jest.fn();
jest.mock('@/api/grow', () => ({
  ...jest.requireActual<object>('@/api/grow'),
  grow: { list: (...a: unknown[]) => mockList(...a) },
  runGrowGeneration: (...a: unknown[]) => mockRun(...a),
}));
const mockToastError = jest.fn();
jest.mock('@/lib/toast', () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a) },
}));

import { useGrowthAreaQuestions } from '@/hooks/useGrowthAreaQuestions';
import { GROWTH_AREAS, type GrowthArea } from '@/lib/growthAreaData';
import type { GrowthAreaDoc } from '@/api/grow';

const [A, B] = GROWTH_AREAS as [GrowthArea, GrowthArea];

const fiveQuestions = (tag: string) => ({
  questions: Array.from({ length: 5 }, (_, i) => ({
    question: `${tag} question ${i + 1}`,
    hint: `hint ${i + 1}`,
  })),
});
const doc = (areaId: string, parentQuestions: unknown) =>
  ({
    area_id: areaId,
    parent_questions: parentQuestions,
  } as unknown as GrowthAreaDoc);

/** A generation the test settles by hand. */
function deferred() {
  let resolve: (v: 'completed' | 'failed') => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<'completed' | 'failed'>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Props {
  area: GrowthArea | null;
  areas: GrowthAreaDoc[];
  enabled: boolean;
  childId?: string;
}

function setup(initial: Partial<Props> = {}) {
  const props: Props = {
    area: A,
    areas: [],
    enabled: true,
    childId: 'c1',
    ...initial,
  };
  return renderHook(
    (p: Props) =>
      useGrowthAreaQuestions({
        childId: p.childId,
        areas: p.areas,
        area: p.area,
        enabled: p.enabled,
      }),
    { initialProps: props },
  );
}

beforeEach(() => {
  mockList.mockReset().mockResolvedValue([]);
  mockRun.mockReset();
  mockToastError.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useGrowthAreaQuestions', () => {
  it('is idle with no area open', () => {
    const { result } = setup({ area: null });
    expect(result.current.questions).toBeNull();
    expect(result.current.parent.status).toBe('idle');
  });

  it('uses questions already stored on the area, without generating', () => {
    const { result } = setup({ areas: [doc(A.id, fiveQuestions('stored'))] });
    expect(result.current.parent.status).toBe('ready');
    expect(result.current.questions?.[0]?.question).toBe('stored question 1');
    act(() => result.current.ensureParent(A));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('ignores a stored set that is incomplete', () => {
    const { result } = setup({
      areas: [doc(A.id, { questions: [{ question: 'only one' }] })],
    });
    expect(result.current.parent.status).toBe('idle');
  });

  it('does nothing while disabled or without a child', () => {
    const disabled = setup({ enabled: false });
    act(() => disabled.result.current.ensureParent(A));
    const noChild = setup({ childId: undefined });
    act(() => noChild.result.current.ensureParent(A));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('generates, shows progress, then reads the questions back', async () => {
    jest.useFakeTimers();
    const job = deferred();
    mockRun.mockReturnValue(job.promise);
    mockList.mockResolvedValue([doc(A.id, fiveQuestions('fresh'))]);
    const { result } = setup();

    act(() => result.current.ensureParent(A));
    expect(mockRun).toHaveBeenCalledWith(
      'c1',
      A.id,
      'parent_questions',
      expect.objectContaining({ areaName: A.name }),
    );
    expect(result.current.parent.status).toBe('loading');
    expect(result.current.parent.progressMessage).toBe('');

    act(() => {
      jest.advanceTimersByTime(4000);
    });
    expect(result.current.parent.progressMessage).toBe(
      'Reading your child’s profile…',
    );

    // Asking again for the area already generating is a no-op.
    act(() => result.current.ensureParent(A));
    expect(mockRun).toHaveBeenCalledTimes(1);

    await act(async () => {
      job.resolve('completed');
    });
    expect(mockList).toHaveBeenCalledWith('c1');
    expect(result.current.parent.status).toBe('ready');
    expect(result.current.questions).toHaveLength(5);
    expect(result.current.parent.progressMessage).toBe('');
  });

  it('fails an unusable result, then retry runs it again', async () => {
    mockRun.mockResolvedValue('completed');
    mockList.mockResolvedValueOnce([doc(A.id, { questions: [] })]);
    const { result } = setup();

    await act(async () => result.current.ensureParent(A));
    expect(result.current.parent.status).toBe('error');

    // A failed area is not retried by ensureParent, only by retry().
    await act(async () => result.current.ensureParent(A));
    expect(mockRun).toHaveBeenCalledTimes(1);

    mockList.mockResolvedValueOnce([doc(A.id, fiveQuestions('second'))]);
    await act(async () => result.current.parent.retry());
    expect(mockRun).toHaveBeenCalledTimes(2);
    expect(result.current.parent.status).toBe('ready');
  });

  it('fails when the job fails', async () => {
    mockRun.mockResolvedValue('failed');
    const { result } = setup();
    await act(async () => result.current.ensureParent(A));
    expect(result.current.parent.status).toBe('error');
    expect(mockList).not.toHaveBeenCalled();
  });

  it('fails when the questions cannot be read back', async () => {
    mockRun.mockResolvedValue('completed');
    mockList.mockRejectedValue(new Error('offline'));
    const { result } = setup();
    await act(async () => result.current.ensureParent(A));
    expect(result.current.parent.status).toBe('error');
  });

  it('toasts the hourly limit and fails the area', async () => {
    mockRun.mockRejectedValue(
      new ApiError(429, { code: 'llm_limit', msg: 'limit' }),
    );
    const { result } = setup();
    await act(async () => result.current.ensureParent(A));
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(result.current.parent.status).toBe('error');
  });

  it("doesn't toast other errors", async () => {
    mockRun.mockRejectedValue(new Error('boom'));
    const { result } = setup();
    await act(async () => result.current.ensureParent(A));
    expect(mockToastError).not.toHaveBeenCalled();
    expect(result.current.parent.status).toBe('error');
  });

  it('leaves an aborted generation alone', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    mockRun.mockRejectedValue(abort);
    const { result } = setup();
    await act(async () => result.current.ensureParent(A));
    expect(result.current.parent.status).toBe('loading');
  });

  it('queues a second area behind the first and starts it when the first settles', async () => {
    const first = deferred();
    const second = deferred();
    mockRun
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    mockList.mockResolvedValue([
      doc(A.id, fiveQuestions('a')),
      doc(B.id, fiveQuestions('b')),
    ]);
    const { result, rerender } = setup();

    act(() => result.current.ensureParent(A));
    rerender({ area: B, areas: [], enabled: true, childId: 'c1' });
    act(() => result.current.ensureParent(B));
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(result.current.parent.status).toBe('loading');
    // A queued area has no elapsed time of its own.
    expect(result.current.parent.progressMessage).toBe('');

    await act(async () => {
      first.resolve('completed');
    });
    expect(mockRun).toHaveBeenCalledTimes(2);
    expect(mockRun.mock.calls[1]?.[1]).toBe(B.id);

    await act(async () => {
      second.resolve('completed');
    });
    await waitFor(() => expect(result.current.parent.status).toBe('ready'));
    expect(result.current.questions?.[0]?.question).toBe('b question 1');
  });

  it("retry does nothing for an area it didn't run", async () => {
    const { result } = setup({ area: B });
    act(() => result.current.parent.retry());
    expect(mockRun).not.toHaveBeenCalled();
  });
});
