// The plan's callbacks, generation and photos. Saving (versions, conflicts, retries) is
// in useNinetyDayPlan.test.ts.
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '@/api/errors';

const mockGet = jest.fn();
const mockPatch = jest.fn();
const mockUpload = jest.fn();
const mockRun = jest.fn();
jest.mock('@/api/transform', () => {
  const actual = jest.requireActual('@/api/transform');
  return {
    ...actual,
    transform: {
      get: (...a: unknown[]) => mockGet(...a),
      patch: (...a: unknown[]) => mockPatch(...a),
      uploadPhoto: (...a: unknown[]) => mockUpload(...a),
    },
    runTransformGeneration: (...a: unknown[]) => mockRun(...a),
  };
});
const mockToast = Object.assign(jest.fn(), { error: jest.fn() });
jest.mock('@/lib/toast', () => ({
  get toast() {
    return mockToast;
  },
}));

import { useNinetyDayPlan } from '@/hooks/useNinetyDayPlan';
import type { TransformDoc } from '@/api/transform';

const savedDoc = {
  version: 3,
  ask: 'saved',
  plan: null,
  track_steps: null,
  applied: {},
  act_inputs: {},
  act_counts: {},
  feedback: {},
  photos: {},
  event_name: null,
  event_date: null,
  event_set: false,
  track_done: {},
  track_inputs: {},
  track_sittings: {},
  generating: [],
  areas: [],
  completed_at: null,
} as TransformDoc;
const doc = (fields: Partial<TransformDoc>): TransformDoc => ({
  ...savedDoc,
  ...fields,
});

async function loaded(fetched: TransformDoc = savedDoc) {
  mockGet.mockResolvedValueOnce(fetched);
  const rendered = renderHook(() => useNinetyDayPlan({ childId: 'c1' }));
  await waitFor(() => expect(rendered.result.current.loadingDoc).toBe(false));
  return rendered;
}

/** Past the save debounce, with the save's promises run out. */
async function settle(ms = 1000) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

/** The body of the last save. */
const lastPatch = () =>
  mockPatch.mock.calls.at(-1)?.[2] as Record<string, unknown>;

const mockFetch = jest.fn();

let errors: jest.SpyInstance;
beforeEach(() => {
  jest.useFakeTimers();
  mockGet.mockReset();
  mockPatch.mockReset().mockResolvedValue(doc({ version: 4 }));
  mockUpload.mockReset();
  mockRun.mockReset().mockResolvedValue('completed');
  mockToast.mockClear();
  mockToast.error.mockClear();
  mockFetch.mockReset();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  // Failures here are on purpose; each is checked through its toast.
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  errors.mockRestore();
});

