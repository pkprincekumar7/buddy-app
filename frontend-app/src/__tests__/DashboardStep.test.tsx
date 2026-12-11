import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import DashboardStep from '@/components/lifepathway/DashboardStep';
import {
  INTERESTS,
  buildPlanMonths,
  type Plan,
  type PlanActivity,
} from '@/lib/startJourneyPlans';
import type { NinetyDayPlan } from '@/hooks/useNinetyDayPlan';

const INTEREST = INTERESTS[0]!;

const activity = (n: string, fields: PlanActivity['do']): PlanActivity => ({
  n,
  time: '20 min',
  title: `Activity ${n} for {name}`,
  award: 'Award',
  objective: 'Objective',
  apply: 'Apply it',
  do: fields,
});

// One activity with a field of every kind; the others with a single text field.
const PLAN: Plan = {
  metric: 'Pieces finished',
  goals: ['Goal one', 'Goal two', 'Goal three'],
  acts: [
    activity('1', [
      { k: 'note', kind: 'text', label: 'Note', ph: 'Type a note' },
      { k: 'story', kind: 'area', label: 'Story' },
      { k: 'when', kind: 'date', label: 'When' },
      { k: 'metricBase', kind: 'num', label: 'Start score' },
      { k: 'reps', kind: 'count', label: 'Sessions', target: 3, stepBy: 1 },
      { k: 'pics', kind: 'photo', label: 'Photos' },
    ]),
    ...['2', '3', '4', '5', '6', '7', '8'].map(n =>
      activity(n, [{ k: 'x', kind: 'text', label: 'Field' }]),
    ),
    activity('9', [{ k: 'metricBest', kind: 'num', label: 'Best score' }]),
  ],
};
const MONTHS = buildPlanMonths(PLAN);
const FIRST = 'm11';
const key = (k: string, act = FIRST) => `act:${act}:${k}`;

function fakeProgress(fields: Partial<NinetyDayPlan> = {}): NinetyDayPlan {
  const fn = () => jest.fn();
  return {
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
    isGeneratingTrackSteps: false,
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
    ...fields,
  } as unknown as NinetyDayPlan;
}

function setup(fields: Partial<NinetyDayPlan> = {}) {
  const progress = fakeProgress(fields);
  const onTrack = jest.fn();
  const onDone = jest.fn();
  render(
    <DashboardStep
      childName="Arjun"
      childGender="Male"
      interest={INTEREST}
      plan={PLAN}
      months={MONTHS}
      progress={progress}
      onTrack={onTrack}
      onDone={onDone}
    />,
  );
  return { progress, onTrack, onDone };
}

