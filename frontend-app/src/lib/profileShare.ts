// Sharing a child's personality profile (screens/PersonalityProfile.tsx): WhatsApp through its
// wa.me link, Instagram through the native share sheet (Instagram takes no URL to share).
import { Linking, Share } from 'react-native';

export type ShareTarget = 'instagram' | 'whatsapp';

export interface ProfileShare {
  childName: string;
  /** The personality's type, e.g. "Thinker". */
  typeTitle: string;
  childId: string;
  /** The web app's origin: the app has no page URL, so it shares the web route for this page
   *  (the web shares window.location.href). */
  origin: string;
}

/** The text shared, ending with the web page's URL. */
export function profileShareText({
  childName,
  typeTitle,
  childId,
  origin,
}: ProfileShare): string {
  return `${childName}'s personality analysis is in — ${typeTitle}! ${origin}/PersonalityProfile/${childId}`;
}

/** The wa.me link that opens WhatsApp (or its web page) with the text ready to send. */
export function whatsAppShareUrl(share: ProfileShare): string {
  return `https://wa.me/?text=${encodeURIComponent(profileShareText(share))}`;
}

/** Opens the share for `target`; a failure is logged, not thrown (nothing to show the parent). */
export async function shareProfile(
  target: ShareTarget,
  share: ProfileShare,
): Promise<void> {
  try {
    if (target === 'whatsapp') {
      await Linking.openURL(whatsAppShareUrl(share));
      return;
    }
    await Share.share({
      title: `${share.childName} the ${share.typeTitle}`,
      message: profileShareText(share),
    });
  } catch (err: unknown) {
    console.warn(`[PersonalityProfile] ${target} share failed:`, err);
  }
}
