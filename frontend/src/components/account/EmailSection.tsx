import { useState } from 'react';
import type { FormEvent } from 'react';
import { toast } from 'sonner';
import { account } from '@/api/account';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { httpErrorMessage } from '@/lib/apiError';

// Changing the sign-in email (docs/cognito-auth-plan.md 4.7): `POST /users/me/email` has
// Cognito send a code to the new address, `POST /users/me/email/verify` checks it. The old
// address stays the sign-in email until then.

const errorOf = (e: unknown, fallback: string): string =>
  httpErrorMessage(e instanceof Error ? e : undefined, {
    fallback,
    codeMessages: {
      email_in_use: 'That email already has an account here.',
      invalid_email: "That doesn't look like an email address.",
      invalid_code: "That code isn't right. Check the email and try again.",
      code_expired: 'That code has expired. Send a new one.',
    },
    statusMessages: { 429: 'Too many tries. Please wait a while and try again.' },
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

  const onSend = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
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

  const onVerify = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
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
    <section className="space-y-3 rounded-2xl bg-card p-6 border-edge">
      <h2 className="text-lg font-semibold text-foreground">Sign-in email</h2>
      <p className="text-sm text-muted-foreground">
        You sign in as <span className="text-foreground">{email}</span>.
      </p>
      {sentTo === null ? (
        <form
          onSubmit={(ev) => {
            void onSend(ev);
          }}
          className="space-y-3"
        >
          <div>
            <Label htmlFor="settings-new-email" className="mb-1 block text-foreground">
              New email
            </Label>
            <input
              id="settings-new-email"
              type="email"
              autoComplete="email"
              required
              maxLength={254}
              value={newEmail}
              onChange={(e) => {
                setNewEmail(e.target.value);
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
          <Button type="submit" variant="outline" disabled={busy || !newEmail.trim()}>
            {busy ? 'Sending…' : 'Send a code'}
          </Button>
        </form>
      ) : (
        <form
          onSubmit={(ev) => {
            void onVerify(ev);
          }}
          className="space-y-3"
        >
          <div>
            <Label htmlFor="settings-email-code" className="mb-1 block text-foreground">
              Code sent to {sentTo}
            </Label>
            <input
              id="settings-email-code"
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
              {busy ? 'Checking…' : 'Change email'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setSentTo(null);
                setError('');
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
