import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { KeyRound } from 'lucide-react-native';
import { openPasskeyPage, passkeyUrl } from '@/api/session';
import { Button } from '@/components/ui/button';
import {
  passkeyPromptDone,
  passkeyPromptKnown,
  passkeyPromptWanted,
} from '@/lib/passkeyPrompt';
import { toast } from '@/lib/toast';
import { color } from '@/theme';

/**
 * "Sign in faster with a passkey", as the web's (components/home/PasskeyPrompt.tsx): once on
 * this device, after the first-run step (lib/passkeyPrompt.ts). "Add a passkey" opens managed
 * login's page for `location`, as Account settings does. Builds without managed login (the
 * dev-only password form, so the Maestro test build) never show it.
 */
export default function PasskeyPrompt({ location }: { location: string }) {
  const url = passkeyUrl(location);
  // The answer read at start-up, so Home draws with the card from its first frame; the read
  // below only matters if that one hadn't finished.
  const [shown, setShown] = useState(() => passkeyPromptKnown() === true);

  useEffect(() => {
    if (!url) return;
    let live = true;
    void passkeyPromptWanted().then(wanted => {
      if (live) setShown(wanted);
    });
    return () => {
      live = false;
    };
  }, [url]);

  if (!url || !shown) return null;

  const done = () => {
    setShown(false);
    void passkeyPromptDone();
  };

  const onAdd = async () => {
    try {
      await openPasskeyPage(location);
      done();
    } catch (e) {
      console.error('Opening the passkey page failed:', e);
      toast.error("Couldn't open the sign-in page. Please try again.");
    }
  };

  return (
    <View className="px-4 pt-6">
      <View className="gap-4 rounded-2xl border border-edge bg-card px-6 py-5">
        <View className="flex-row items-start gap-3">
          <View className="h-10 w-10 items-center justify-center rounded-xl bg-primary/10">
            <KeyRound size={20} color={color.primary} />
          </View>
          <View className="flex-1">
            <Text
              accessibilityRole="header"
              className="text-sm font-semibold text-foreground"
            >
              Sign in faster with a passkey
            </Text>
            <Text className="text-sm text-muted-foreground">
              Use your fingerprint, face or screen lock instead of your
              password. You can also add one later in Account settings.
            </Text>
          </View>
        </View>
        <View className="flex-row gap-3">
          <Button
            variant="outline"
            className="flex-1"
            accessibilityLabel="Not now"
            onPress={done}
          >
            Not now
          </Button>
          <Button
            variant="action"
            className="flex-1"
            accessibilityLabel="Add a passkey"
            onPress={() => void onAdd()}
          >
            Add a passkey
          </Button>
        </View>
      </View>
    </View>
  );
}
