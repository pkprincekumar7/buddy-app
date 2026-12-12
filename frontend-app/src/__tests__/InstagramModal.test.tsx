import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import InstagramModal from '@/components/connect/InstagramModal';
import { IG_BGS, IG_DESTS } from '@/components/connect/shared';
import { PortalHost } from '@/components/ui/portal';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

function setup(mode: 'compose' | 'sent') {
  const fns = {
    onPickBg: jest.fn(),
    onPickDest: jest.fn(),
    onCopy: jest.fn(),
    onShare: jest.fn(),
    onClose: jest.fn(),
    onBack: jest.fn(),
  };
  render(
    <PortalHost>
      <InstagramModal
        mode={mode}
        handle="@sarah"
        childName="Arjun"
        card={{
          kind: 'Quest',
          title: 'Built a bridge',
          caption: 'Day by day',
          date: 'Today',
        }}
        backdrop="none"
        background={{ options: IG_BGS, active: 0, onPick: fns.onPickBg }}
        destination={{ options: IG_DESTS, active: 1, onPick: fns.onPickDest }}
        captionInput={{
          label: 'Caption',
          value: 'Proud of Arjun at superpower.test',
        }}
        inviteLink={{
          label: 'Join Superpower',
          url: 'superpower.test',
          onCopy: fns.onCopy,
        }}
        cta="Add to story"
        ratio="9:16 story frame"
        onShare={fns.onShare}
        chrome={{ onClose: fns.onClose, onBack: fns.onBack }}
        sent={{ title: 'Added to your story', line: 'Live for 24 hours.' }}
      />
    </PortalHost>,
  );
  return fns;
}

const press = (label: string) =>
  fireEvent.press(
    screen.getByLabelText(label, { includeHiddenElements: true }),
  );

describe('InstagramModal', () => {
  it('composes: picks a destination and a backdrop, copies the link, and shares', () => {
    const fns = setup('compose');
    expect(screen.getByLabelText('Story preview: Built a bridge')).toBeTruthy();
    const dest = IG_DESTS[0]!;
    press(`${dest.name}, ${dest.meta}`);
    expect(fns.onPickDest).toHaveBeenCalledWith(0);
    press('Backdrop 2');
    expect(fns.onPickBg).toHaveBeenCalledWith(1);
    press('Copy join link');
    expect(fns.onCopy).toHaveBeenCalled();
    press('Add to story');
    expect(fns.onShare).toHaveBeenCalled();
    press('Close');
    expect(fns.onClose).toHaveBeenCalled();
  });

  it('once sent: done, or share again', () => {
    const fns = setup('sent');
    expect(screen.getByText('Added to your story')).toBeTruthy();
    press('Done');
    expect(fns.onClose).toHaveBeenCalled();
    press('Share again');
    expect(fns.onBack).toHaveBeenCalled();
  });
});
