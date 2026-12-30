import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { account, type ConsentType } from '@/api/account';
import { isSessionEnded } from '@/api/client';
import { ApiError } from '@/api/errors';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Pressable } from '@/components/ui/pressable';
import AuthScreen from '@/components/auth/AuthScreen';
import CountrySelect from '@/components/auth/CountrySelect';
import FormInput from '@/components/auth/FormInput';
import CheckRow from '@/components/account/CheckRow';
import DataSection from '@/components/account/DataSection';
import DeleteAccountSection from '@/components/account/DeleteAccountSection';
import { useAuth } from '@/lib/AuthContext';
import { httpErrorMessage } from '@/lib/apiError';
import { COUNTRIES } from '@/lib/countries';
import { locationOf, rememberedChoice } from '@/lib/signIn';

// The first-run step (docs/cognito-auth-plan.md 4.8), as the web's (frontend/src/pages/FirstRun.tsx):
// before anything else, the country, the names and address, the adult-and-guardian
// confirmation and the three consents, sent as `PUT /users/me/onboarding`. The tokens are then
// refreshed, as the new access token carries the `onboarded` claim every other service checks.

/** Each location's name, for "You signed in to the … region". */
const REGION_NAMES: Record<string, string> = {
  apac: 'Asia-Pacific',
  br: 'Brazil and South America',
  eu: 'Europe and Africa',
  in: 'India',
  me: 'Middle East',
  us: 'North and Central America',
};

const CONSENTS: { type: ConsentType; label: string }[] = [
  { type: 'terms', label: 'I accept the terms of use.' },
  { type: 'privacy', label: 'I have read the privacy notice.' },
  {
    type: 'child_data',
    label:
      "I agree to Superpower processing my child's details to give me its guidance.",
  },
];

const NAMES = [
  {
    key: 'first_name',
    label: 'First name',
    autoComplete: 'given-name',
    required: true,
  },
  {
    key: 'middle_name',
    label: 'Middle name',
    autoComplete: 'additional-name',
    required: false,
  },
  {
    key: 'last_name',
    label: 'Last name',
    autoComplete: 'family-name',
    required: false,
  },
] as const;

type NameKey = (typeof NAMES)[number]['key'];

const NO_CONSENTS: Record<ConsentType, boolean> = {
  terms: false,
  privacy: false,
  child_data: false,
};

export default function FirstRun() {
  const { user, logout, checkAppState, finishFirstRun } = useAuth();
  const location = user?.location ?? '';
  const countries = COUNTRIES.filter(c => locationOf(c.code) === location);
  const offered = (code: string | null | undefined): code is string =>
    !!code && countries.some(c => c.code === code);
  const [country, setCountry] = useState(
    offered(user?.country_code) ? user.country_code : '',
  );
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
  const [accepted, setAccepted] = useState(NO_CONSENTS);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // The sign-in screen's country, when the account has none yet and it's in this location.
  useEffect(() => {
    if (country) return;
    let live = true;
    void rememberedChoice().then(choice => {
      if (live && choice && countries.some(c => c.code === choice.country)) {
        setCountry(choice.country);
      }
    });
    return () => {
      live = false;
    };
    // Once, on the first render: a country chosen here afterwards is kept.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!user) return null;
  const versions = user.consent_versions;

  const onSubmit = async () => {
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
    const consents = CONSENTS.map(({ type }) => ({
      type,
      version: versions[type] ?? '',
    }));
    if (consents.some(c => !c.version)) {
      setError("We couldn't load the current terms. Please try again.");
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
        setAccepted(NO_CONSENTS);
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
              "Saved, but we couldn't reach the sign-in service. Check your connection and press Continue again.",
          },
        }),
      );
    }
  };

  return (
    <AuthScreen>
      <View className="mb-6 items-center">
        <Text
          accessibilityRole="header"
          className="text-center text-2xl font-bold text-foreground"
        >
          Welcome to Superpower
        </Text>
        <Text className="mt-1 text-center text-sm text-muted-foreground">
          A few details before you start. You signed in to the{' '}
          <Text className="text-foreground">
            {REGION_NAMES[location] ?? location}
          </Text>{' '}
          region as {user.email}.
        </Text>
      </View>

      <View className="gap-4">
        <View>
          <Label nativeID="firstrun-country" className="mb-1 text-foreground">
            Country
          </Label>
          <CountrySelect
            testID="firstrun-country"
            options={countries}
            value={country}
            onChange={setCountry}
            disabled={busy}
          />
        </View>

        {NAMES.map(({ key, label, autoComplete, required }) => (
          <View key={key}>
            <Label
              nativeID={`firstrun-${key}`}
              className="mb-1 text-foreground"
            >
              {label}
              {!required ? (
                <Text className="text-muted-foreground"> (optional)</Text>
              ) : null}
            </Label>
            <FormInput
              testID={`firstrun-${key}`}
              accessibilityLabel={required ? label : `${label} (optional)`}
              accessibilityLabelledBy={`firstrun-${key}`}
              autoComplete={autoComplete}
              maxLength={100}
              value={names[key]}
              onChangeText={text => setNames(n => ({ ...n, [key]: text }))}
            />
          </View>
        ))}

        <View className="gap-2">
          <Text className="mb-1 text-sm text-foreground">
            Address <Text className="text-muted-foreground">(optional)</Text>
          </Text>
          {address.map((line, index) => (
            <FormInput
              key={index}
              testID={`firstrun-address-${index + 1}`}
              accessibilityLabel={`Address line ${index + 1}`}
              maxLength={200}
              value={line}
              onChangeText={text =>
                setAddress(lines =>
                  lines.map((l, i) => (i === index ? text : l)),
                )
              }
            />
          ))}
        </View>

        <View className="gap-3">
          <Text className="mb-1 text-sm text-foreground">Please confirm</Text>
          <CheckRow
            checked={adult}
            onChange={setAdult}
            disabled={busy}
            label="I am an adult, and the parent or guardian of the children I add."
          />
          {CONSENTS.map(({ type, label }) => (
            <CheckRow
              key={type}
              checked={accepted[type]}
              onChange={on => setAccepted(a => ({ ...a, [type]: on }))}
              disabled={busy}
              label={label}
              note={versions[type] ? `(version ${versions[type]})` : undefined}
            />
          ))}
        </View>

        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-error-strong">
            {error}
          </Text>
        ) : null}
        <Button
          variant="action"
          className="w-full"
          disabled={busy}
          accessibilityLabel="Continue"
          onPress={() => {
            void onSubmit();
          }}
        >
          {busy ? 'Saving…' : 'Continue'}
        </Button>
      </View>

      <View className="mt-6 flex-row flex-wrap items-center justify-center">
        <Text className="text-sm text-muted-foreground">
          Not you, or the wrong region?{' '}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sign out"
          onPress={() => {
            void logout();
          }}
        >
          <Text className="text-sm font-medium text-primary">Sign out</Text>
        </Pressable>
      </View>

      {/* Access and erasure don't wait for the step (or for consent given again after a
          withdrawal): the users service allows both before it. */}
      <View className="mt-8 gap-4">
        <DataSection />
        <DeleteAccountSection />
      </View>
    </AuthScreen>
  );
}
