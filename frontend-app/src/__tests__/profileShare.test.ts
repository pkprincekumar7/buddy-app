import { Linking, Share } from 'react-native';
import {
  profileShareText,
  shareProfile,
  whatsAppShareUrl,
} from '@/lib/profileShare';

// DIS-02: the profile's share buttons. WhatsApp opens its wa.me link with the result and the
// web page's URL; Instagram (no URL share) opens the native sheet. A device flow can't check
// the link without loading WhatsApp's site, so it's checked here.

const share = {
  childName: 'Asha',
  typeTitle: 'Thinker',
  childId: 'c-test',
  origin: 'https://superpower.example.test',
};
const TEXT =
  "Asha's personality analysis is in — Thinker! https://superpower.example.test/PersonalityProfile/c-test";

// React Native's Jest preset makes Linking.openURL a mock already: clear its calls too.
beforeEach(() => jest.clearAllMocks());
afterEach(() => jest.restoreAllMocks());

describe('profileShareText', () => {
  it("names the child and their type, and ends with the web page's URL", () => {
    expect(profileShareText(share)).toBe(TEXT);
  });
});

describe('whatsAppShareUrl', () => {
  it('is a wa.me link with the whole text encoded', () => {
    const url = whatsAppShareUrl(share);
    expect(url.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(url.slice('https://wa.me/?text='.length))).toBe(
      TEXT,
    );
    // Encoded, so the text's spaces and the page URL's own characters can't break the link.
    expect(url).not.toMatch(/\s/);
  });
});

describe('shareProfile', () => {
  it('WhatsApp opens the wa.me link, and not the share sheet', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const sheet = jest.spyOn(Share, 'share').mockResolvedValue({
      action: Share.sharedAction,
      activityType: undefined,
    });
    await shareProfile('whatsapp', share);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(whatsAppShareUrl(share));
    expect(sheet).not.toHaveBeenCalled();
  });

  it('Instagram opens the share sheet with the title and the text', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const sheet = jest.spyOn(Share, 'share').mockResolvedValue({
      action: Share.sharedAction,
      activityType: undefined,
    });
    await shareProfile('instagram', share);
    expect(sheet).toHaveBeenCalledWith({
      title: 'Asha the Thinker',
      message: TEXT,
    });
    expect(open).not.toHaveBeenCalled();
  });

  it('a share that fails is logged, not thrown', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('No app'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(shareProfile('whatsapp', share)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[PersonalityProfile] whatsapp share failed:',
      expect.any(Error),
    );
  });
});
