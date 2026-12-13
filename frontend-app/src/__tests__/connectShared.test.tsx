import React from 'react';
import { Linking, Text } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import {
  ArrowRightIcon,
  BrandBadge,
  CheckTickIcon,
  ChevronDownIcon,
  CloseIcon,
  InstagramIcon,
  InviteLinkBox,
  LinkIcon,
  MiniShareCard,
  ModalBackdrop,
  ModalCloseButton,
  ModalHeader,
  ModalPanel,
  PencilIcon,
  PillButton,
  SectionLabel,
  SentPanel,
  ShieldIcon,
  ToastBanner,
  TwitterIcon,
  WhatsAppIcon,
  caps,
  linkifyUrl,
  openExternal,
  type InviteTone,
} from '@/components/connect/shared';
import { PortalHost } from '@/components/ui/portal';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const TONE: InviteTone = {
  boxBg: 'black',
  boxBorder: 'white',
  iconBg: 'black',
  iconBorder: 'white',
  icon: 'white',
  title: 'white',
  meta: 'grey',
  btnBorder: 'white',
  btnText: 'white',
};

let openURL: jest.SpyInstance;
beforeEach(() => {
  openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
});
afterEach(() => openURL.mockRestore());

describe('connect/shared helpers', () => {
  it('caps scales its letter spacing', () => {
    expect(caps(10, 0.2)).toEqual({
      fontSize: 10,
      letterSpacing: 2,
      textTransform: 'uppercase',
    });
  });

  it('opens a link outside the app, and logs a failure', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    openURL.mockRejectedValueOnce(new Error('no app'));
    openExternal('https://x.test');
    await act(async () => {});
    expect(openURL).toHaveBeenCalledWith('https://x.test');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('linkifies the url in a text, or leaves text without it alone', () => {
    expect(linkifyUrl('no link here', 'x.test')).toBe('no link here');
    render(<Text>{linkifyUrl('Join at x.test today', 'x.test')}</Text>);
    fireEvent.press(screen.getByRole('link'));
    expect(openURL).toHaveBeenCalledWith('x.test');
  });
});

describe('connect/shared components', () => {
  it.each([
    ['WhatsAppIcon', <WhatsAppIcon />],
    ['InstagramIcon', <InstagramIcon />],
    ['TwitterIcon', <TwitterIcon />],
    ['LinkIcon', <LinkIcon color="white" />],
    ['CheckTickIcon', <CheckTickIcon color="white" />],
    ['CloseIcon', <CloseIcon color="white" />],
    ['ShieldIcon', <ShieldIcon color="white" />],
    ['ArrowRightIcon', <ArrowRightIcon color="white" />],
    ['ChevronDownIcon', <ChevronDownIcon color="white" />],
    ['PencilIcon', <PencilIcon color="white" />],
  ])('draws the %s', (_name, icon) => {
    render(icon);
    const svg = screen.UNSAFE_getByType(Svg);
    expect(svg.props.width).toBeGreaterThan(0);
    const shapes =
      screen.UNSAFE_queryAllByType(Path).length +
      screen.UNSAFE_queryAllByType(Circle).length +
      screen.UNSAFE_queryAllByType(Rect).length;
    expect(shapes).toBeGreaterThan(0);
  });

  it('a modal closes from its backdrop or its close button', () => {
    const onClose = jest.fn();
    render(
      <PortalHost>
        <ModalBackdrop gradient="none" onClose={onClose} label="Share">
          <ModalPanel background="black" border="white" shadow="none">
            <ModalHeader
              badge={
                <BrandBadge background="black" border="white">
                  <Text>B</Text>
                </BrandBadge>
              }
              title="Share to WhatsApp"
              titleColor="white"
              subtitle="Pick who"
              subtitleColor="grey"
            />
            <ModalCloseButton onPress={onClose} color="white" border="white" />
          </ModalPanel>
        </ModalBackdrop>
      </PortalHost>,
    );
    expect(screen.getByText('Share to WhatsApp')).toBeTruthy();
    fireEvent.press(
      screen.getByLabelText('Close dialog', { includeHiddenElements: true }),
    );
    fireEvent.press(
      screen.getByLabelText('Close', { includeHiddenElements: true }),
    );
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'the invite box copies, and opens the link (compact %s)',
    compact => {
      const onCopy = jest.fn();
      render(
        <InviteLinkBox
          title="Join Superpower"
          inviteUrl="superpower.test/join/abc"
          onCopy={onCopy}
          tone={TONE}
          compact={compact}
          marginTop={0}
        />,
      );
      fireEvent.press(screen.getByLabelText('Copy join link'));
      expect(onCopy).toHaveBeenCalled();
      fireEvent.press(screen.getAllByRole('link')[0]!);
      expect(openURL).toHaveBeenCalledWith('https://superpower.test/join/abc');
    },
  );

  it.each([false, true])(
    'the share card describes itself (narrow text %s)',
    narrowText => {
      render(
        <MiniShareCard
          card={{
            kind: 'Quest',
            title: 'Built a bridge',
            caption: 'Day by day',
            date: 'Today',
          }}
          background="black"
          border="white"
          marginTop={0}
          narrowText={narrowText}
        />,
      );
      const card = screen.getByLabelText(
        'Quest card: Built a bridge. Day by day',
      );
      fireEvent(card, 'layout', { nativeEvent: { layout: { width: 320 } } });
      expect(screen.getAllByText('Built a bridge').length).toBeGreaterThan(0);
    },
  );

  it('a pill button presses, with or without a fill', () => {
    const onPress = jest.fn();
    render(
      <>
        <PillButton
          label="Send"
          onPress={onPress}
          color="white"
          paddingHorizontal={10}
        />
        <PillButton
          label="Copy"
          onPress={onPress}
          color="white"
          border="white"
          background="black"
          paddingHorizontal={10}
        />
      </>,
    );
    fireEvent.press(screen.getByLabelText('Send'));
    fireEvent.press(screen.getByLabelText('Copy'));
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('shows the sent panel, a section label and a toast', () => {
    render(
      <>
        <SentPanel
          ring={{ background: 'black', border: 'white', shadow: 'none' }}
          tick="white"
          title="Sent!"
          titleColor="white"
          line="Your circle will see it."
          lineColor="grey"
          lineMaxWidth={300}
        >
          <Text>Done</Text>
        </SentPanel>
        <SectionLabel color="grey">Who</SectionLabel>
        <SectionLabel color="grey" marginTop={8}>
          What
        </SectionLabel>
        <ToastBanner message="Link copied" />
      </>,
    );
    expect(screen.getByText('Sent!')).toBeTruthy();
    expect(screen.getByText('Who')).toBeTruthy();
    expect(screen.getByText('Link copied')).toBeTruthy();
  });
});
