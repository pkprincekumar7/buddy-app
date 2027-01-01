import type { Page } from '@playwright/test';
import {
  CHILD_ID,
  CONSENT_VERSIONS,
  aChild,
  aPersonality,
  aUserAccount,
  someObservations,
} from './data/builders';
import { expect, test } from './fixtures';

// Signing in and out, the first-run step, and Discover's profile (e2e/FLOWS.md, AUTH-01 to
// AUTH-04, AUTH-07 to AUTH-09, DIS-02, DIS-03). Sign-in is the edge's (lib/signIn.ts): the
// fixture answers `/auth/signin` by coming straight back signed in, as managed login and
// `/auth/callback` would, or with `/?auth_error=…` (e2e/fixtures.ts, `api.edge`).

const C = CHILD_ID;

async function chooseCountry(page: Page, country: string): Promise<void> {
  await page.getByLabel('Country').selectOption({ label: country });
  await page.getByRole('button', { name: 'Continue to sign in' }).click();
}

test.describe('signing in', () => {
  test.beforeEach(({ api }) => {
    api.use('signedOut');
  });

  test("AUTH-01 the country picks the location, and that location's sign-in opens", async ({
    api,
    page,
  }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/Login$/);
    await chooseCountry(page, 'France');
    // The edge comes back to `/`, which is Home.
    await expect(page).toHaveURL('/');
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    expect(api.edge.signIns).toEqual(['eu']);
  });

  test('AUTH-01 the country is remembered; another region can still be chosen', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    api.use('signedOut');
    await page.goto('/Login');
    await expect(page.getByText('Signing in from India.')).toBeVisible();
    await expect(page.getByLabel('Country')).toHaveCount(0);
    await page.getByRole('button', { name: 'Signed up in another region?' }).click();
    await chooseCountry(page, 'Brazil');
    expect(api.edge.signIns).toEqual(['in', 'br']);
  });

  test('AUTH-02 a failed sign-in says to check the country', async ({ api, page }) => {
    api.edge.signInError = 'signin_failed';
    await page.goto('/Login');
    await chooseCountry(page, 'Germany');
    await expect(page).toHaveURL(/\/Login\?auth_error=signin_failed$/);
    await expect(page.getByRole('alert')).toHaveText(
      "Sign-in didn't work. Make sure you chose the country you signed up with.",
    );
    await expect(page.getByRole('button', { name: 'Signed up in another region?' })).toBeVisible();
  });

  test('AUTH-02 a cancelled sign-in says so', async ({ api, page }) => {
    api.edge.signInError = 'cancelled';
    await page.goto('/Login');
    await chooseCountry(page, 'Germany');
    await expect(page.getByRole('alert')).toHaveText('Sign-in was cancelled.');
  });

  test('AUTH-04 a protected page when signed out sends you to sign in', async ({ page }) => {
    await page.goto(`/LifePathway/${C}`);
    await expect(page).toHaveURL(/\/Login$/);
  });

  test('AUTH-04 after signing in you are back on the page you asked for', async ({ page }) => {
    await page.goto(`/Observations/${C}`);
    await expect(page).toHaveURL(/\/Login$/);
    await chooseCountry(page, 'India');
    await expect(page).toHaveURL(`/Observations/${C}`, { timeout: 3000 });
  });
});

// The invitation email links to /Login?location=<its pool>, and the country starts on a guess
// from the browser's time zone (lib/countryGuess.ts): here Berlin, so Germany.
test.describe('the invitation link and the guessed country', () => {
  test.use({ timezoneId: 'Europe/Berlin', locale: 'en-US' });

  test.beforeEach(({ api }) => {
    api.use('signedOut');
  });

  test('AUTH-09 the invitation link opens on its location, with the guess there', async ({
    api,
    page,
  }) => {
    await page.goto('/Login?location=eu');
    await expect(page.getByText('Signing in from Germany.')).toBeVisible();
    await expect(page.getByLabel('Country')).toHaveCount(0);
    await page.getByRole('button', { name: 'Continue to sign in' }).click();
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    expect(api.edge.signIns).toEqual(['eu']);
  });

  test('AUTH-09 a link to a one-country location needs no guess; one elsewhere opens the picker', async ({
    page,
  }) => {
    await page.goto('/Login?location=in');
    await expect(page.getByText('Signing in from India.')).toBeVisible();
    // The guess, Germany, isn't in the invitation's location: nothing is preselected.
    await page.goto('/Login?location=us');
    await expect(page.getByLabel('Country')).toHaveValue('');
  });

  test('AUTH-09 without a link, the picker opens on the guess; an unknown location is ignored', async ({
    api,
    page,
  }) => {
    await page.goto('/Login?location=mars');
    await expect(page.getByLabel('Country')).toHaveValue('DE');
    await page.getByRole('button', { name: 'Continue to sign in' }).click();
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    expect(api.edge.signIns).toEqual(['eu']);
  });
});

