import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import {
  MindWorksCard,
  OwnWordsCard,
  ParentNote,
  StrengthsCard,
  ThinkersCard,
} from '@/components/personalityProfile/ProfileSections';

describe('ProfileSections', () => {
  it("shows how the child's mind works, trait by trait", () => {
    render(
      <MindWorksCard
        childName="Arjun"
        traitScores={[
          { label: 'Curious', score: 80 },
          { label: 'Calm', score: 40 },
        ]}
      />,
    );
    expect(screen.getByText("How Arjun's Mind Works")).toBeTruthy();
    expect(screen.getByLabelText('Curious 80%')).toBeTruthy();
    expect(screen.getByLabelText('Calm 40%')).toBeTruthy();
  });

  it('shows up to two thinkers, with a drawn avatar when the photo fails', () => {
    render(
      <ThinkersCard
        childName="Arjun"
        famousPeople={[
          { name: 'Marie Curie', caption: 'Physicist' },
          { name: 'Ada Lovelace' },
          { name: 'Third Person' },
        ]}
      />,
    );
    expect(screen.getByText('Thinkers Like Arjun')).toBeTruthy();
    const photo = screen.getByLabelText('Marie Curie');
    expect(photo.props.source.uri).toMatch(/famous_people\/Marie_Curie\.png$/);
    expect(screen.queryByText('Third Person')).toBeNull();
    fireEvent(photo, 'error');
    expect(screen.queryByLabelText('Marie Curie')).toBeNull();
  });

  it.each([false, true])('shows up to four strengths (wide %s)', isWide => {
    render(
      <StrengthsCard
        isWide={isWide}
        strengths={['Kind', 'Brave', 'Funny', 'Focused', 'Fifth']}
      />,
    );
    expect(screen.getByText('Kind')).toBeTruthy();
    expect(screen.getByText('Focused')).toBeTruthy();
    expect(screen.queryByText('Fifth')).toBeNull();
  });

  it("quotes the child, and shows the parent's note", () => {
    render(
      <>
        <OwnWordsCard childName="Arjun" childQuote="I like building things" />
        <ParentNote parentNote="He lights up around Lego." />
      </>,
    );
    expect(screen.getByText("In Arjun's Own Words")).toBeTruthy();
    expect(screen.getByText(/I like building things/)).toBeTruthy();
    expect(screen.getByText(/He lights up around Lego/)).toBeTruthy();
  });
});
