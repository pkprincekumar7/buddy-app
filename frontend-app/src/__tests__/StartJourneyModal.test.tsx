import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { NinetyDayPlan } from '@/hooks/useNinetyDayPlan';

let mockProgress: NinetyDayPlan;
jest.mock('@/hooks/useNinetyDayPlan', () => ({
  useNinetyDayPlan: () => mockProgress,
}));

import StartJourneyModal from '@/components/lifepathway/StartJourneyModal';

/** A fresh object each time, as the hook returns one per render. */
function progress(fields: Partial<NinetyDayPlan> = {}): NinetyDayPlan {
  const fn = () => jest.fn();
  return {
    doc: null,
    loadingDoc: false,
    loadFailed: false,
    reload: fn(),
    hasPlan: false,
    hasTrackSteps: false,
    isGeneratingPlan: false,
    isGeneratingTrackSteps: false,
    trackerFailed: false,
    generatePlan: fn(),
    generateTrackSteps: fn(),
    ask: '',
    setAsk: fn(),
    applied: {},
    actOpen: null,
    actIn: {},
    actCt: {},
    fb: {},
    fbDraft: {},
    photoFiles: {},
    monthIdx: 0,
    evName: '',
    evDate: '',
    evSet: false,
    trDone: {},
    trStep: null,
    trIn: {},
    trSit: {},
    setEvName: fn(),
    setEvDate: fn(),
    saveTarget: fn(),
    editTarget: fn(),
    setMonthIdx: fn(),
    toggleActOpen: fn(),
    setActField: fn(),
    incCount: fn(),
    decCount: fn(),
    setFeedbackTag: fn(),
    setFeedbackDraft: fn(),
    sendFeedbackNote: fn(),
    toggleApplied: fn(),
    addPhotos: fn(),
    removePhoto: fn(),
    setTrStep: fn(),
    toggleTrackDone: fn(),
    setTrackField: fn(),
    toggleSitting: fn(),
    ...fields,
  } as unknown as NinetyDayPlan;
}

function setup(fields: Partial<NinetyDayPlan> = {}) {
  mockProgress = progress(fields);
  const onClose = jest.fn();
  const element = (open = true) => (
    <StartJourneyModal
      open={open}
      onClose={onClose}
      childName="Arjun"
      childGender="Male"
      childId="c1"
    />
  );
  const utils = render(element());
  /** Re-renders with the hook returning `next`. */
  const update = (next: Partial<NinetyDayPlan>, open = true) => {
    mockProgress = progress({ ...fields, ...next });
    utils.rerender(element(open));
  };
  return { ...utils, onClose, update };
}

const stepLabel = () =>
  screen.getAllByRole('header')[0]!.props.children as string;
