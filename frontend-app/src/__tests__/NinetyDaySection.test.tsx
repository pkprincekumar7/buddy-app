import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import Svg, { Text as SvgText } from 'react-native-svg';
import NinetyDaySection from '@/components/lifePathwayPage/NinetyDaySection';
import { COPY, MONTHS, TIMELINE } from '@/lib/lifePathwayData';
import { GROWTH_AREAS } from '@/lib/growthAreaData';

const AREA = GROWTH_AREAS[0]!;
const t = (text: string) => text.replace(/\{name\}/g, 'Arjun');

function setup(
  props: Partial<React.ComponentProps<typeof NinetyDaySection>> = {},
) {
  const onSelectMonth = jest.fn();
  render(
    <NinetyDaySection
      childName="Arjun"
      currentAge={10}
      archetype="Builder"
      monthIdx={0}
      onSelectMonth={onSelectMonth}
      monthMoves={[
        { area: AREA, text: 'Build one thing a week', color: 'gold' },
      ]}
      quality="curiosity"
      t={t}
      reducedMotion={false}
      {...props}
    />,
  );
  return onSelectMonth;
}

/** The strings in what a component was given: a string, an element's children, or a list. */
const textOf = (node: React.ReactNode): string[] => {
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.flatMap(textOf);
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return textOf(node.props.children);
  }
  return [];
};

/** The rail's label lines, as the section passes them to each SvgText (one, or two TSpans). */
const lines = () =>
  screen
    .UNSAFE_getAllByType(SvgText)
    .flatMap(text => textOf(text.props.children));

describe('NinetyDaySection', () => {
  it("shows the rail, the month's tabs and its moves", () => {
    setup();
    expect(screen.getByText(COPY.ninetyTitle)).toBeTruthy();
    expect(
      screen.getByLabelText(TIMELINE.map(m => t(m.label)).join(', ')),
    ).toBeTruthy();
    expect(screen.getByText(/Build one thing a week/)).toBeTruthy();
    for (const m of MONTHS) expect(screen.getByLabelText(m.tab)).toBeTruthy();
  });

  it('picks a month from its tab', () => {
    const onSelectMonth = setup({
      monthIdx: 1,
      archetype: null,
      reducedMotion: true,
    });
    fireEvent.press(screen.getByLabelText(MONTHS[2]!.tab));
    expect(onSelectMonth).toHaveBeenCalledWith(2);
  });

  it('draws the rail once measured, its labels split on two lines when it is narrow', () => {
    setup();
    const label = TIMELINE.map(m => t(m.label)).join(', ');
    expect(screen.UNSAFE_queryAllByType(Svg)).toHaveLength(0);

    fireEvent(screen.getByLabelText(label), 'layout', {
      nativeEvent: { layout: { width: 360 } },
    });
    expect(screen.UNSAFE_getByType(Svg).props.width).toBe(360);
    expect(lines()).toEqual(TIMELINE.flatMap(m => t(m.label).split(' · ')));

    fireEvent(screen.getByLabelText(label), 'layout', {
      nativeEvent: { layout: { width: 1000 } },
    });
    expect(screen.UNSAFE_getByType(Svg).props.width).toBe(1000);
    expect(lines()).toEqual(TIMELINE.map(m => t(m.label)));
  });

  it('ignores a zero-width layout', () => {
    setup();
    const rail = screen.getByLabelText(
      TIMELINE.map(m => t(m.label)).join(', '),
    );
    fireEvent(rail, 'layout', { nativeEvent: { layout: { width: 0 } } });
    expect(screen.UNSAFE_queryAllByType(Svg)).toHaveLength(0);
  });
});
