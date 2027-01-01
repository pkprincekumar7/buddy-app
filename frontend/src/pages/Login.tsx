import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { COUNTRIES } from '@/lib/countries';
import { afterSignIn } from '@/lib/authPaths';
import { deviceCountryGuess } from '@/lib/countryGuess';
import {
  initialChoice,
  knownLocation,
  rememberedChoice,
  signInErrorMessage,
  startSignIn,
} from '@/lib/signIn';

// The sign-in screen (docs/cognito-auth-plan.md 4.1): the country picks the location, and so
// the user pool, then the browser goes to that location's managed login (lib/signIn.ts), which
// offers password, passkey and Google. Accounts are by invitation (4.2), so there's no sign-up.
// The invitation email links here with its pool's location (`/Login?location=eu`), and the
// country starts on a guess from the browser (lib/countryGuess.ts), so a first sign-in usually
// needs no choosing; the person can always change it (initialChoice in lib/signIn.ts).

const countryName = (code: string): string => COUNTRIES.find((c) => c.code === code)?.label ?? code;

export default function Login() {
  const location = useLocation();
  const [params] = useSearchParams();
  // Worked out once: with a country settled, the picker opens only on "Signed up in another
  // region?".
  const [initial] = useState(() =>
    initialChoice(rememberedChoice(), knownLocation(params.get('location')), deviceCountryGuess()),
  );
  const [country, setCountry] = useState(initial.country);
  const [choosing, setChoosing] = useState(initial.choosing);
  const [error, setError] = useState('');
  const [leaving, setLeaving] = useState(false);
  const authError = signInErrorMessage(params.get('auth_error'));

  // Back from managed login with the browser's Back button (a page restored from the cache):
  // the button works again.
  useEffect(() => {
    const onShow = (ev: PageTransitionEvent) => {
      if (ev.persisted) setLeaving(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const onSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!country) {
      setError('Please choose your country.');
      return;
    }
    setLeaving(true);
    // Only an in-app page is kept (afterSignIn), never the sign-in screen itself.
    const from = afterSignIn(location.state, '');
    startSignIn(country, from || undefined);
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background p-6">
      <div className="w-full max-w-md rounded-2xl bg-card p-8 border-edge">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-gradient-to-br from-primary-medium to-success">
            <span className="text-lg font-bold text-white">LP</span>
          </div>
          <h1 className="text-2xl font-bold text-foreground">Sign in to Superpower</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Accounts are by invitation. Sign in with the country you were invited from.
          </p>
        </div>

        {authError && (
          <p role="alert" className="mb-4 text-sm text-error-strong">
            {authError}
          </p>
        )}

        <form onSubmit={onSubmit} className="space-y-4">
          {choosing ? (
            <div>
              <Label htmlFor="signin-country" className="mb-1 block text-foreground">
                Country
              </Label>
              <select
                id="signin-country"
                required
                value={country}
                onChange={(e) => {
                  setCountry(e.target.value);
                  setError('');
                }}
                className="form-input"
              >
                <option value="" disabled>
                  Select your country…
                </option>
                {COUNTRIES.map(({ code, label }) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                Your country decides where your account is kept, to follow local privacy laws.
              </p>
            </div>
          ) : (
            <p className="text-center text-sm text-muted-foreground">
              Signing in from <span className="text-foreground">{countryName(country)}</span>.{' '}
              <button
                type="button"
                onClick={() => setChoosing(true)}
                className="font-medium text-primary underline-offset-2 hover:underline"
              >
                Signed up in another region?
              </button>
            </p>
          )}
          {error ? <p className="text-sm text-error-strong">{error}</p> : null}
          <Button type="submit" variant="action" className="w-full" disabled={leaving}>
            {leaving ? 'Opening sign-in…' : 'Continue to sign in'}
          </Button>
        </form>
      </div>
    </div>
  );
}
