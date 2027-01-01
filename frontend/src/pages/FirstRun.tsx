import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { account, type ConsentType } from '@/api/account';
import { ApiError } from '@/api/errors';
import { isSessionEnded } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import DataSection from '@/components/account/DataSection';
import DeleteAccountSection from '@/components/account/DeleteAccountSection';
import { useAuth } from '@/lib/AuthContext';
import { httpErrorMessage } from '@/lib/apiError';
import { AI_NOT_SENT, AI_PROVIDERS, AI_SENT } from '@/lib/aiProcessing';
import { COUNTRIES } from '@/lib/countries';
import { locationOf, rememberedChoice } from '@/lib/signIn';

// The first-run step (docs/cognito-auth-plan.md 4.8): before anything else, the country, the
// names and address, the adult-and-guardian confirmation and the three consents, sent as
// `PUT /users/me/onboarding`. The tokens are then refreshed, as the new access token carries
// the `onboarded` claim every other service checks. It is two screens: the details and the
// statements, then the AI permission (docs/compliance.md C-05), which has no tick box: pressing
// "Allow and continue" is the consent, so it can't be given by a box ticked in passing.

/** Each location's name, for "You signed in to the … region". */
const REGION_NAMES: Record<string, string> = {
  apac: 'Asia-Pacific',
  br: 'Brazil and South America',
  eu: 'Europe and Africa',
  in: 'India',
  me: 'Middle East',
  us: 'North and Central America',
};

/** The consents ticked on the first screen. */
type TickedConsent = Exclude<ConsentType, 'ai_processing'>;

const CONSENTS: { type: TickedConsent; label: string }[] = [
  { type: 'terms', label: 'I accept the terms of use.' },
  { type: 'privacy', label: 'I have read the privacy notice.' },
  {
    type: 'child_data',
    label: "I agree to Superpower processing my child's details to give me its guidance.",
  },
];

/** Asked on its own screen; the button there is the acceptance. */
const AI_CONSENT: ConsentType = 'ai_processing';

const NONE_ACCEPTED = { terms: false, privacy: false, child_data: false };

const NAMES = [
  { key: 'first_name', label: 'First name', autoComplete: 'given-name', required: true },
  { key: 'middle_name', label: 'Middle name', autoComplete: 'additional-name', required: false },
  { key: 'last_name', label: 'Last name', autoComplete: 'family-name', required: false },
] as const;

type NameKey = (typeof NAMES)[number]['key'];

