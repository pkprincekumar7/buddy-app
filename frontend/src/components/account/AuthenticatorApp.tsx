import { useState } from 'react';
import type { FormEvent } from 'react';
import { toast } from 'sonner';
import { account, type Mfa, type TotpSetup } from '@/api/account';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { httpErrorMessage } from '@/lib/apiError';
import QrCode from './QrCode';

// The authenticator app at sign-in (docs/cognito-auth-plan.md phase 3, 13.1): `POST
// /users/me/mfa/totp` gives a new secret (a QR code, the key to type in, and the
// `otpauth://` link a phone opens), `POST …/totp/verify` checks the app's first code and turns
// it on, `DELETE …/totp` turns it off. The secret is kept in this component only while
// setting up, never stored.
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
    statusMessages: { 429: 'Too many tries. Please wait a while and try again.' },
  });

/** The key in groups of four, easier to type. */
const grouped = (secret: string): string => secret.replace(/(.{4})(?=.)/g, '$1 ');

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
      toast.error(errorOf(e, "Couldn't start setting up the app. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const onVerify = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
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
      toast.success('Sign-in no longer asks for a code from your authenticator app.');
    } catch (e) {
      console.error('Removing the authenticator app failed:', e);
      toast.error(errorOf(e, "Couldn't remove the app. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 pt-2">
      <h3 className="text-sm font-medium text-foreground">Authenticator app</h3>
      {on ? (
        <>
          <p className="text-sm text-muted-foreground">
            Each time you sign in with your password, we'll ask for a code from your authenticator
            app. While the app is on, sign-in won't offer your passkey.
          </p>
          <Button
            variant="outline"
            disabled={disabled || busy}
            onClick={() => {
              void onRemove();
            }}
          >
            {busy ? 'Removing…' : 'Remove authenticator app'}
          </Button>
        </>
      ) : setup === null ? (
        <>
          <p className="text-sm text-muted-foreground">
            Use a code from an app such as Google Authenticator or Microsoft Authenticator each time
            you sign in with your password. While the app is on, sign-in won't offer your passkey.
          </p>
          <Button
            variant="outline"
            disabled={disabled || busy}
            onClick={() => {
              void onStart();
            }}
          >
            {busy ? 'Starting…' : 'Set up an authenticator app'}
          </Button>
        </>
      ) : (
        <form
          onSubmit={(ev) => {
            void onVerify(ev);
          }}
          className="space-y-3"
        >
          <p className="text-sm text-muted-foreground">
            Scan this code with the app, or{' '}
            <a href={setup.uri} className="underline">
              open it in the app
            </a>{' '}
            on this device.
          </p>
          <QrCode value={setup.uri} label="QR code for your authenticator app" />
          <p className="text-sm text-muted-foreground">
            Can't scan it? Enter this key in the app:{' '}
            <code className="font-mono break-all text-foreground">{grouped(setup.secret)}</code>
          </p>
          <div>
            <Label htmlFor="settings-totp-code" className="mb-1 block text-foreground">
              Code from the app
            </Label>
            <input
              id="settings-totp-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setError('');
              }}
              className="form-input"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-error-strong">
              {error}
            </p>
          )}
          <div className="flex gap-3">
            <Button type="submit" variant="action" disabled={busy}>
              {busy ? 'Checking…' : 'Turn on the app'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setSetup(null);
                setCode('');
                setError('');
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
