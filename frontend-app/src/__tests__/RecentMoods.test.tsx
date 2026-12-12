import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { previousDay } from '@/lib/kidsDay';

let mockActivity: { moods: Record<string, { mood: string }> } | null = null;
const TODAY = '2027-03-10';
jest.mock('@/hooks/useKidActivity', () => ({
  useKidActivity: () => ({ activity: mockActivity, day: '2027-03-10' }),
}));

import RecentMoods from '@/components/observations/RecentMoods';

describe('RecentMoods', () => {
  it('shows nothing until the check-ins load', () => {
    mockActivity = null;
    render(<RecentMoods childId="c1" childName="Arjun" />);
    expect(screen.toJSON()).toBeNull();
  });

  it('says when there were no check-ins, naming the child by first name', () => {
    mockActivity = { moods: {} };
    render(<RecentMoods childId="c1" childName="  Arjun Kumar " />);
    expect(screen.getByText('How Arjun has been feeling')).toBeTruthy();
    expect(screen.getByText(/No check-ins in the last two weeks/)).toBeTruthy();
  });

  it('shows two weeks of moods, today marked, and counts them', () => {
    const yesterday = previousDay(TODAY);
    mockActivity = {
      moods: { [TODAY]: { mood: 'great' }, [yesterday]: { mood: 'okay' } },
    };
    render(<RecentMoods childId="c1" childName="" />);
    expect(screen.getByText('How Your child has been feeling')).toBeTruthy();
    expect(
      screen.getByLabelText("Your child's moods, the last 14 days"),
    ).toBeTruthy();
    expect(screen.getByLabelText('Today: Great')).toBeTruthy();
    expect(screen.getByLabelText(/: Okay$/)).toBeTruthy();
    expect(screen.getAllByLabelText(/: no check-in$/)).toHaveLength(12);
    expect(
      screen.getByText('Checked in on 2 of the last 14 days'),
    ).toBeTruthy();
  });
});