export default function FirstRun() {
  const { user, logout, checkAppState, finishFirstRun } = useAuth();
  const location = user?.location ?? '';
  const countries = COUNTRIES.filter((c) => locationOf(c.code) === location);
  const prefill = [user?.country_code, rememberedChoice()?.country].find(
    (code): code is string => !!code && countries.some((c) => c.code === code),
  );
  const [country, setCountry] = useState(prefill ?? '');
  // A profile already saved (a step whose save failed half-way, or one shown again after a
  // withdrawal) fills the form; the consents are always asked again.
  const profile = user?.profile;
  const [names, setNames] = useState<Record<NameKey, string>>({
    first_name: profile?.first_name ?? '',
    middle_name: profile?.middle_name ?? '',
    last_name: profile?.last_name ?? '',
  });
  const [address, setAddress] = useState([
    profile?.address_line_one ?? '',
    profile?.address_line_two ?? '',
    profile?.address_line_three ?? '',
  ]);
  const [adult, setAdult] = useState(false);
  const [accepted, setAccepted] = useState<Record<TickedConsent, boolean>>(NONE_ACCEPTED);
  const [step, setStep] = useState<'details' | 'ai'>('details');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // The button pressed goes away with its screen: focus moves to the new screen's heading (or
  // the first field), so a keyboard or screen reader user isn't left at the top of the page.
  const aiHeading = useRef<HTMLHeadingElement>(null);
  const firstField = useRef<HTMLSelectElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current) {
      moved.current = true;
      return;
    }
    (step === 'ai' ? aiHeading.current : firstField.current)?.focus();
  }, [step]);

  if (!user) return null;
  const versions = user.consent_versions;

  /** The first screen: checked here, sent with the AI permission. */
  const onDetails = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    setError('');
    if (!country) {
      setError('Please choose your country.');
      return;
    }
    if (!names.first_name.trim()) {
      setError('Please enter your first name.');
      return;
    }
    if (!adult || CONSENTS.some(({ type }) => !accepted[type])) {
      setError('Please confirm each statement to continue.');
      return;
    }
    setStep('ai');
  };

  const onAllow = async () => {
    setError('');
    const consents = [...CONSENTS.map(({ type }) => type), AI_CONSENT].map((type) => ({
      type,
      version: versions[type] ?? '',
    }));
    if (consents.some((c) => !c.version)) {
      setError("We couldn't load the current terms. Please reload the page.");
      return;
    }
    const optional = (value: string) => value.trim() || null;
    setBusy(true);
    try {
      await account.completeOnboarding({
        country_code: country,
        first_name: names.first_name.trim(),
        middle_name: optional(names.middle_name),
        last_name: optional(names.last_name),
        address_line_one: optional(address[0] ?? ''),
        address_line_two: optional(address[1] ?? ''),
        address_line_three: optional(address[2] ?? ''),
        adult_and_guardian: true,
        consents,
      });
      await finishFirstRun();
    } catch (e) {
      setBusy(false);
      // The session ended: the app is on its way to the sign-in screen (api/account.ts).
      if (isSessionEnded(e)) return;
      // New terms came into force while the form was open: read them again, and ask for
      // each acceptance again (a tick given for the old version isn't consent to the new).
      if (e instanceof ApiError && e.code === 'consent_outdated') {
        setAccepted(NONE_ACCEPTED);
        setStep('details');
        await checkAppState({ withLoading: false });
      }
      setError(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: "Couldn't save. Please try again.",
          codeMessages: {
            country_not_in_location:
              "That country isn't in the region you signed in to. Sign out and choose your country again.",
            consent_outdated:
              'The terms have just been updated. Please read and accept them again.',
            consents_required: 'Please accept each of the statements.',
            refresh_unavailable:
              "Saved, but we couldn't reach the sign-in service. Check your connection and press Allow and continue again.",
          },
        }),
      );
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background p-6">
      <div className="w-full max-w-md rounded-2xl bg-card p-8 border-edge">
        <div className="mb-6 text-center">
          <h1 className="text-2xl font-bold text-foreground">Welcome to Superpower</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            A few details before you start. You signed in to the{' '}
            <span className="text-foreground">{REGION_NAMES[location] ?? location}</span> region as{' '}
            {user.email}.
          </p>
        </div>

        {step === 'ai' ? (
          <section aria-labelledby="firstrun-ai" className="space-y-4">
            <h2
              id="firstrun-ai"
              ref={aiHeading}
              tabIndex={-1}
              className="text-lg font-semibold text-foreground outline-none"
            >
              Allow Superpower to use AI
            </h2>
            <p className="text-sm text-foreground">
              Superpower's guidance (the personality profile, growth questions and recommendations,
              the Life Pathway, the plans and the observations) is written by AI from{' '}
              {AI_PROVIDERS.join(', ').replace(/, ([^,]*)$/, ' or $1')}. The app can't be used
              without it.
            </p>
            <div>
              <p className="text-sm font-medium text-foreground">What they receive</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                {AI_SENT.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
            <div>
              <p className="text-sm font-medium text-foreground">What they never receive</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                {AI_NOT_SENT.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
            <p className="text-sm text-muted-foreground">
              AI can be wrong: each piece of AI content is labelled, and you can report it. You can
              withdraw this permission in your account at any time; nothing is deleted, and the app
              asks again before you use it.
              {versions[AI_CONSENT] && <> (version {versions[AI_CONSENT]})</>}
            </p>
            {error ? (
              <p role="alert" className="text-sm text-error-strong">
                {error}
              </p>
            ) : null}
            <Button
              type="button"
              variant="action"
              className="w-full"
              disabled={busy}
              onClick={() => {
                void onAllow();
              }}
            >
              {busy ? 'Saving…' : 'Allow and continue'}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={busy}
              onClick={() => {
                setError('');
                setStep('details');
              }}
            >
              Back
            </Button>
          </section>
        ) : (
          <form onSubmit={onDetails} className="space-y-4">
            <div>
              <Label htmlFor="firstrun-country" className="mb-1 block text-foreground">
                Country
              </Label>
              <select
                id="firstrun-country"
                ref={firstField}
                required
                value={country}
                onChange={(e) => setCountry(e.target.value)}
                className="form-input"
              >
                <option value="" disabled>
                  Select your country…
                </option>
                {countries.map(({ code, label }) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            {NAMES.map(({ key, label, autoComplete, required }) => (
              <div key={key}>
                <Label htmlFor={`firstrun-${key}`} className="mb-1 block text-foreground">
                  {label}
                  {!required && <span className="text-muted-foreground"> (optional)</span>}
                </Label>
                <input
                  id={`firstrun-${key}`}
                  type="text"
                  autoComplete={autoComplete}
                  required={required}
                  maxLength={100}
                  value={names[key]}
                  onChange={(e) => setNames((n) => ({ ...n, [key]: e.target.value }))}
                  className="form-input"
                />
              </div>
            ))}

            <fieldset className="space-y-2">
              <legend className="mb-3 text-sm text-foreground">
                Address <span className="text-muted-foreground">(optional)</span>
              </legend>
              {address.map((line, index) => (
                <input
                  key={index}
                  aria-label={`Address line ${index + 1}`}
                  type="text"
                  autoComplete={`address-line${index + 1}`}
                  maxLength={200}
                  value={line}
                  onChange={(e) =>
                    setAddress((lines) => lines.map((l, i) => (i === index ? e.target.value : l)))
                  }
                  className="form-input"
                />
              ))}
            </fieldset>

            <fieldset className="space-y-3">
              <legend className="mb-3 text-sm text-foreground">Please confirm</legend>
              <label className="flex items-start gap-3 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={adult}
                  onChange={(e) => setAdult(e.target.checked)}
                  className="mt-1"
                />
                <span>I am an adult, and the parent or guardian of the children I add.</span>
              </label>
              {CONSENTS.map(({ type, label }) => (
                <label key={type} className="flex items-start gap-3 text-sm text-foreground">
                  <input
                    type="checkbox"
                    checked={accepted[type]}
                    onChange={(e) => setAccepted((a) => ({ ...a, [type]: e.target.checked }))}
                    className="mt-1"
                  />
                  <span>
                    {label}
                    {versions[type] && (
                      <span className="text-muted-foreground"> (version {versions[type]})</span>
                    )}
                  </span>
                </label>
              ))}
            </fieldset>

            {error ? (
              <p role="alert" className="text-sm text-error-strong">
                {error}
              </p>
            ) : null}
            <Button type="submit" variant="action" className="w-full">
              Continue
            </Button>
          </form>
        )}

        <p className="mt-6 text-center text-sm text-muted-foreground">
          Not you, or the wrong region?{' '}
          <button
            type="button"
            onClick={logout}
            className="font-medium text-primary underline-offset-2 hover:underline"
          >
            Sign out
          </button>
        </p>

        {/* Access and erasure don't wait for the step (or for consent given again after a
            withdrawal): the users service allows both before it. */}
        <div className="mt-8 space-y-4">
          <DataSection />
          <DeleteAccountSection />
        </div>
      </div>
    </div>
  );
}
