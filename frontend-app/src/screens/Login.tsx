import React, { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useAuth } from '@/lib/AuthContext';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Pressable } from '@/components/ui/pressable';
import { COUNTRIES } from '@/lib/countries';
import { deviceCountryGuess } from '@/lib/countryGuess';
import { env } from '@/lib/env';
import {
  initialChoice,
  locationOf,
  rememberChoice,
  rememberedChoice,
  signInErrorMessage,
} from '@/lib/signIn';
import AuthScreen from '@/components/auth/AuthScreen';
import AuthCardHeader from '@/components/auth/AuthCardHeader';
import CountrySelect from '@/components/auth/CountrySelect';
import FormInput from '@/components/auth/FormInput';

// The sign-in screen (docs/cognito-auth-plan.md 4.1), as the web's (frontend/src/pages/Login.tsx):
// the country picks the location, and so the user pool, then managed login opens in the system
// browser (api/session.ts), which offers password, passkey and Google. Accounts are by
// invitation (4.2), so there's no sign-up. A build with LOCAL_SIGNIN=1 (the Maestro test build,
// a local build) asks for the email and password here instead: the local stack has no managed
// login. The country starts on a guess from the device (lib/countryGuess.ts), for the person to
// confirm; the invitation email's link opens the web app, so there's no invited location here.

const countryName = (code: string): string =>
  COUNTRIES.find(c => c.code === code)?.label ?? code;

export default function Login() {
  const { signIn } = useAuth();
  // The Maestro test build guesses nothing, so its flows don't depend on the machine.
  const [guess] = useState(() => (env.E2E ? undefined : deviceCountryGuess()));
  const [country, setCountry] = useState(
    () => initialChoice(null, undefined, guess).country,
  );
  // With a country remembered, the picker opens only on "Signed up in another region?".
  const [choosing, setChoosing] = useState(true);
  // Set once the person picks: a remembered country read later doesn't replace their pick.
  const picked = useRef(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void rememberedChoice().then(choice => {
      // Not over a country chosen while this was read.
      if (!live || !choice || picked.current) return;
      const start = initialChoice(choice, undefined, guess);
      setCountry(start.country);
      setChoosing(start.choosing);
    });
    return () => {
      live = false;
    };
  }, [guess]);

  const onSubmit = async () => {
    // The password field's Go key can send it again while the first is under way.
    if (busy) return;
    const location = country ? locationOf(country) : undefined;
    if (!location) {
      setError('Please choose your country.');
      return;
    }
    if (env.LOCAL_SIGNIN && (!email.trim() || !password)) {
      setError('Give your email and password.');
      return;
    }
    setError('');
    setBusy(true);
    await rememberChoice(country);
    try {
      await signIn(
        location,
        env.LOCAL_SIGNIN ? { email: email.trim(), password } : undefined,
      );
    } catch (e) {
      console.warn('[Login] Sign-in failed:', e);
      setError(signInErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthScreen>
      <AuthCardHeader
        title="Sign in to Superpower"
        subtitle="Accounts are by invitation. Sign in with the country you were invited from."
      />
      <View className="gap-4">
        {choosing ? (
          <View>
            <Label nativeID="signin-country" className="mb-1 text-foreground">
              Country
            </Label>
            <CountrySelect
              testID="signin-country"
              value={country}
              onChange={code => {
                picked.current = true;
                setCountry(code);
                setError('');
              }}
              disabled={busy}
            />
            <Text className="mt-1 text-xs text-muted-foreground">
              Your country decides where your account is kept, to follow local
              privacy laws.
            </Text>
          </View>
        ) : (
          <View className="flex-row flex-wrap items-center justify-center">
            <Text className="text-center text-sm text-muted-foreground">
              Signing in from{' '}
              <Text className="text-foreground">{countryName(country)}</Text>
              .{' '}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Signed up in another region?"
              onPress={() => setChoosing(true)}
            >
              <Text className="text-sm font-medium text-primary">
                Signed up in another region?
              </Text>
            </Pressable>
          </View>
        )}

        {env.LOCAL_SIGNIN ? (
          <>
            <View>
              <Label nativeID="login-email" className="mb-1 text-foreground">
                Email
              </Label>
              <FormInput
                testID="login-email"
                accessibilityLabel="Email"
                accessibilityLabelledBy="login-email"
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="username"
                textContentType="username"
                returnKeyType="next"
                value={email}
                onChangeText={setEmail}
              />
            </View>
            <View>
              <Label nativeID="login-password" className="mb-1 text-foreground">
                Password
              </Label>
              <FormInput
                testID="login-password"
                accessibilityLabel="Password"
                accessibilityLabelledBy="login-password"
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="current-password"
                textContentType="password"
                returnKeyType="go"
                value={password}
                onChangeText={setPassword}
                onSubmitEditing={() => {
                  void onSubmit();
                }}
              />
            </View>
          </>
        ) : null}

        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-error-strong">
            {error}
          </Text>
        ) : null}
        <Button
          variant="action"
          className="w-full"
          disabled={busy}
          testID="login-submit"
          accessibilityLabel="Continue to sign in"
          onPress={() => {
            void onSubmit();
          }}
        >
          {busy ? 'Opening sign-in…' : 'Continue to sign in'}
        </Button>
      </View>
    </AuthScreen>
  );
}
