import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { account, type Mfa } from '@/api/account';
import { Button } from '@/components/ui/button';
import { httpErrorMessage } from '@/lib/apiError';
import { authUrl } from '@/lib/signIn';
import { cn } from '@/lib/utils';
import AuthenticatorApp from './AuthenticatorApp';

// Sign-in and security (docs/cognito-auth-plan.md phase 3, 13.1): passkeys are added on managed
// login's own page, through the edge's `GET /auth/passkey`, which knows the session's location;
// the email code at sign-in is `GET` / `PUT /users/me/mfa`, and the authenticator app (TOTP)
// is set up in AuthenticatorApp.tsx.

const MFA_KEY = ['account', 'mfa'] as const;

export default function SecuritySection() {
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
          statusMessages: { 429: 'Too many changes. Please wait a while and try again.' },
        }),
      );
    },
  });

  const on = mfa.data?.email ?? false;
  const busy = mfa.isPending || setEmail.isPending;

  return (
    <section className="space-y-4 rounded-2xl bg-card p-6 border-edge">
      <h2 className="text-lg font-semibold text-foreground">Sign-in and security</h2>

      <div className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">Passkeys</h3>
        <p className="text-sm text-muted-foreground">
          Sign in with your fingerprint, face or screen lock instead of your password. You'll add it
          on the sign-in page, and come back here.
        </p>
        <Button asChild variant="outline">
          {/* A page visit, not a fetch: the edge redirects to managed login. */}
          <a href={authUrl('passkey')}>Add a passkey</a>
        </Button>
      </div>

      <div className="flex items-start justify-between gap-4 pt-2">
        <div className="space-y-1">
          <h3 id="email-code-label" className="text-sm font-medium text-foreground">
            Email code at sign-in
          </h3>
          <p id="email-code-help" className="text-sm text-muted-foreground">
            Each time you sign in with your password, we'll also email you a code to type in. While
            it's on, sign-in won't offer your passkey.
          </p>
          {mfa.isError && (
            <p role="alert" className="text-sm text-error-strong">
              Couldn't load this setting.{' '}
              <button type="button" className="underline" onClick={() => void mfa.refetch()}>
                Try again
              </button>
            </p>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="email-code-label"
          aria-describedby="email-code-help"
          disabled={busy || mfa.isError}
          onClick={() => setEmail.mutate(!on)}
          className={cn(
            'relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50',
            on ? 'bg-primary-action' : 'bg-surface-input border-edge-md',
          )}
        >
          <span
            aria-hidden
            className={cn(
              'inline-block size-5 rounded-full bg-foreground transition-transform',
              on ? 'translate-x-5' : 'translate-x-0.5',
            )}
          />
        </button>
      </div>

      <AuthenticatorApp
        on={mfa.data?.totp ?? false}
        disabled={mfa.isPending || mfa.isError}
        onSaved={(saved) => queryClient.setQueryData(MFA_KEY, saved)}
      />
    </section>
  );
}