test.describe('the first-run step', () => {
  test.beforeEach(({ api }) => {
    api.use('signedOut');
    api.edge.signInTo = 'firstRun';
  });

  test('AUTH-03 a first sign-in asks for the details and consents, then opens Home', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    // Only the countries of the location signed in to, the one chosen already picked.
    const country = page.getByLabel('Country');
    await expect(country).toHaveValue('IN');
    await expect(country.locator('option:not([disabled])')).toHaveText(['India']);
    await page.getByLabel('First name').fill('  Sarah ');
    await page.getByLabel('Last name (optional)').fill('Shah');
    await page.getByLabel('Address line 1').fill('1 Lake Road');
    await page.getByLabel('I am an adult').check();
    await page.getByLabel('I accept the terms of use.').check();
    await page.getByLabel('I have read the privacy notice.').check();
    await page.getByLabel("I agree to Superpower processing my child's details").check();
    // The voice preference waits for the step: its route refuses an account before it.
    expect(api.callsTo('GET /users/{user_id}/preferences')).toHaveLength(0);
    const refreshes = api.edge.refreshes;
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Allow and continue' }).click();
    await expect(page.getByRole('button', { name: 'Start Your Journey' })).toBeVisible();
    await expect.poll(() => api.callsTo('GET /users/{user_id}/preferences').length).toBe(1);
    expect(api.sent('PUT /users/me/onboarding')).toEqual([
      {
        country_code: 'IN',
        first_name: 'Sarah',
        middle_name: null,
        last_name: 'Shah',
        address_line_one: '1 Lake Road',
        address_line_two: null,
        address_line_three: null,
        adult_and_guardian: true,
        consents: [
          { type: 'terms', version: CONSENT_VERSIONS.terms },
          { type: 'privacy', version: CONSENT_VERSIONS.privacy },
          { type: 'child_data', version: CONSENT_VERSIONS.child_data },
          { type: 'ai_processing', version: CONSENT_VERSIONS.ai_processing },
        ],
      },
    ]);
    // The new access token carries the onboarded claim.
    expect(api.edge.refreshes).toBe(refreshes + 1);
  });

  test('AUTH-03 the AI permission is its own screen: it names who gets what, and Back keeps the details', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await page.getByLabel('First name').fill('Sarah');
    for (const label of [
      'I am an adult',
      'I accept the terms of use.',
      'I have read the privacy notice.',
      "I agree to Superpower processing my child's details",
    ]) {
      await page.getByLabel(label).check();
    }
    await page.getByRole('button', { name: 'Continue' }).click();
    const step = page.getByRole('region', { name: 'Allow Superpower to use AI' });
    // Focus follows the screen, not left on the button that went away.
    await expect(step.getByRole('heading', { name: 'Allow Superpower to use AI' })).toBeFocused();
    await expect(step).toContainText('OpenAI or Anthropic');
    await expect(step).toContainText('Your email address');
    await expect(step).toContainText(`(version ${CONSENT_VERSIONS.ai_processing})`);
    // Nothing is sent until it's allowed, and there's no box to tick in passing.
    await expect(step.getByRole('checkbox')).toHaveCount(0);
    expect(api.callsTo('PUT /users/me/onboarding')).toHaveLength(0);
    await step.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByLabel('First name')).toHaveValue('Sarah');
    await expect(page.getByLabel('Country')).toBeFocused();
    await expect(page.getByLabel('I accept the terms of use.')).toBeChecked();
    expect(api.callsTo('PUT /users/me/onboarding')).toHaveLength(0);
  });

  test('AUTH-03 every statement must be confirmed before sending', async ({ api, page }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await page.getByLabel('First name').fill('Sarah');
    await page.getByLabel('I am an adult').check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('alert')).toHaveText('Please confirm each statement to continue.');
    expect(api.callsTo('PUT /users/me/onboarding')).toHaveLength(0);
  });

  test("AUTH-03 the service's refusal is shown in plain words", async ({ api, page }) => {
    api.edge.afterSignIn = () =>
      api.fail('PUT /users/me/onboarding', 422, { code: 'country_not_in_location', msg: 'No' });
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await page.getByLabel('First name').fill('Sarah');
    for (const label of [
      'I am an adult',
      'I accept the terms of use.',
      'I have read the privacy notice.',
      "I agree to Superpower processing my child's details",
    ]) {
      await page.getByLabel(label).check();
    }
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Allow and continue' }).click();
    await expect(page.getByRole('alert')).toContainText(
      "That country isn't in the region you signed in to.",
    );
  });

  test('AUTH-03 nothing else opens before the step, and Sign out is offered', async ({
    api,
    page,
  }) => {
    await page.goto(`/Observations/${C}`);
    await chooseCountry(page, 'India');
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    expect(api.callsTo('GET /children')).toHaveLength(0);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/Login$/);
    expect(api.edge.signOuts).toBe(1);
  });

  test('AUTH-03 before the step, a copy of your data and deleting the account are offered', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    // Nothing to withdraw before the step: only the copy.
    await expect(
      page.getByRole('button', { name: "Withdraw consent for my children's data" }),
    ).toHaveCount(0);
    await page.getByRole('button', { name: 'Download my data' }).click();
    await expect(page.getByText('Your data is downloading.')).toBeVisible();
    expect(api.callsTo('GET /users/me/export')).toHaveLength(1);
    await page.getByRole('button', { name: 'Delete account' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByLabel('Your email').fill(aUserAccount().email);
    await dialog.getByRole('button', { name: 'Delete account' }).click();
    await expect(page).toHaveURL(/\/Login$/);
    expect(api.callsTo('DELETE /users/me')).toHaveLength(1);
    expect(api.edge.signOuts).toBe(1);
  });

  test('AUTH-03 a step saved while the sign-in service is out of reach says it was saved', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await page.getByLabel('First name').fill('Sarah');
    await page.getByLabel('I am an adult').check();
    await page.getByLabel('I accept the terms of use.').check();
    await page.getByLabel('I have read the privacy notice.').check();
    await page.getByLabel("I agree to Superpower processing my child's details").check();
    // No answer at all from the edge's refresh (offline), after the save went through.
    await page.route('**/auth/refresh', (route) => route.abort('internetdisconnected'));
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Allow and continue' }).click();
    await expect(
      page.getByText("Saved, but we couldn't reach the sign-in service.", { exact: false }),
    ).toBeVisible();
    expect(api.callsTo('PUT /users/me/onboarding')).toHaveLength(1);
  });

  test('AUTH-03 a session that ends as the step is saved goes to sign in', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await page.getByLabel('First name').fill('Sarah');
    await page.getByLabel('I am an adult').check();
    await page.getByLabel('I accept the terms of use.').check();
    await page.getByLabel('I have read the privacy notice.').check();
    await page.getByLabel("I agree to Superpower processing my child's details").check();
    api.edge.refresh = 401;
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Allow and continue' }).click();
    await expect(page).toHaveURL(/\/Login$/);
    await expect(page.getByRole('button', { name: 'Continue to sign in' })).toBeVisible();
    expect(api.callsTo('PUT /users/me/onboarding')).toHaveLength(1);
  });

  test('AUTH-03 a service saying onboarding_required brings the step back', async ({
    api,
    page,
  }) => {
    api.edge.signInTo = null;
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    // The consent is withdrawn elsewhere once the page is open: the account first reads as
    // onboarded, then the services refuse and /users/me, read again, says it no longer is.
    let reads = 0;
    api.set('GET /users/me', () => ({
      body: reads++ === 0 ? aUserAccount() : aUserAccount({ onboarded: false, consents: [] }),
    }));
    api.fail('GET /children/{id}/observations', 403, {
      code: 'onboarding_required',
      msg: 'Finish setting up your account first.',
    });
    const refreshes = api.edge.refreshes;
    await page.goto(`/Observations/${C}`);
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    // Brought back by the refusal (a refresh, then /users/me read again), not by the load.
    expect(api.edge.refreshes).toBeGreaterThan(refreshes);
    expect(api.callsTo('GET /children/{id}/observations').length).toBeGreaterThan(0);
    expect(reads).toBeGreaterThan(1);
  });

  test('AUTH-03 a token still without the claim after a refresh brings the step back, filled in', async ({
    api,
    page,
  }) => {
    // The step was saved but the claim never set (the users service's Cognito call failed):
    // /users/me says onboarded, yet every service refuses, even after a refresh.
    api.edge.signInTo = null;
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    api.fail('GET /children/{id}/observations', 403, {
      code: 'onboarding_required',
      msg: 'Finish setting up your account first.',
    });
    const refreshes = api.edge.refreshes;
    await page.goto(`/Observations/${C}`);
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    expect(api.edge.refreshes).toBeGreaterThan(refreshes);
    // The saved profile fills the form; the consents are asked again.
    await expect(page.getByLabel('First name')).toHaveValue('Test');
    await expect(page.getByLabel('I accept the terms of use.')).not.toBeChecked();
    // Sent again, the step sets the claim and the app opens.
    api.set('GET /children/{id}/observations', { body: someObservations() });
    await page.getByLabel('I am an adult').check();
    await page.getByLabel('I accept the terms of use.').check();
    await page.getByLabel('I have read the privacy notice.').check();
    await page.getByLabel("I agree to Superpower processing my child's details").check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Allow and continue' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeHidden();
    expect(api.callsTo('PUT /users/me/onboarding')).toHaveLength(1);
  });

  test('AUTH-03 terms changed while the form was open: the consents are asked again', async ({
    api,
    page,
  }) => {
    await page.goto('/Login');
    await chooseCountry(page, 'India');
    await page.getByLabel('First name').fill('Sarah');
    for (const label of [
      'I am an adult',
      'I accept the terms of use.',
      'I have read the privacy notice.',
      "I agree to Superpower processing my child's details",
    ]) {
      await page.getByLabel(label).check();
    }
    api.fail('PUT /users/me/onboarding', 409, { code: 'consent_outdated', msg: 'Changed' });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Allow and continue' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByLabel('I accept the terms of use.')).not.toBeChecked();
    await expect(page.getByLabel('I have read the privacy notice.')).not.toBeChecked();
    await expect(page.getByLabel('First name')).toHaveValue('Sarah');
  });
});

