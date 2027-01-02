// The account, through the users service (docs/api.md, "Users"), as the web app's
// (frontend/src/api/account.ts): who is signed in (`GET /users/me`), the first-run step, the
// profile and preferences, the email change, the export, the email code and the authenticator
// app at sign-in, signing
// out everywhere and deleting the account. Signing in and out themselves are the session's (api/session.ts).

import type { components as UsersComponents } from './generated/users';
import { services, unwrap } from './services';
import { dispatchAuthExpired, isSessionEnded } from './client';
import { ApiError } from './errors';
import { ensureRefreshed } from './session';

type UsersSchemas = UsersComponents['schemas'];

/** The signed-in account: `profile` and `preferences` are null before the first-run step. */
export type CurrentUser = UsersSchemas['Account'];
export type Profile = UsersSchemas['Profile'];
export type ProfilePatch = UsersSchemas['ProfilePatch'];
export type Preferences = UsersSchemas['Preferences'];
export type OnboardingIn = UsersSchemas['OnboardingIn'];
export type ConsentType = OnboardingIn['consents'][number]['type'];
export type AccountExport = UsersSchemas['AccountExport'];
/** Whether sign-in asks for a code sent to the email, or from an authenticator app (phase 3). */
export type Mfa = UsersSchemas['MfaOut'];
/** A new authenticator app's secret: the key to type in, and the `otpauth://` link. */
export type TotpSetup = UsersSchemas['TotpSetupOut'];

const ME = { params: { path: { user_id: 'me' } } };

export const account = {
  current: (): Promise<CurrentUser> =>
    unwrap(services.users.GET('/api/v1/users/me')),

  /** The first-run step (4.8), then a refresh: the new access token carries `onboarded`. */
  async completeOnboarding(body: OnboardingIn): Promise<CurrentUser> {
    const done = await unwrap(
      services.users.PUT('/api/v1/users/me/onboarding', { body }),
    );
    try {
      await ensureRefreshed();
    } catch (err) {
      // The session ended meanwhile: the sign-in screen, as for any other call's refresh.
      if (isSessionEnded(err)) {
        dispatchAuthExpired();
        throw err;
      }
      // Saved, but no new token (Amplify or the network failed): what the web's edge says
      // for the same failure, so the step can say the answers were kept.
      throw new ApiError(503, {
        code: 'refresh_unavailable',
        msg: "Couldn't refresh the session",
      });
    }
    return done;
  },

  /** Revoke every refresh token of the account, on every device. */
  async signOutEverywhere(): Promise<void> {
    await unwrap(services.users.POST('/api/v1/users/me/signout-everywhere'));
  },

  async deleteAccount(confirmEmail: string): Promise<void> {
    await unwrap(
      services.users.DELETE('/api/v1/users/me', {
        body: { confirm_email: confirmEmail },
      }),
    );
  },

  /** Withdraw consent to the children's data: every child and their data are deleted. */
  async withdrawChildData(): Promise<void> {
    await unwrap(services.users.DELETE('/api/v1/users/me/consents/child_data'));
  },

  /** Withdraw permission to use AI (C-05): nothing is deleted, but every service refuses the
   *  account until the first-run step asks for it again. */
  async withdrawAiProcessing(): Promise<void> {
    await unwrap(
      services.users.DELETE('/api/v1/users/me/consents/ai_processing'),
    );
  },

  mfa: {
    get: (): Promise<Mfa> => unwrap(services.users.GET('/api/v1/users/me/mfa')),
    /** Turn the email code at sign-in on or off. */
    setEmail: (email: boolean): Promise<Mfa> =>
      unwrap(services.users.PUT('/api/v1/users/me/mfa', { body: { email } })),
    totp: {
      /** A new secret for the app; sign-in doesn't ask for its codes until `verify`. */
      start: (): Promise<TotpSetup> =>
        unwrap(services.users.POST('/api/v1/users/me/mfa/totp')),
      /** The app's first code: sign-in then asks for its codes. */
      verify: (code: string): Promise<Mfa> =>
        unwrap(
          services.users.POST('/api/v1/users/me/mfa/totp/verify', {
            body: { code },
          }),
        ),
      remove: (): Promise<Mfa> =>
        unwrap(services.users.DELETE('/api/v1/users/me/mfa/totp')),
    },
  },

  email: {
    /** Cognito sends a code to `email`; the old address stays until it's verified. */
    async change(email: string): Promise<void> {
      await unwrap(
        services.users.POST('/api/v1/users/me/email', { body: { email } }),
      );
    },
    verify: async (code: string): Promise<string> =>
      (
        await unwrap(
          services.users.POST('/api/v1/users/me/email/verify', {
            body: { code },
          }),
        )
      ).email,
  },

  /** A copy of all the account's data (4.6). */
  export: (): Promise<AccountExport> =>
    unwrap(services.users.GET('/api/v1/users/me/export')),

  profile: {
    get: (): Promise<Profile> =>
      unwrap(services.users.GET('/api/v1/users/{user_id}/profile', ME)),
    update: (patch: ProfilePatch): Promise<Profile> =>
      unwrap(
        services.users.PATCH('/api/v1/users/{user_id}/profile', {
          ...ME,
          body: patch,
        }),
      ),
  },

  preferences: {
    get: (): Promise<Preferences> =>
      unwrap(services.users.GET('/api/v1/users/{user_id}/preferences', ME)),
    patch: (patch: { tts_enabled: boolean }): Promise<Preferences> =>
      unwrap(
        services.users.PATCH('/api/v1/users/{user_id}/preferences', {
          ...ME,
          body: patch,
        }),
      ),
  },
};

/** The profile's first name, for greetings ("Hi Sarah"). */
export function firstName(
  user: { profile?: Profile | null } | null | undefined,
): string | null {
  const name = user?.profile?.first_name?.trim();
  return name === undefined || name === '' ? null : name; // an empty name is no name
}

/** First and last name, for the header and the account menu. */
export function displayName(
  user: { profile?: Profile | null } | null | undefined,
): string | null {
  const profile = user?.profile;
  if (!profile) return null;
  const name = [profile.first_name, profile.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return name === '' ? null : name;
}
