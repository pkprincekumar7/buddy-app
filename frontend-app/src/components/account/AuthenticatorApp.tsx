import React, { useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { account, type Mfa, type TotpSetup } from '@/api/account';
import FormInput from '@/components/auth/FormInput';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { httpErrorMessage } from '@/lib/apiError';
import { toast } from '@/lib/toast';

// The authenticator app at sign-in, as the web's
// (frontend/src/components/account/AuthenticatorApp.tsx): `POST /users/me/mfa/totp` gives a
// new secret, `POST …/totp/verify` checks the app's first code and turns it on, `DELETE
// …/totp` turns it off. On a phone the app is opened with the `otpauth://` link instead of a
// QR code (which this phone can't scan of itself), and the key can be typed in instead. The
// secret is kept in this component only while setting up, never stored.
// Cognito offers no passkey at sign-in to a user with MFA on (docs/cognito-auth-plan.md 13.1
// item 1), so both MFA settings say so.

const errorOf = (e: unknown, fallback: string): string =>
  httpErrorMessage(e instanceof Error ? e : undefined, {
    fallback,
    codeMessages: {
      invalid_code: "That code isn't right. Check the app and try again.",
      totp_not_started: 'That setup has expired. Cancel and start again.',
      totp_already_on: 'An authenticator app is already on. Reload this page.',
    },
    statusMessages: {
      429: 'Too many tries. Please wait a while and try again.',
    },
  });

/** The key in groups of four, easier to type. */
const grouped = (secret: string): string =>
  secret.replace(/(.{4})(?=.)/g, '$1 ');

export default function AuthenticatorApp({
  on,
  disabled,
  onSaved,
}: {
  on: boolean;
  disabled: boolean;
  onSaved: (saved: Mfa) => void;
}) {
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const onStart = async () => {
    setError('');
    setBusy(true);
    try {
      setSetup(await account.mfa.totp.start());
      setCode('');
    } catch (e) {
      console.error('Authenticator app setup failed:', e);
      toast.error(
        errorOf(e, "Couldn't start setting up the app. Please try again."),
      );
    } finally {
      setBusy(false);
    }
  };

  const onOpen = async (uri: string) => {
    try {
      await Linking.openURL(uri);
    } catch (e) {
      console.error('Opening the authenticator app failed:', e);
      toast.error(
        'No authenticator app on this phone opened it. Enter the key instead.',
      );
    }
  };

  const onVerify = async () => {
    setError('');
    if (!/^\d{6}$/.test(code.trim())) {
      setError('Enter the 6-digit code from the app.');
      return;
    }
    setBusy(true);
    try {
      onSaved(await account.mfa.totp.verify(code.trim()));
      setSetup(null);
      setCode('');
      toast.success('Sign-in now asks for a code from your authenticator app.');
    } catch (e) {
      setError(errorOf(e, "Couldn't check the code. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    setBusy(true);
    try {
      onSaved(await account.mfa.totp.remove());
      toast.success(
        'Sign-in no longer asks for a code from your authenticator app.',
      );
    } catch (e) {
      console.error('Removing the authenticator app failed:', e);
      toast.error(errorOf(e, "Couldn't remove the app. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-2 pt-2">
      <Text className="text-sm font-medium text-foreground">
        Authenticator app
      </Text>
      {on ? (
        <>
          <Text className="text-sm text-muted-foreground">
            Each time you sign in with your password, we'll ask for a code from
            your authenticator app. While the app is on, sign-in won't offer
            your passkey.
          </Text>
          <Button
            variant="outline"
            disabled={disabled || busy}
            accessibilityLabel="Remove authenticator app"
            onPress={() => void onRemove()}
          >
            {busy ? 'Removing…' : 'Remove authenticator app'}
          </Button>
        </>
      ) : setup === null ? (
        <>
          <Text className="text-sm text-muted-foreground">
            Use a code from an app such as Google Authenticator or Microsoft
            Authenticator each time you sign in with your password. While the
            app is on, sign-in won't offer your passkey.
          </Text>
          <Button
            variant="outline"
            disabled={disabled || busy}
            accessibilityLabel="Set up an authenticator app"
            onPress={() => void onStart()}
          >
            {busy ? 'Starting…' : 'Set up an authenticator app'}
          </Button>
        </>
      ) : (
        <>
          <Button
            variant="outline"
            accessibilityLabel="Open in authenticator app"
            onPress={() => void onOpen(setup.uri)}
          >
            Open in authenticator app
          </Button>
          <Text className="text-sm text-muted-foreground">
            Or enter this key in the app:{' '}
            <Text selectable className="text-foreground">
              {grouped(setup.secret)}
            </Text>
          </Text>
          <View>
            <Label
              nativeID="settings-totp-code"
              className="mb-1 text-foreground"
            >
              Code from the app
            </Label>
            <FormInput
              testID="settings-totp-code"
              accessibilityLabel="Code from the app"
              accessibilityLabelledBy="settings-totp-code"
              keyboardType="number-pad"
              autoComplete="one-time-code"
              textContentType="oneTimeCode"
              maxLength={6}
              value={code}
              onChangeText={value => {
                setCode(value);
                setError('');
              }}
            />
          </View>
          {error ? (
            <Text
              accessibilityRole="alert"
              className="text-sm text-error-strong"
            >
              {error}
            </Text>
          ) : null}
          <View className="flex-row gap-3">
            <Button
              variant="action"
              disabled={busy}
              accessibilityLabel="Turn on the app"
              onPress={() => void onVerify()}
            >
              {busy ? 'Checking…' : 'Turn on the app'}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              accessibilityLabel="Cancel"
              onPress={() => {
                setSetup(null);
                setCode('');
                setError('');
              }}
            >
              Cancel
            </Button>
          </View>
        </>
      )}
    </View>
  );
}