const press = (label: string) => fireEvent.press(screen.getByLabelText(label));

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('StartJourneyModal', () => {
  it('asks about the child first, and Continue waits for an answer', () => {
    setup();
    expect(stepLabel()).toBe('Step 1 of 3 · About Arjun');
    press('Continue');
    expect(stepLabel()).toBe('Step 1 of 3 · About Arjun');
  });

  it('adds and removes interest chips from the ask', () => {
    const { update } = setup();
    press('Drawing');
    expect(mockProgress.setAsk).toHaveBeenLastCalledWith('Drawing');

    update({ ask: 'Drawing,  ' });
    press('Music');
    expect(mockProgress.setAsk).toHaveBeenLastCalledWith('Drawing, Music');

    update({ ask: 'Drawing, Music, Space' });
    press('Music');
    expect(mockProgress.setAsk).toHaveBeenLastCalledWith('Drawing, Space');

    update({ ask: 'Drawing, Music' });
    press('Music');
    expect(mockProgress.setAsk).toHaveBeenLastCalledWith('Drawing');
    press('Drawing');
    expect(mockProgress.setAsk).toHaveBeenLastCalledWith('Music');

    fireEvent.changeText(
      screen.getByLabelText('What he is interested in, in his own words'),
      'robots',
    );
    expect(mockProgress.setAsk).toHaveBeenLastCalledWith('robots');
  });

  it('goes from the ask through the plan to checkout, and pays by card', async () => {
    const { update } = setup({ ask: 'Drawing' });
    expect(screen.getByText('That’s enough to build month one.')).toBeTruthy();
    press('Continue');
    expect(stepLabel()).toBe('Step 2 of 3 · Your plan');
    press('Continue');
    expect(stepLabel()).toBe('Step 3 of 3 · Secure checkout');

    fireEvent.changeText(
      screen.getByLabelText('Card number'),
      '4242 4242x4242424299999',
    );
    expect(screen.getByLabelText('Card number').props.value).toBe(
      '4242 4242 4242 4242',
    );
    fireEvent.changeText(screen.getByLabelText('Expiry'), '1229');
    expect(screen.getByLabelText('Expiry').props.value).toBe('12 / 29');
    fireEvent.changeText(screen.getByLabelText('Expiry'), '1');
    expect(screen.getByLabelText('Expiry').props.value).toBe('1');
    fireEvent.changeText(screen.getByLabelText('CVC'), '123');
    fireEvent.changeText(screen.getByLabelText('Email'), 'a@test');
    fireEvent.changeText(screen.getByLabelText('Name on card'), 'P K');
    fireEvent.changeText(screen.getByLabelText('Postal code'), '560001');

    press('Start free month');
    expect(mockProgress.generatePlan).toHaveBeenCalledWith('Drawing');
    expect(screen.getByLabelText('Confirming…')).toBeTruthy();
    // A second tap while confirming does nothing.
    press('Confirming…');
    expect(mockProgress.generatePlan).toHaveBeenCalledTimes(1);

    update({ ask: 'Drawing', isGeneratingPlan: true });
    await act(async () => {
      jest.advanceTimersByTime(1200);
    });
    expect(stepLabel()).toBe('Subscription active');
    expect(screen.getByText('Card •••• 4242')).toBeTruthy();

    // The plan lands: the bar fills, then the dashboard opens.
    update({ ask: 'Drawing', isGeneratingPlan: false });
    await act(async () => {
      jest.advanceTimersByTime(600);
    });
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
  });

  it('pays with an express method and gives up waiting after 12 s', async () => {
    const { update } = setup({ ask: 'Drawing' });
    press('Continue');
    press('Continue');
    press('Apple Pay');
    update({ ask: 'Drawing', isGeneratingPlan: true });
    await act(async () => {
      jest.advanceTimersByTime(1200);
    });
    expect(screen.getByText('Apple Pay')).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(12_000);
    });
    await act(async () => {
      jest.advanceTimersByTime(600);
    });
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
  });

  it('the dashboard can be opened as soon as the bar is full', async () => {
    setup({ ask: 'Drawing' });
    press('Continue');
    press('Continue');
    press('Link');
    await act(async () => {
      jest.advanceTimersByTime(1200);
    });
    press('Open his dashboard');
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
  });

  it('back from checkout goes to the plan', () => {
    setup({ ask: 'Drawing' });
    press('Continue');
    press('Continue');
    press('Back');
    expect(stepLabel()).toBe('Step 2 of 3 · Your plan');
  });

  it('a child with a plan opens on the dashboard, and on to the tracker and back', () => {
    setup({
      hasPlan: true,
      evSet: true,
      evName: 'Recital',
      evDate: '2030-01-01',
    });
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
    press('Track it step by step');
    expect(screen.getByLabelText('Back to the ninety days')).toBeTruthy();
    press('Back to the ninety days');
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
  });

  it('builds the tracker once a target is set, and not again', () => {
    const { update } = setup({ hasPlan: true, evSet: true });
    expect(mockProgress.generateTrackSteps).toHaveBeenCalledTimes(1);
    update({ hasPlan: true, evSet: true, isGeneratingTrackSteps: true });
    expect(mockProgress.generateTrackSteps).not.toHaveBeenCalled();
    update({ hasPlan: true, evSet: true, trackerFailed: true });
    expect(mockProgress.generateTrackSteps).not.toHaveBeenCalled();
  });

  it('shows no step while the saved plan loads, then decides it', () => {
    const { update } = setup({ loadingDoc: true });
    expect(screen.queryByLabelText('Continue')).toBeNull();
    update({ loadingDoc: false, hasPlan: true });
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
  });

  it('offers to try again when the saved plan failed to load', () => {
    setup({ loadFailed: true });
    expect(screen.queryByLabelText('Continue')).toBeNull();
    press('Try again');
    expect(mockProgress.reload).toHaveBeenCalled();
  });

  it('starts over each time it opens', () => {
    const { update } = setup({ ask: 'Drawing' });
    press('Continue');
    update({ ask: 'Drawing' }, false);
    update({ ask: 'Drawing' }, true);
    expect(stepLabel()).toBe('Step 1 of 3 · About Arjun');
  });

  it('closes from the button or the backdrop', () => {
    const { onClose } = setup();
    press('Close');
    // The card is accessibilityViewIsModal, which hides the backdrop from screen readers.
    fireEvent.press(
      screen.getByLabelText('Close dialog', { includeHiddenElements: true }),
    );
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
