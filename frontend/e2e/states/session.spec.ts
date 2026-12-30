import { aUserAccount, CHILD_ID } from '../data/builders';
import { expect, test } from '../fixtures';

// The session ending mid-use (e2e/FLOWS.md, AUTH-05 and AUTH-06): an access token that
// expired is refreshed once, silently, through the edge's `POST /auth/refresh`, and the
// request retried (api/client.ts, api/services.ts); a refresh the edge refuses ends the
// session; one it can't make (Cognito down) keeps it.

const C = CHILD_ID;

test('AUTH-05 an expired token is refreshed and the page loads as if nothing happened', async ({
  api,
  page,
}) => {
  api.expireSession('GET /children/{id}/observations');
  await page.goto(`/Observations/${C}`);
  await expect(page.getByText('Settles better outdoors than indoors')).toBeVisible();
  expect(api.edge.refreshes).toBe(1);
  expect(api.callsTo('GET /children/{id}/observations')).toHaveLength(2);
});

test('AUTH-05 an action whose token expired still goes through', async ({ api, page }) => {
  await page.goto(`/PersonalityJourney/${C}/DimensionCircles`);
  await page.getByRole('button', { name: 'Start Again' }).click();
  api.expireSession('DELETE /children/{id}');
  api.set('GET /children', { body: [] });
  await page.getByRole('alertdialog').getByRole('button', { name: 'Yes, delete' }).click();
  await expect(page).toHaveURL('/Home');
  expect(api.callsTo('DELETE /children/{id}')).toHaveLength(2);
  expect(api.edge.refreshes).toBe(1);
});

test('AUTH-05 several requests expiring at once share one refresh', async ({ api, page }) => {
  api.expireSession('GET /children/{id}');
  api.expireSession('GET /children/{id}/observations');
  await page.goto(`/Observations/${C}`);
  await expect(page.getByText('Settles better outdoors than indoors')).toBeVisible();
  expect(api.edge.refreshes).toBe(1);
});

test('AUTH-06 a refused refresh ends the session: sign in again', async ({ api, page }) => {
  await page.goto(`/Observations/${C}`);
  await expect(page.getByText('Settles better outdoors than indoors')).toBeVisible();
  api.endSession('GET /children/{id}/observations');
  api.endSession('GET /users/me');
  await page.reload();
  await expect(page).toHaveURL(/\/Login$/);
  await expect(page.getByRole('button', { name: 'Continue to sign in' })).toBeVisible();
});

test('AUTH-06 mid-use, a refused refresh sends you to sign in', async ({ api, page }) => {
  await page.goto(`/PersonalityJourney/${C}/DimensionCircles`);
  await expect(page.getByRole('button', { name: 'Release', exact: true })).toBeVisible();
  api.endSession('GET /children/{id}/observations');
  await page.getByRole('button', { name: 'Release', exact: true }).click();
  await expect(page).toHaveURL(/\/Login$/);
});

test("AUTH-06 a refresh the edge can't make keeps the session: the retry screen", async ({
  api,
  page,
}) => {
  api.fail('GET /users/me', 401, 'Not authenticated');
  api.edge.refresh = 503;
  await page.goto(`/Observations/${C}`);
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByText("We couldn't reach the sign-in service.")).toBeVisible();
  await expect(page).toHaveURL(`/Observations/${C}`);
  api.set('GET /users/me', { body: aUserAccount() });
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('Settles better outdoors than indoors')).toBeVisible();
});

test('AUTH-06 an account the services refuse says why, and Sign out is the way out', async ({
  api,
  page,
}) => {
  api.fail('GET /users/me', 403, {
    code: 'account_not_linked',
    msg: "This account isn't set up for the app. Please contact support.",
  });
  await page.goto(`/Observations/${C}`);
  await expect(page.getByText("This account isn't set up for Superpower.")).toBeVisible();
  // Never the raw response.
  await expect(page.getByText('account_not_linked')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/Login$/);
  expect(api.edge.signOuts).toBe(1);
});