test.describe('signing out', () => {
  test('AUTH-07 a second account sees nothing of the first', async ({ api, page }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    await page.getByRole('button', { name: 'Your profile' }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/Login$/);
    expect(api.edge.signOuts).toBe(1);
    // Then in as another parent with another child.
    api.edge.afterSignIn = () => {
      api.set('GET /users/me', { body: aUserAccount({ id: 'u-two', email: 'two@example.test' }) });
      api.set('GET /children', { body: [aChild({ id: 'c-two', name: 'Ravi' })] });
    };
    await chooseCountry(page, 'India');
    await expect(page.getByRole('button', { name: 'Continue Your Journey' })).toBeVisible();
    await page.getByRole('button', { name: 'Your profile' }).click();
    const menu = page.getByRole('dialog', { name: 'User profile' });
    await expect(menu.getByRole('button', { name: /^Ravi/ })).toBeVisible();
    await expect(menu.getByRole('button', { name: /^Asha/ })).toHaveCount(0);
  });
});

test('AUTH-08 there is no admin page', async ({ page }) => {
  await page.goto('/Admin');
  await expect(page.getByRole('heading', { name: 'Page Not Found' })).toBeVisible();
});

test.describe("Discover's profile", () => {
  test('DIS-02 the results: traits, how the mind works, role models, strengths, own words', async ({
    api,
    page,
  }) => {
    api.set('GET /children/{id}/personality', { body: aPersonality() });
    await page.goto(`/PersonalityProfile/${C}`);
    await page.getByRole('button', { name: "See Asha's results" }).click();
    const main = page.locator('body');
    for (const text of [
      'Asha the Thinker',
      'Curious',
      "How Asha's Mind Works",
      /Curiosity\s*92%/,
      'Albert Einstein',
      'Strengths',
      'Asks thoughtful questions',
      "In Asha's Own Words",
    ])
      await expect(main).toContainText(text);
  });

  test('DIS-02 Explore Grow goes on to Grow; Replay the reveal shows it again', async ({
    page,
  }) => {
    await page.goto(`/PersonalityProfile/${C}`);
    await page.getByRole('button', { name: "See Asha's results" }).click();
    await page.getByRole('button', { name: 'Replay the reveal' }).click();
    await expect(page.getByRole('button', { name: "See Asha's results" })).toBeVisible();
    await page.getByRole('button', { name: "See Asha's results" }).click();
    await page.getByRole('button', { name: 'Explore Grow' }).click();
    await expect(page).toHaveURL(`/GrowthAreas/${C}`);
  });

  test('DIS-02 sharing on WhatsApp opens it with the result', async ({ page }) => {
    await page.goto(`/PersonalityProfile/${C}`);
    await page.getByRole('button', { name: "See Asha's results" }).click();
    const popup = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Share on WhatsApp' }).click();
    const opened = await popup;
    // wa.me forwards to api.whatsapp.com, which writes spaces as +.
    expect(decodeURIComponent(opened.url().replaceAll('+', ' '))).toContain(
      "Asha's personality analysis is in — Thinker!",
    );
    await opened.close();
  });
});
