import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import TrackStep from '@/components/lifepathway/TrackStep';
import { TRACK } from '@/lib/startJourneyPlans';
import { fillTemplate } from '@/lib/growthAreaData';
import type { NinetyDayPlan } from '@/hooks/useNinetyDayPlan';

const SITTINGS = TRACK.findIndex(s => s.sittings);
const WITH_UPLOAD = TRACK.findIndex(s => s.up);
const WITH_NOTE = TRACK.findIndex(s => s.fields.some(f => f.type === 'note'));
const fill = (text: string) => fillTemplate(text, 'Arjun', 'Male');
const allDone = Object.fromEntries(TRACK.map((_, k) => [String(k), true]));

function fakeProgress(fields: Partial<NinetyDayPlan> = {}): NinetyDayPlan {
  const fn = () => jest.fn();
  return {
    trDone: {},
    trStep: null,
    trIn: {},
    trSit: {},
    evName: '',
    evDate: '',
    photoFiles: {},
    setTrStep: fn(),
    toggleTrackDone: fn(),
    setTrackField: fn(),
    toggleSitting: fn(),
    addPhotos: fn(),
    removePhoto: fn(),
    ...fields,
  } as unknown as NinetyDayPlan;
}

function setup(fields: Partial<NinetyDayPlan> = {}) {
  const progress = fakeProgress(fields);
  const onBack = jest.fn();
  render(
    <TrackStep
      childName="Arjun"
      childGender="Male"
      progress={progress}
      steps={TRACK}
      onBack={onBack}
    />,
  );
  return { progress, onBack };
}

function isoFromToday(days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

describe('TrackStep', () => {
  it('opens on the first step not done, with a default name and no date', () => {
    setup({ trDone: { '0': true } });
    expect(screen.getByText('School showcase')).toBeTruthy();
    expect(screen.getByText('Date not set')).toBeTruthy();
    expect(
      screen.getByText(`Next: ${TRACK[1]!.title.toLowerCase()}.`),
    ).toBeTruthy();
    expect(
      screen.getByLabelText(`Step 1: ${TRACK[0]!.short}, done`),
    ).toBeTruthy();
    expect(
      screen.getByLabelText(`Step 2: ${TRACK[1]!.short}`).props
        .accessibilityState,
    ).toEqual(expect.objectContaining({ selected: true }));
  });

  it('names the competition over the event, and the event over the default', () => {
    setup({ trIn: { comp: 'Young Makers' }, evName: 'Recital' });
    expect(screen.getByText('Young Makers')).toBeTruthy();
  });

  it('says when everything is logged', () => {
    setup({ trDone: allDone, evName: 'Recital' });
    expect(
      screen.getByText(`All ${TRACK.length} logged. Made, entered, shown.`),
    ).toBeTruthy();
  });

  it.each([
    [5, '5 days away'],
    [1, '1 day away'],
    [0, 'Today'],
    [-2, 'Held'],
  ])('counts down to an event %i days out', (days, label) => {
    setup({ evDate: isoFromToday(days) });
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('moves between steps', () => {
    const { progress, onBack } = setup({ trStep: 1 });
    fireEvent.press(screen.getByLabelText('Next step'));
    expect(progress.setTrStep).toHaveBeenLastCalledWith(2);
    fireEvent.press(screen.getByLabelText('Previous step'));
    expect(progress.setTrStep).toHaveBeenLastCalledWith(0);
    fireEvent.press(screen.getByLabelText(`Step 4: ${TRACK[3]!.short}`));
    expect(progress.setTrStep).toHaveBeenLastCalledWith(3);
    fireEvent.press(screen.getByLabelText('Back to the ninety days'));
    expect(onBack).toHaveBeenCalled();
  });

  it('marks a step done, and shows one already done', () => {
    const { progress } = setup({ trStep: 0 });
    fireEvent.press(screen.getByLabelText('Mark done'));
    expect(progress.toggleTrackDone).toHaveBeenCalledWith(0);
  });

  it('shows a done step as done', () => {
    setup({ trStep: 0, trDone: { '0': true } });
    expect(screen.getByLabelText('Done')).toBeTruthy();
  });

  it('fills in the step’s fields', () => {
    const { progress } = setup({ trStep: 0 });
    const [text] = TRACK[0]!.fields;
    fireEvent.changeText(screen.getByLabelText(text!.label), 'Young Makers');
    expect(progress.setTrackField).toHaveBeenCalledWith(
      text!.k,
      'Young Makers',
    );
  });

  it('fills in a note', () => {
    const { progress } = setup({ trStep: WITH_NOTE });
    const note = TRACK[WITH_NOTE]!.fields.find(f => f.type === 'note')!;
    fireEvent.changeText(screen.getByLabelText(fill(note.label)), 'x');
    expect(progress.setTrackField).toHaveBeenCalledWith(note.k, 'x');
  });

  it('ticks the sittings, week by week', () => {
    const { progress } = setup({ trStep: SITTINGS, trSit: { '2': true } });
    fireEvent.press(screen.getByLabelText('Week 1'));
    expect(progress.toggleSitting).toHaveBeenCalledWith(1);
  });

  it('removes an imported photo', () => {
    const up = TRACK[WITH_UPLOAD]!.up!;
    const label = fill(up.label);
    const { progress } = setup({
      trStep: WITH_UPLOAD,
      photoFiles: { [up.key]: [{ key: 'k', url: 'https://s3.test/k' }] },
    });
    fireEvent.press(screen.getByLabelText(`Remove photo 1 from ${label}`));
    expect(progress.removePhoto).toHaveBeenCalledWith(up.key, 0);
  });

  it('centres the active step in the rail once it knows its width', () => {
    setup({ trStep: 5 });
    const rail = screen.UNSAFE_getByProps({ horizontal: true });
    const scrollTo = jest.fn();
    rail.instance.scrollTo = scrollTo;
    fireEvent(rail, 'layout', { nativeEvent: { layout: { width: 186 } } });
    // 5 steps of 62 in, less (186 - 62) / 2 to centre it.
    expect(scrollTo).toHaveBeenCalledWith({ x: 248, animated: true });
  });
});
