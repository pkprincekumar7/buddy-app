import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { account } from '@/api/account';
import FormInput from '@/components/auth/FormInput';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { httpErrorMessage } from '@/lib/apiError';
import { toast } from '@/lib/toast';

// Changing the sign-in email (docs/cognito-auth-plan.md 4.7), as the web's
// (frontend/src/components/account/EmailSection.tsx): `POST /users/me/email` has Cognito send a
// code to the new address, `POST /users/me/email/verify` checks it. The old address stays the
// sign-in email until then.

const errorOf = (e: unknown, fallback: string): string =>
  httpErrorMessage(e instanceof Error ? e : undefined, {
    fallback,
    codeMessages: {
      email_in_use: 'That email already has an account here.',
      invalid_email: "That doesn't look like an email address.",
      invalid_code: "That code isn't right. Check the email and try again.",
      code_expired: 'That code has expired. Send a new one.',
    },
    statusMessages: {
      429: 'Too many tries. Please wait a while and try again.',
    },
  });

export default function EmailSection({
  email,
  onChanged,
}: {
  email: string;
  onChanged: () => Promise<void>;
}) {
  const [newEmail, setNewEmail] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const onSend = async () => {
    setError('');
    const address = newEmail.trim();
    if (!address) return;
    setBusy(true);
    try {
      await account.email.change(address);
      setSentTo(address);
      setCode('');
    } catch (e) {
      setError(errorOf(e, "Couldn't send the code. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const onVerify = async () => {
    setError('');
    if (!/^\d{6}$/.test(code.trim())) {
      setError('Enter the 6-digit code from the email.');
      return;
    }
    setBusy(true);
    try {
      const changed = await account.email.verify(code.trim());
      toast.success(`Your sign-in email is now ${changed}.`);
      setSentTo(null);
      setNewEmail('');
      setCode('');
      await onChanged();
    } catch (e) {
      setError(errorOf(e, "Couldn't check the code. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-3 rounded-2xl border border-edge bg-card p-6">
      <Text className="text-lg font-semibold text-foreground">
        Sign-in email
      </Text>
      <Text className="text-sm text-muted-foreground">
        You sign in as <Text className="text-foreground">{email}</Text>.
      </Text>
      {sentTo === null ? (
        <>
          <View>
            <Label
              nativeID="settings-new-email"
              className="mb-1 text-foreground"
            >
              New email
            </Label>
            <FormInput
              testID="settings-new-email"
              accessibilityLabel="New email"
              accessibilityLabelledBy="settings-new-email"
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              maxLength={254}
              value={newEmail}
              onChangeText={value => {
                setNewEmail(value);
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
          <Button
            variant="outline"
            disabled={busy || !newEmail.trim()}
            accessibilityLabel="Send a code"
            onPress={() => void onSend()}
          >
            {busy ? 'Sending…' : 'Send a code'}
          </Button>
        </>
      ) : (
        <>
          <View>
            <Label
              nativeID="settings-email-code"
              className="mb-1 text-foreground"
            >
              Code sent to {sentTo}
            </Label>
            <FormInput
              testID="settings-email-code"
              accessibilityLabel={`Code sent to ${sentTo}`}
              accessibilityLabelledBy="settings-email-code"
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
              accessibilityLabel="Change email"
              onPress={() => void onVerify()}
            >
              {busy ? 'Checking…' : 'Change email'}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              accessibilityLabel="Cancel"
              onPress={() => {
                setSentTo(null);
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
