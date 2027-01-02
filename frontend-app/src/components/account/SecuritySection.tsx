import React from 'react';
import { Switch, Text, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { account, type Mfa } from '@/api/account';
import { openPasskeyPage, passkeyUrl } from '@/api/session';
import { Button } from '@/components/ui/button';
import { Pressable } from '@/components/ui/pressable';
import { httpErrorMessage } from '@/lib/apiError';
import { toast } from '@/lib/toast';
import { color } from '@/theme';
import AuthenticatorApp from './AuthenticatorApp';

// "Sign-in and security", as the web's (frontend/src/components/account/SecuritySection.tsx):
// passkeys are added on managed login's own page (docs/cognito-auth-plan.md phase 3), opened in
// sign-in's browser session for the account's location (session.ts's openPasskeyPage) and back
// through the app's passkey URL; the email
// code at sign-in is `GET` / `PUT /users/me/mfa`, and the authenticator app (TOTP) is set up in
// AuthenticatorApp.tsx.

const MFA_KEY = ['account', 'mfa'] as const;

export default function SecuritySection({ location }: { location: string }) {
  const queryClient = useQueryClient();
  const mfa = useQuery({ queryKey: MFA_KEY, queryFn: account.mfa.get });
  const setEmail = useMutation({
    mutationFn: (email: boolean) => account.mfa.setEmail(email),
    onSuccess: (saved: Mfa) => {
      queryClient.setQueryData(MFA_KEY, saved);
      toast.success(
        saved.email
          ? "We'll email you a code each time you sign in with your password."
          : 'Sign-in no longer asks for an emailed code.',
      );
    },
    onError: (e: unknown) => {
      console.error('Email code setting failed:', e);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: "Couldn't change the email code setting. Please try again.",
          statusMessages: {
            429: 'Too many changes. Please wait a while and try again.',
          },
        }),
      );
    },
  });

  const onAddPasskey = async () => {
    if (!passkeyUrl(location)) {
      // The dev-only password form's builds (LOCAL_SIGNIN=1) have no managed login.
      toast.error("Passkeys can't be added in this build.");
      return;
    }
    try {
      await openPasskeyPage(location);
    } catch (e) {
      console.error('Opening the passkey page failed:', e);
      toast.error("Couldn't open the sign-in page. Please try again.");
    }
  };

  const on = mfa.data?.email ?? false;
  const busy = mfa.isPending || setEmail.isPending;

  return (
    <View className="gap-4 rounded-2xl border border-edge bg-card p-6">
      <Text
        accessibilityRole="header"
        className="text-lg font-semibold text-foreground"
      >
        Sign-in and security
      </Text>

      <View className="gap-2">
        <Text className="text-sm font-medium text-foreground">Passkeys</Text>
        <Text className="text-sm text-muted-foreground">
          Sign in with your fingerprint, face or screen lock instead of your
          password. You'll add it on the sign-in page, and come back here.
        </Text>
        <Button
          variant="outline"
          accessibilityLabel="Add a passkey"
          onPress={() => void onAddPasskey()}
        >
          Add a passkey
        </Button>
      </View>

      <View className="flex-row items-start justify-between gap-4 pt-2">
        <View className="flex-1 gap-1">
          <Text className="text-sm font-medium text-foreground">
            Email code at sign-in
          </Text>
          <Text className="text-sm text-muted-foreground">
            Each time you sign in with your password, we'll also email you a
            code to type in. While it's on, sign-in won't offer your passkey.
          </Text>
          {mfa.isError && (
            <View className="flex-row flex-wrap items-center">
              <Text
                accessibilityRole="alert"
                className="text-sm text-error-strong"
              >
                Couldn't load this setting.{' '}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Try again"
                onPress={() => void mfa.refetch()}
              >
                <Text className="text-sm text-error-strong underline">
                  Try again
                </Text>
              </Pressable>
            </View>
          )}
        </View>
        {/* testID: the switch and its heading have the same text, for the Maestro flow. */}
        <Switch
          testID="email-code-switch"
          accessibilityLabel="Email code at sign-in"
          value={on}
          disabled={busy || mfa.isError}
          onValueChange={value => setEmail.mutate(value)}
          trackColor={{
            true: color['primary-action'],
            false: color['surface-input'],
          }}
          thumbColor={color.foreground}
          ios_backgroundColor={color['surface-input']}
        />
      </View>

      <AuthenticatorApp
        on={mfa.data?.totp ?? false}
        disabled={mfa.isPending || mfa.isError}
        onSaved={saved => queryClient.setQueryData(MFA_KEY, saved)}
      />
    </View>
  );
}