/** `days` from today, as the date input stores it. */
function isoFromToday(days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

describe('DashboardStep', () => {
  it("shows the child's plan with nothing earned yet", () => {
    setup();
    expect(screen.getByText("Arjun's ninety days")).toBeTruthy();
    expect(screen.getByText('0/9 earned')).toBeTruthy();
    expect(screen.getByText('Goal one')).toBeTruthy();
    expect(
      screen.getByText('Name the real event he is working towards.'),
    ).toBeTruthy();
  });

  it('counts what was earned, and switches month', () => {
    const { progress } = setup({
      applied: { m11: true, m23: true, m12: false },
    });
    expect(screen.getByText('2/9 earned')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Month 2: Stretch'));
    expect(progress.setMonthIdx).toHaveBeenCalledWith(1);
  });

  it('shows the month picked', () => {
    setup({ monthIdx: 2 });
    expect(screen.getByText('Goal three')).toBeTruthy();
  });

  describe('the Day-90 target', () => {
    it('suggests events and saves the one named', () => {
      const { progress } = setup({ evName: 'Show', evDate: '2027-01-01' });
      const suggestion = INTEREST.ev[0]!.replace('{name}', 'Arjun');
      fireEvent.press(screen.getAllByLabelText(suggestion)[0]!);
      expect(progress.setEvName).toHaveBeenCalledWith(suggestion);
      fireEvent.changeText(screen.getByLabelText('Event name'), 'Recital');
      expect(progress.setEvName).toHaveBeenCalledWith('Recital');
      fireEvent.press(screen.getByLabelText('Set target'));
      expect(progress.saveTarget).toHaveBeenCalled();
    });

    it.each([
      [10, '10', 'Days away'],
      [1, '1', 'Day away'],
      [0, '0', 'Today'],
      [-3, '3', 'Days ago'],
    ])('counts down to an event %i days out', (days, count, label) => {
      setup({ evSet: true, evName: 'Recital', evDate: isoFromToday(days) });
      expect(screen.getByText('Recital')).toBeTruthy();
      expect(screen.getAllByText(count).length).toBeGreaterThan(0);
      expect(screen.getByText(label)).toBeTruthy();
    });

    it('opens the tracker, or changes the target', () => {
      const { progress, onTrack } = setup({
        evSet: true,
        evName: 'Recital',
        evDate: isoFromToday(5),
        isGeneratingTrackSteps: true,
      });
      expect(screen.getByText('Personalizing your tracker…')).toBeTruthy();
      fireEvent.press(screen.getByLabelText('Track it step by step'));
      expect(onTrack).toHaveBeenCalled();
      fireEvent.press(screen.getByLabelText('Change target'));
      expect(progress.editTarget).toHaveBeenCalled();
    });
  });

  describe('an activity', () => {
    it('opens and closes on a tap', () => {
      const { progress } = setup();
      fireEvent.press(
        screen.getByLabelText('Activity 1 for Arjun, 20 min · 0/6 logged'),
      );
      expect(progress.toggleActOpen).toHaveBeenCalledWith(FIRST);
    });

    it('counts the fields logged, and says when it was earned', () => {
      setup({
        actIn: { [key('note')]: 'hi', [key('story')]: '  ' },
        actCt: { [key('reps')]: 3 },
        photoFiles: { [key('pics')]: [{ url: 'u' }] },
        applied: { m12: true },
      });
      expect(
        screen.getByLabelText('Activity 1 for Arjun, 20 min · 3/6 logged'),
      ).toBeTruthy();
      expect(
        screen.getByLabelText('Activity 2 for Arjun, 20 min · earned'),
      ).toBeTruthy();
    });

    it('with "No time this week", reads "When you can" and lowers the targets', () => {
      setup({ fb: { [FIRST]: { tag: 'No time this week' } }, actOpen: FIRST });
      expect(
        screen.getByLabelText(
          'Activity 1 for Arjun, When you can · 0/6 logged · adjusted',
        ),
      ).toBeTruthy();
      expect(screen.getByText(/sessions: \d+ \(was 3\)/)).toBeTruthy();
    });

    it('logs every kind of field', () => {
      const { progress } = setup({
        actOpen: FIRST,
        actCt: { [key('reps')]: 1 },
        photoFiles: { [key('pics')]: [{ key: 'k', url: 'https://s3.test/k' }] },
      });
      fireEvent.changeText(screen.getByLabelText('Note'), 'n');
      fireEvent.changeText(screen.getByLabelText('Story'), 's');
      fireEvent.changeText(screen.getByLabelText('Start score'), '4');
      expect(progress.setActField).toHaveBeenCalledWith(key('note'), 'n');
      expect(progress.setActField).toHaveBeenCalledWith(key('story'), 's');
      expect(progress.setActField).toHaveBeenCalledWith(key('metricBase'), '4');

      expect(screen.getByText('1 / 3')).toBeTruthy();
      fireEvent.press(screen.getByLabelText('Log one for Sessions'));
      fireEvent.press(screen.getByLabelText('Remove one from Sessions'));
      expect(progress.incCount).toHaveBeenCalledWith(key('reps'), 1);
      expect(progress.decCount).toHaveBeenCalledWith(key('reps'), 1);

      fireEvent.press(screen.getByLabelText('Remove photo 1 from Photos'));
      expect(progress.removePhoto).toHaveBeenCalledWith(key('pics'), 0);
    });

    it('takes feedback: a tag, a note, and earning it', () => {
      const { progress } = setup({
        actOpen: FIRST,
        fbDraft: { [FIRST]: 'great' },
      });
      fireEvent.press(screen.getByLabelText('Too hard'));
      expect(progress.setFeedbackTag).toHaveBeenCalledWith(FIRST, 'Too hard');
      fireEvent.changeText(
        screen.getByLabelText('Anything else we should know'),
        'more',
      );
      expect(progress.setFeedbackDraft).toHaveBeenCalledWith(FIRST, 'more');
      fireEvent.press(screen.getByLabelText('Send feedback'));
      expect(progress.sendFeedbackNote).toHaveBeenCalledWith(FIRST);
      fireEvent.press(screen.getByLabelText('Mark as earned'));
      expect(progress.toggleApplied).toHaveBeenCalledWith(FIRST);
    });

    it('shows a note already sent, and an earned activity', () => {
      setup({
        actOpen: FIRST,
        applied: { [FIRST]: true },
        fb: { [FIRST]: { tag: 'Too easy', note: 'Loved it' } },
      });
      expect(screen.getByText('You wrote: Loved it')).toBeTruthy();
      expect(screen.getByLabelText('Earned')).toBeTruthy();
    });
  });

  describe('the ninety-day proof', () => {
    it('adds up sessions, photos and the metric across every month', () => {
      setup({
        actCt: { [key('reps')]: 2 },
        photoFiles: { [key('pics')]: [{ url: 'a' }, { url: 'b' }] },
        actIn: { [key('metricBase')]: '3', [key('metricBest', 'm39')]: '9' },
      });
      expect(screen.getByText('3  →  9')).toBeTruthy();
    });

    it('shows the start alone, or a dash', () => {
      setup({ actIn: { [key('metricBase')]: '3' } });
      expect(screen.getByText('3  →  —')).toBeTruthy();
    });
  });

  it('is done for now', () => {
    const { onDone } = setup();
    fireEvent.press(screen.getByLabelText('Done for now'));
    expect(onDone).toHaveBeenCalled();
  });
});