describe('useNinetyDayPlan: loading', () => {
  it('fills local state from the saved plan, dropping feedback tags it does not know', async () => {
    const { result } = await loaded(
      doc({
        ask: null as unknown as string,
        feedback: {
          a1: { tag: 'Too hard', note: 'hm' },
          a2: { tag: 'made up' },
          a3: 'not an object',
        } as unknown as TransformDoc['feedback'],
        photos: { f: [{ key: 'k1', url: 'https://s3.test/k1' }], empty: [] },
        event_name: 'Recital',
        event_date: '2027-03-01',
        event_set: true,
        track_done: { '0': true },
      }),
    );
    expect(result.current.ask).toBe('');
    expect(result.current.fb).toEqual({
      a1: { tag: 'Too hard', note: 'hm' },
      a2: { tag: null, note: undefined },
    });
    expect(result.current.photoFiles).toEqual({
      f: [{ key: 'k1', url: 'https://s3.test/k1' }],
    });
    expect(result.current.evName).toBe('Recital');
    expect(result.current.evSet).toBe(true);
    expect(result.current.trDone).toEqual({ '0': true });
  });

  it('joins generations already running on another device', async () => {
    mockGet.mockResolvedValue(doc({ plan: {} as TransformDoc['plan'] }));
    await loaded(doc({ generating: ['plan', 'event_tracker'] }));
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(2));
    expect(mockRun.mock.calls.map(c => c[1]).sort()).toEqual([
      'event_tracker',
      'plan',
    ]);
  });

  it('does nothing without a child', () => {
    renderHook(() => useNinetyDayPlan({ childId: undefined }));
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('useNinetyDayPlan: local edits', () => {
  it('batches a burst of edits into one save', async () => {
    const { result } = await loaded();
    act(() => {
      result.current.setAsk('my ask');
      result.current.toggleApplied('a1');
      result.current.setActField('k', 'v');
      result.current.incCount('c', 2);
      result.current.setTrackField('t', 'x');
      result.current.toggleTrackDone(1);
      result.current.toggleSitting(2);
    });
    await settle();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith('c1', 3, {
      ask: 'my ask',
      applied: { a1: true },
      act_inputs: { k: 'v' },
      act_counts: { c: 2 },
      track_inputs: { t: 'x' },
      track_done: { '1': true },
      track_sittings: { '2': true },
    });
  });

  it('counts down no further than zero', async () => {
    const { result } = await loaded();
    act(() => result.current.incCount('c', 1));
    act(() => result.current.decCount('c', 3));
    expect(result.current.actCt.c).toBe(0);
    act(() => result.current.decCount('new', 1));
    expect(result.current.actCt.new).toBe(0);
  });

  it('toggles track steps, sittings and applied back off', async () => {
    const { result } = await loaded();
    act(() => {
      result.current.toggleTrackDone(1);
      result.current.toggleSitting(2);
      result.current.toggleApplied('a1');
    });
    act(() => {
      result.current.toggleTrackDone(1);
      result.current.toggleSitting(2);
      result.current.toggleApplied('a1');
    });
    expect(result.current.trDone).toEqual({});
    expect(result.current.trSit).toEqual({});
    expect(result.current.applied).toEqual({ a1: false });
  });

  it('opens one activity at a time, and closes it on a second tap', async () => {
    const { result } = await loaded();
    act(() => result.current.toggleActOpen('a1'));
    expect(result.current.actOpen).toBe('a1');
    act(() => result.current.toggleActOpen('a2'));
    expect(result.current.actOpen).toBe('a2');
    act(() => result.current.toggleActOpen('a2'));
    expect(result.current.actOpen).toBeNull();
  });

  it('keeps plain UI state without saving it', async () => {
    const { result } = await loaded();
    act(() => {
      result.current.setMonthIdx(2);
      result.current.setTrStep(4);
      result.current.setEvName('Show');
      result.current.setEvDate('2027-01-01');
    });
    await settle();
    expect(result.current.monthIdx).toBe(2);
    expect(result.current.trStep).toBe(4);
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it('a feedback tag toggles, and a note is sent only when it has text', async () => {
    const { result } = await loaded();
    act(() => result.current.setFeedbackTag('a1', 'Too easy'));
    expect(result.current.fb.a1?.tag).toBe('Too easy');
    act(() => result.current.setFeedbackTag('a1', 'Too easy'));
    expect(result.current.fb.a1?.tag).toBeNull();

    act(() => result.current.setFeedbackDraft('a1', '   '));
    act(() => result.current.sendFeedbackNote('a1'));
    expect(result.current.fb.a1?.note).toBeUndefined();
    act(() => result.current.sendFeedbackNote('none-yet'));
    expect(result.current.fb['none-yet']).toBeUndefined();

    act(() => result.current.setFeedbackDraft('a1', '  loved it '));
    act(() => result.current.sendFeedbackNote('a1'));
    expect(result.current.fb.a1?.note).toBe('loved it');
    expect(result.current.fbDraft.a1).toBe('');
    await settle();
    expect(lastPatch().feedback).toEqual({
      a1: { tag: null, note: 'loved it' },
    });
  });

  it('saves what is pending when the flow goes away', async () => {
    const { result, unmount } = await loaded();
    act(() => result.current.toggleApplied('a1'));
    unmount();
    await act(async () => {});
    expect(mockPatch).toHaveBeenCalledWith('c1', 3, { applied: { a1: true } });
  });
});

describe('useNinetyDayPlan: the Day-90 event', () => {
  it('needs a name longer than one letter and a date', async () => {
    const { result } = await loaded();
    act(() => {
      result.current.setEvName(' x ');
      result.current.setEvDate('2027-01-01');
    });
    act(() => result.current.saveTarget());
    act(() => {
      result.current.setEvName('Show');
      result.current.setEvDate('');
    });
    act(() => result.current.saveTarget());
    expect(result.current.evSet).toBe(false);
  });

  it('saves the event, and editing it unsets it', async () => {
    const { result } = await loaded();
    act(() => {
      result.current.setEvName('  Show ');
      result.current.setEvDate('2027-01-01');
    });
    act(() => result.current.saveTarget());
    expect(result.current.evSet).toBe(true);
    await settle();
    expect(lastPatch()).toEqual({
      event_name: 'Show',
      event_date: '2027-01-01',
      event_set: true,
    });
    act(() => result.current.editTarget());
    expect(result.current.evSet).toBe(false);
    await settle();
    expect(lastPatch()).toEqual({ event_set: false });
  });

  it('a new event clears a tracker written for the old one', async () => {
    const { result } = await loaded(
      doc({
        event_name: 'Show',
        event_date: '2027-01-01',
        track_steps: [] as unknown as TransformDoc['track_steps'],
      }),
    );
    expect(result.current.hasTrackSteps).toBe(true);
    act(() => result.current.setEvDate('2027-02-02'));
    act(() => result.current.saveTarget());
    expect(result.current.hasTrackSteps).toBe(false);
    await settle();
    expect(lastPatch()).toEqual(
      expect.objectContaining({ clear_track_steps: true }),
    );
  });

  it('the same event keeps its tracker', async () => {
    const { result } = await loaded(
      doc({
        event_name: 'Show',
        event_date: '2027-01-01',
        track_steps: [] as unknown as TransformDoc['track_steps'],
      }),
    );
    act(() => result.current.saveTarget());
    expect(result.current.hasTrackSteps).toBe(true);
    await settle();
    expect(lastPatch().clear_track_steps).toBeUndefined();
  });
});

describe('useNinetyDayPlan: generation', () => {
  it('saves the ask first, then builds the plan and reads it back', async () => {
    const { result } = await loaded();
    mockGet.mockResolvedValueOnce(doc({ plan: {} as TransformDoc['plan'] }));
    act(() => result.current.generatePlan('focus on reading'));
    expect(result.current.isGeneratingPlan).toBe(true);
    await waitFor(() => expect(result.current.hasPlan).toBe(true));
    expect(mockPatch).toHaveBeenCalledWith('c1', 3, {
      ask: 'focus on reading',
    });
    expect(mockRun).toHaveBeenCalledWith('c1', 'plan', expect.anything());
    expect(result.current.isGeneratingPlan).toBe(false);
    expect(result.current.planFailed).toBe(false);
  });

  it('builds the tracker', async () => {
    const { result } = await loaded();
    mockGet.mockResolvedValueOnce(
      doc({ track_steps: [] as unknown as TransformDoc['track_steps'] }),
    );
    act(() => result.current.generateTrackSteps());
    expect(result.current.isGeneratingTrackSteps).toBe(true);
    await waitFor(() => expect(result.current.hasTrackSteps).toBe(true));
    expect(mockRun).toHaveBeenCalledWith(
      'c1',
      'event_tracker',
      expect.anything(),
    );
  });

  it('fails when the job fails', async () => {
    mockRun.mockResolvedValue('failed');
    const { result } = await loaded();
    act(() => result.current.generateTrackSteps());
    await waitFor(() => expect(result.current.trackerFailed).toBe(true));
  });

  it("doesn't start when the pending save fails", async () => {
    const { result } = await loaded();
    mockPatch.mockRejectedValueOnce(new ApiError(503, 'down'));
    act(() => result.current.generatePlan('x'));
    await waitFor(() => expect(result.current.planFailed).toBe(true));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('toasts a generation error', async () => {
    mockRun.mockRejectedValue(
      new ApiError(429, { code: 'llm_limit', msg: 'limit' }),
    );
    const { result } = await loaded();
    act(() => result.current.generateTrackSteps());
    await waitFor(() => expect(result.current.trackerFailed).toBe(true));
    expect(mockToast.error).toHaveBeenCalledTimes(1);
  });

  it('leaves an aborted generation alone', async () => {
    mockRun.mockRejectedValue(
      Object.assign(new Error('x'), { name: 'AbortError' }),
    );
    const { result } = await loaded();
    act(() => result.current.generateTrackSteps());
    await act(async () => {});
    expect(result.current.isGeneratingTrackSteps).toBe(true);
    expect(mockToast.error).not.toHaveBeenCalled();
  });
});

describe('useNinetyDayPlan: refused saves', () => {
  it('a save refused as it is shows the saved plan again', async () => {
    const { result } = await loaded();
    mockPatch.mockRejectedValueOnce(
      new ApiError(422, { code: 'plan_too_large' }),
    );
    mockGet.mockResolvedValueOnce(doc({ version: 4, ask: 'on the server' }));
    act(() => result.current.setAsk('far too long'));
    await settle();
    await waitFor(() => expect(result.current.ask).toBe('on the server'));
    expect(mockToast.error).toHaveBeenCalledWith(
      'That’s too much to save. Please shorten your notes.',
    );
    // Not retried: it would be refused the same way.
    await settle(60_000);
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it('a conflict whose reload fails is kept and tried again', async () => {
    const { result } = await loaded();
    mockPatch
      .mockRejectedValueOnce(new ApiError(409, { code: 'plan_changed' }))
      .mockResolvedValueOnce(doc({ version: 4 }));
    mockGet.mockRejectedValueOnce(new Error('offline'));
    act(() => result.current.toggleApplied('a1'));
    await settle();
    expect(mockToast.error).toHaveBeenCalledTimes(1);
    await settle(2500);
    expect(mockPatch).toHaveBeenCalledTimes(2);
    expect(mockPatch).toHaveBeenLastCalledWith('c1', 3, {
      applied: { a1: true },
    });
  });
});

describe('useNinetyDayPlan: photos', () => {
  const blob = (size: number) => ({ size });

  it('ignores an empty pick', async () => {
    const { result } = await loaded();
    act(() => result.current.addPhotos('f', null));
    act(() => result.current.addPhotos('f', []));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a file that is not an image', async () => {
    const { result } = await loaded();
    act(() =>
      result.current.addPhotos('f', [
        { uri: 'file://a.pdf', mimeType: 'application/pdf' },
      ]),
    );
    expect(mockToast.error).toHaveBeenCalledWith(
      'That file doesn’t look like a photo. Try a JPEG, PNG, WEBP or GIF.',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shows a preview, uploads, swaps in the stored photo and saves its key', async () => {
    const { result } = await loaded();
    mockFetch.mockResolvedValue({ blob: () => Promise.resolve(blob(1000)) });
    mockUpload.mockResolvedValue({ key: 'k9', url: 'https://s3.test/k9' });
    act(() =>
      result.current.addPhotos('f', [{ uri: 'file://a.jpg', mimeType: null }]),
    );
    expect(result.current.photoFiles.f).toEqual([{ url: 'file://a.jpg' }]);
    await waitFor(() =>
      expect(result.current.photoFiles.f).toEqual([
        { key: 'k9', url: 'https://s3.test/k9' },
      ]),
    );
    expect(mockUpload).toHaveBeenCalledWith(
      'c1',
      'f',
      expect.anything(),
      'image/jpeg',
    );
    await settle();
    expect(lastPatch()).toEqual({ photos: { f: ['k9'] } });

    act(() => result.current.removePhoto('f', 0));
    await settle();
    expect(lastPatch()).toEqual({ photos: { f: [] } });
  });

  it('refuses a photo over 5 MB before uploading, and drops its preview', async () => {
    const { result } = await loaded();
    mockFetch.mockResolvedValue({
      blob: () => Promise.resolve(blob(6 * 1024 * 1024)),
    });
    act(() =>
      result.current.addPhotos('f', [
        { uri: 'file://big.png', mimeType: 'image/png' },
      ]),
    );
    await waitFor(() => expect(result.current.photoFiles.f).toEqual([]));
    expect(mockToast.error).toHaveBeenCalledWith(
      'That photo is over 5 MB. Please pick a smaller one.',
    );
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('says so when the server refuses the format', async () => {
    const { result } = await loaded();
    mockFetch.mockResolvedValue({ blob: () => Promise.resolve(blob(1000)) });
    mockUpload.mockRejectedValue(new ApiError(415, 'Unsupported'));
    act(() =>
      result.current.addPhotos('f', [
        { uri: 'file://a.gif', mimeType: 'image/gif' },
      ]),
    );
    await waitFor(() => expect(result.current.photoFiles.f).toEqual([]));
    expect(mockToast.error).toHaveBeenCalledWith(
      'That photo format isn’t supported. Try a JPEG, PNG, WEBP or GIF instead.',
    );
  });
});
