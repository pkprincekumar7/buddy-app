import type { Page } from '@playwright/test';
import {
  CHILD_ID,
  TODAY,
  aChild,
  aDoneKidActivity,
  aKidActivity,
  aUserAccount,
  someKidQuests,
  someObservations,
  someWorlds,
} from '../data/builders';
import { expect, test } from '../fixtures';

// Release, Connect and Account settings in parent view (e2e/FLOWS.md, REL-02, REL-03,
// CON-01 to CON-03, ACC-01 to ACC-05), each write checked against what the app sent.

const C = CHILD_ID;

test.describe('Release', () => {
  test('REL-02 watching patterns: pick them and a span, then Start tracking saves both', async ({
    api,
    page,
  }) => {
    const items = someObservations().items;
    api.set('PATCH /children/{id}/observations', ({ body }) => ({
      body: someObservations(body as { watching: string[]; span: string }),
    }));
    await page.goto(`/Observations/${C}`);
    await expect(page.getByText('Nothing selected yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start tracking' })).toBeDisabled();
    await page.getByRole('checkbox', { name: `Watch ${items[0]!.title}` }).click();
    await page.getByRole('checkbox', { name: `Watch ${items[2]!.title}` }).click();
    await page.getByRole('button', { name: /^2 months/ }).click();
    await page.getByRole('button', { name: 'Start tracking' }).click();
    await expect
      .poll(() => api.sent('PATCH /children/{id}/observations'))
      .toEqual([
        expect.objectContaining({ watching: [items[0]!.id, items[2]!.id], span: '2 months' }),
      ]);
  });

  test('ALL-06 AI content is labelled, and a report sends where it was shown, never the text', async ({
    api,
    page,
  }) => {
    const items = someObservations().items;
    await page.goto(`/Observations/${C}`);
    await expect(page.getByText('Made by AI. It can be wrong.')).toHaveCount(items.length);
    await page.getByRole('button', { name: 'Report AI content' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Report this content' });
    await expect(dialog.getByRole('button', { name: 'Send report' })).toBeDisabled();
    await dialog.getByRole('radio', { name: "It's wrong or doesn't fit my child" }).check();
    await dialog.getByRole('button', { name: 'Send report' }).click();
    await expect(page.getByText('Thank you. We review every report.')).toBeVisible();
    await expect(dialog).toBeHidden();
    expect(api.sent('POST /children/{id}/ai-reports')).toEqual([
      { section: 'observations', reason: 'inaccurate', area_id: null, item: items[0]!.id },
    ]);
  });

  test("ALL-06 a report that can't be sent says so and keeps the dialog", async ({ api, page }) => {
    api.fail('POST /children/{id}/ai-reports', 429, 'Too many requests');
    await page.goto(`/Observations/${C}`);
    await page.getByRole('button', { name: 'Report AI content' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Report this content' });
    await dialog.getByRole('radio', { name: 'Something else' }).check();
    await dialog.getByRole('button', { name: 'Send report' }).click();
    await expect(
      page.getByText("You've sent a lot of reports. Please try again later."),
    ).toBeVisible();
    await expect(dialog).toBeVisible();
  });

  test('REL-02 a pattern can be un-watched before saving', async ({ page }) => {
    const items = someObservations().items;
    await page.goto(`/Observations/${C}`);
    const box = page.getByRole('checkbox', { name: `Watch ${items[1]!.title}` });
    await box.click();
    await expect(
      page.getByRole('checkbox', { name: `Stop watching ${items[1]!.title}` }),
    ).toBeChecked();
    await page.getByRole('checkbox', { name: `Stop watching ${items[1]!.title}` }).click();
    await expect(page.getByText('Nothing selected yet')).toBeVisible();
  });

  test("REL-03 the child's recent moods: the last 14 days and the streak", async ({ page }) => {
    // The moods are dated TODAY (data/builders.ts): the page's day must be that one, or a
    // run on a later day sees an old mood and no streak.
    await page.clock.setFixedTime(new Date(`${TODAY}T12:00:00`));
    await page.goto(`/Observations/${C}`);
    const moods = page.getByRole('list', { name: "Asha's moods, the last 14 days" });
    await expect(moods.getByRole('listitem')).toHaveCount(14);
    await expect(moods).toContainText(/Good/);
    await expect(page.getByText(/1-day streak/)).toBeVisible();
    // The mood only: the child's note is theirs.
    await expect(page.getByText('Played outside')).toHaveCount(0);
  });
});

test.describe('Connect', () => {
  test('CON-01 wins the child chose to show come first, marked as theirs', async ({
    api,
    page,
  }) => {
    api.kids({
      ...aDoneKidActivity(),
      shown: { 'badge:discover': { title: 'Discover badge unlocked', at: `${TODAY}T09:00:00Z` } },
    });
    await page.goto(`/Connect/${C}`);
    const first = page.getByRole('button', { name: /^Discover badge unlocked/ });
    await expect(first).toBeVisible();
    await expect(page.getByText('From Asha').first()).toBeVisible();
    await expect(
      page.getByText('Asha chose to show you this in child view.').first(),
    ).toBeVisible();
  });

  test('CON-01 tapping a win loads it onto the card', async ({ page }) => {
    await page.goto(`/Connect/${C}`);
    await page.getByRole('button', { name: /^Super strong in Life Ambition/ }).click();
    await expect(page.locator('main')).toContainText(
      /Super strong in Life Ambition[\s\S]*Customise card/,
    );
  });

  for (const channel of ['WhatsApp', 'Instagram', 'Twitter'] as const)
    test(`CON-02 the ${channel} share opens with the card, and closes`, async ({ page }) => {
      await page.goto(`/Connect/${C}`);
      await page.getByRole('button', { name: channel, exact: true }).click();
      const modal = page.getByRole('dialog');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText('Quest done: Draw your street');
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);
    });

  for (const channel of ['WhatsApp', 'Instagram', 'Twitter'] as const)
    test(`CON-02 the ${channel} share opens from the keyboard`, async ({ page }) => {
      // It opened and closed at once: Enter's own action pressed the modal's ×.
      await page.goto(`/Connect/${C}`);
      await page.getByRole('button', { name: channel, exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.getByRole('dialog')).toContainText('Quest done: Draw your street');
    });

  for (const channel of ['WhatsApp', 'Instagram', 'Twitter'] as const)
    test(`CON-02 the ${channel} share's Copy puts the join link on the clipboard`, async ({
      page,
    }) => {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.goto(`/Connect/${C}`);
      await page.getByRole('button', { name: channel, exact: true }).click();
      const modal = page.getByRole('dialog');
      // The link card (and, where the text names it, the message's own link) opens the site.
      const links = modal.getByRole('link', { name: /superpower\.app\/join\/asha$/ });
      await expect(links.first()).toBeVisible();
      for (const link of await links.all())
        await expect(link).toHaveAttribute('href', 'https://superpower.app/join/asha');
      await modal.getByRole('button', { name: 'Copy', exact: true }).click();
      await expect(page.getByText('Join link copied')).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'https://superpower.app/join/asha',
      );
    });

  test('CON-02 WhatsApp: the message, choosing the chats, Send, then Done', async ({ page }) => {
    await page.goto(`/Connect/${C}`);
    await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();
    const modal = page.getByRole('dialog');
    await expect(modal).toContainText(
      "Join Superpower for free and see your child's transformation: https://superpower.app/join/asha",
    );
    // Each chat is named by its initials, then its name.
    const chat = (name: string) =>
      modal.getByRole('checkbox', { name: new RegExp(`\\b${name}\\b`) });
    const send = modal.getByRole('button', { name: 'Send', exact: true });
    // Family is picked to start with.
    await expect(chat('Family')).toHaveAttribute('aria-checked', 'true');
    await expect(modal).toContainText('1 chat selected');
    await chat('Grandparents').click();
    await expect(modal).toContainText('2 chats selected');
    // None picked: nothing to send.
    await chat('Family').click();
    await chat('Grandparents').click();
    await expect(modal).toContainText('Choose at least one');
    await expect(send).toBeDisabled();
    // From the keyboard too.
    await chat('Cousins').focus();
    await page.keyboard.press(' ');
    await chat('Coach Raghav').focus();
    await page.keyboard.press('Enter');
    await expect(modal).toContainText('2 chats selected');
    await send.click();
    await expect(modal.getByText('Sent on WhatsApp')).toBeVisible();
    await expect(modal).toContainText('Cousins, Coach Raghav will see it in a moment.');
    await modal.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(modal).toHaveCount(0);
    // Opened again, it starts over: Family alone.
    await page.getByRole('button', { name: 'WhatsApp', exact: true }).click();
    await expect(chat('Family')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('dialog')).toContainText('1 chat selected');
  });

  test('CON-02 Instagram: each destination, a backdrop, Share, Share again, then Done', async ({
    page,
  }) => {
    await page.goto(`/Connect/${C}`);
    await page.getByRole('button', { name: 'Instagram', exact: true }).click();
    const modal = page.getByRole('dialog');
    const dest = (name: string) => modal.getByRole('button', { name: new RegExp(`^${name}`) });
    // Your story first: a story frame with the link sticker.
    await expect(modal).toContainText('Join Superpower link sticker added');
    await expect(modal).toContainText('9:16 story frame');
    await expect(modal.getByRole('button', { name: 'Add to story' })).toBeVisible();
    await dest('Close friends').click();
    await expect(modal.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
    await dest('Feed post').click();
    await expect(modal).toContainText('4:5 feed post');
    await expect(modal).toContainText('Join link included in the caption');
    await expect(modal.getByRole('button', { name: 'Post', exact: true })).toBeVisible();
    // A direct message: the caption is the message, sent after picking the chats.
    await dest('Direct message').focus();
    await page.keyboard.press('Enter');
    await expect(modal).toContainText('Join link included in the message');
    await expect(modal.getByText('Message', { exact: true })).toBeVisible();
    // A backdrop: the first to start with, then the one picked (by click and by keyboard).
    const backdrop = (n: number) => modal.getByRole('button', { name: `Backdrop ${n}` });
    await expect(backdrop(1)).toHaveAttribute('aria-pressed', 'true');
    await backdrop(3).click();
    await expect(backdrop(3)).toHaveAttribute('aria-pressed', 'true');
    await expect(backdrop(1)).toHaveAttribute('aria-pressed', 'false');
    await backdrop(2).focus();
    await page.keyboard.press('Enter');
    await expect(backdrop(2)).toHaveAttribute('aria-pressed', 'true');
    await expect(backdrop(3)).toHaveAttribute('aria-pressed', 'false');
    await modal.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(modal.getByText('Ready to send')).toBeVisible();
    await expect(modal).toContainText('Choose the chats on the next screen inside Instagram.');
    await modal.getByRole('button', { name: 'Share again' }).click();
    await expect(modal.getByRole('button', { name: 'Next', exact: true })).toBeVisible();
    await modal.getByRole('button', { name: 'Next', exact: true }).click();
    await modal.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(modal).toHaveCount(0);
  });

  test('CON-02 Twitter: tags, the audience, Post, Edit and repost, then Done', async ({ page }) => {
    await page.goto(`/Connect/${C}`);
    await page.getByRole('button', { name: 'Twitter', exact: true }).click();
    const modal = page.getByRole('dialog');
    const tag = (name: string) => modal.getByRole('button', { name, exact: true });
    await expect(modal).toContainText('Quest done: Draw your street');
    // A tag goes on the end of the post, and comes off again.
    await tag('#Superpower').click();
    await tag('#SmallWins').focus();
    await page.keyboard.press('Enter');
    await expect(modal).toContainText(/superpower\.app\/join\/asha #Superpower #SmallWins/);
    await tag('#Superpower').click();
    await expect(modal).not.toContainText('#Superpower #SmallWins');
    await expect(modal).toContainText(/join\/asha #SmallWins/);
    // Everyone to start with; the Circle only after a tap.
    const audience = modal.getByRole('button', { name: /^Everyone/ });
    await audience.click();
    await expect(modal.getByRole('button', { name: /^Circle only/ })).toBeVisible();
    await modal.getByRole('button', { name: 'Post', exact: true }).click();
    await expect(modal.getByText('Posted on Twitter')).toBeVisible();
    await expect(modal).toContainText('Your Circle can see it. It will not appear in retweets.');
    // Back to the post as it was.
    await modal.getByRole('button', { name: 'Edit and repost' }).click();
    await expect(modal).toContainText(/join\/asha #SmallWins/);
    await modal.getByRole('button', { name: 'Post', exact: true }).click();
    await modal.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(modal).toHaveCount(0);
    // Opened again, the post is back to its own text: no tags on the end.
    await page.getByRole('button', { name: 'Twitter', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('superpower.app/join/asha');
    await expect(page.getByRole('dialog')).not.toContainText(/join\/asha #/);
  });

  test('CON-03 the visit is recorded once', async ({ api, page }) => {
    await page.goto(`/Connect/${C}`);
    await expect(page.getByRole('heading', { name: 'Share Asha’s wins' })).toBeVisible();
    await page.getByRole('button', { name: /^Super strong in Life Ambition/ }).click();
    expect(api.callsTo('POST /children/{id}/connect/visit')).toHaveLength(1);
  });

  test("CON-01 the list is the child's own: quests, worlds and the badge, nothing made up", async ({
    page,
  }) => {
    await page.goto(`/Connect/${C}`);
    for (const win of [
      'Quest done: Draw your street',
      'Super strong in Life Ambition',
      'Played the Self Care world',
      'Discover badge unlocked',
    ])
      await expect(page.getByRole('button', { name: new RegExp(`^${win}`) })).toBeVisible();
    await expect(page.getByText(/district relay|\bhis time\b/)).toHaveCount(0);
  });

  test('CON-01 a win the child showed is listed once, as theirs', async ({ api, page }) => {
    api.kids({
      ...aDoneKidActivity(),
      shown: { 'badge:discover': { title: 'Discover badge unlocked', at: `${TODAY}T09:00:00Z` } },
    });
    await page.goto(`/Connect/${C}`);
    await expect(page.getByRole('button', { name: /^Discover badge unlocked/ })).toHaveCount(1);
  });

  test('CON-01 with no wins yet, the page says how they get here', async ({ api, page }) => {
    api.kids(aKidActivity());
    api.set('GET /children/{id}/transform/quests', { body: someKidQuests() });
    api.set('GET /children/{id}/growth-areas/worlds', { body: someWorlds() });
    await page.goto(`/Connect/${C}`);
    await expect(page.getByRole('heading', { name: 'No wins to share yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'WhatsApp', exact: true })).toHaveCount(0);
  });
});

test.describe('Account settings', () => {
  const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });

  test('ACC-01 Save waits for a change, then saves only what changed', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    const save = page.getByRole('button', { name: 'Save' });
    await expect(save).toBeDisabled();
    await field(page, 'Middle name (optional)').fill('Q');
    await field(page, 'Address line 1').fill('1 Test Street');
    await save.click();
    await expect
      .poll(() => api.sent('PATCH /users/{user_id}/profile'))
      .toEqual([{ middle_name: 'Q', address_line_one: '1 Test Street' }]);
    await expect(page.getByText('Profile saved.')).toBeVisible();
  });

  test('ACC-01 a first name is required: the form does not send', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    await field(page, 'First name').fill('');
    await page.getByRole('button', { name: 'Save' }).click();
    // The browser's own check (the field is `required`) stops the submit.
    const missing = await field(page, 'First name').evaluate(
      (el) => (el as HTMLInputElement).validity.valueMissing,
    );
    expect(missing).toBe(true);
    expect(api.callsTo('PATCH /users/{user_id}/profile')).toHaveLength(0);
  });

  test('ACC-01 a refused save says so', async ({ api, page }) => {
    api.fail('PATCH /users/{user_id}/profile', 500, 'The users service is down.');
    await page.goto('/AccountSettings');
    await field(page, 'Last name (optional)').fill('Parent-Smith');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('The users service is down.')).toBeVisible();
  });

  test('ACC-02 the voice preference is saved, and stays after a reload', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Turn on voice' }).click();
    await expect
      .poll(() => api.sent('PATCH /users/{user_id}/preferences'))
      .toEqual([{ tts_enabled: true }]);
    api.set('GET /users/{user_id}/preferences', { body: { tts_enabled: true } });
    await page.reload();
    await expect(page.getByRole('button', { name: 'Turn off voice' })).toBeVisible();
  });

  test('ACC-03 Sign out of all devices asks first, then ends every session', async ({
    api,
    page,
  }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Sign out of all devices' }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText('Sign out of all devices?');
    await confirm.getByRole('button', { name: 'Sign out everywhere' }).click();
    // Every refresh token revoked, then this browser signs out at the edge.
    await expect(page).toHaveURL(/\/Login$/);
    expect(api.callsTo('POST /users/me/signout-everywhere')).toHaveLength(1);
    expect(api.edge.signOuts).toBe(1);
  });

  test('ACC-03 Cancel keeps you signed in', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Sign out of all devices' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(api.callsTo('POST /users/me/signout-everywhere')).toHaveLength(0);
  });

  test('ACC-09 Add a passkey visits managed login through the edge and comes back', async ({
    api,
    page,
  }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('link', { name: 'Add a passkey' }).click();
    await expect(page).toHaveURL('/AccountSettings');
    await expect(page.getByRole('heading', { name: 'Sign-in and security' })).toBeVisible();
    expect(api.edge.passkeys).toBe(1);
  });

  test('ACC-10 the email code at sign-in turns on and off', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    const toggle = page.getByRole('switch', { name: 'Email code at sign-in' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeEnabled();
    // Cognito offers no passkey to a user with MFA on: the switch's description says so.
    await expect(toggle).toHaveAccessibleDescription(/sign-in won't offer your passkey/);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText("We'll email you a code each time you sign in")).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(api.sent('PUT /users/me/mfa')).toEqual([{ email: true }, { email: false }]);
  });

  test('ACC-10 a refused change says so and keeps the setting', async ({ api, page }) => {
    api.fail('PUT /users/me/mfa', 429, 'Too many requests');
    await page.goto('/AccountSettings');
    const toggle = page.getByRole('switch', { name: 'Email code at sign-in' });
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(
      page.getByText('Too many changes. Please wait a while and try again.'),
    ).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  test("ACC-10 a setting that can't be read offers to try again", async ({ api, page }) => {
    // The load and the query's one retry (src/lib/query-client.ts) fail; Try again works.
    api.set('GET /users/me/mfa', ({ count }) =>
      count <= 2
        ? { status: 503, body: { detail: { code: 'identity_unavailable', msg: 'No' } } }
        : { body: { email: false, totp: false } },
    );
    await page.goto('/AccountSettings');
    const toggle = page.getByRole('switch', { name: 'Email code at sign-in' });
    await expect(page.getByText("Couldn't load this setting.")).toBeVisible();
    await expect(toggle).toBeDisabled();
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(toggle).toBeEnabled();
  });

  test('ACC-14 adding an authenticator app: QR code and key, the first code, then remove it', async ({
    api,
    page,
  }) => {
    await page.goto('/AccountSettings');
    // Cognito offers no passkey to a user with MFA on: the setting says so, off and on.
    await expect(
      page.getByText(
        /with your password\. While the app is on, sign-in won't offer your passkey\./,
      ),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Set up an authenticator app' }).click();
    await expect(
      page.getByRole('img', { name: 'QR code for your authenticator app' }),
    ).toBeVisible();
    await expect(page.getByText('JBSW Y3DP EHPK 3PXP')).toBeVisible();
    await expect(page.getByRole('link', { name: 'open it in the app' })).toHaveAttribute(
      'href',
      /^otpauth:\/\/totp\/Superpower%3A.*secret=JBSWY3DPEHPK3PXP/,
    );
    const code = page.getByLabel('Code from the app');
    const turnOn = page.getByRole('button', { name: 'Turn on the app' });
    // Six digits before anything is sent.
    await code.fill('12345');
    await turnOn.click();
    await expect(page.getByRole('alert')).toHaveText('Enter the 6-digit code from the app.');
    await code.fill('123456');
    await turnOn.click();
    await expect(
      page.getByText('Sign-in now asks for a code from your authenticator app.'),
    ).toBeVisible();
    const remove = page.getByRole('button', { name: 'Remove authenticator app' });
    await expect(remove).toBeVisible();
    await expect(
      page.getByText(
        /your authenticator app\. While the app is on, sign-in won't offer your passkey\./,
      ),
    ).toBeVisible();
    await remove.click();
    await expect(page.getByRole('button', { name: 'Set up an authenticator app' })).toBeVisible();
    expect(api.sent('POST /users/me/mfa/totp')).toHaveLength(1);
    expect(api.sent('POST /users/me/mfa/totp/verify')).toEqual([{ code: '123456' }]);
    expect(api.sent('DELETE /users/me/mfa/totp')).toHaveLength(1);
  });

  test('ACC-14 a wrong code is told so; Cancel keeps the app off', async ({ api, page }) => {
    api.fail('POST /users/me/mfa/totp/verify', 422, { code: 'invalid_code', msg: 'No' });
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Set up an authenticator app' }).click();
    await page.getByLabel('Code from the app').fill('654321');
    await page.getByRole('button', { name: 'Turn on the app' }).click();
    await expect(page.getByRole('alert')).toHaveText(
      "That code isn't right. Check the app and try again.",
    );
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('button', { name: 'Set up an authenticator app' })).toBeVisible();
    await expect(page.getByLabel('Code from the app')).toHaveCount(0);
  });

  test("ACC-14 a setup that can't start, or a removal refused, says so", async ({ api, page }) => {
    api.fail('POST /users/me/mfa/totp', 429, 'Too many requests');
    api.fail('DELETE /users/me/mfa/totp', 503, {
      code: 'identity_unavailable',
      msg: 'Sign-in service unavailable, try again',
    });
    api.set('GET /users/me/mfa', { body: { email: false, totp: true } });
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Remove authenticator app' }).click();
    await expect(page.getByText('Sign-in service unavailable, try again')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove authenticator app' })).toBeVisible();
    api.set('GET /users/me/mfa', { body: { email: false, totp: false } });
    await page.reload();
    await page.getByRole('button', { name: 'Set up an authenticator app' }).click();
    await expect(
      page.getByText('Too many tries. Please wait a while and try again.'),
    ).toBeVisible();
    await expect(page.getByLabel('Code from the app')).toHaveCount(0);
  });

  test('ACC-04 deleting the account: type the email, DELETE, signed out', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Delete account' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Delete your account?');
    const confirm = dialog.getByRole('button', { name: 'Delete account' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Your email').fill('someone-else@example.test');
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Your email').fill(' Parent@Example.test ');
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page).toHaveURL(/\/Login$/);
    expect(api.sent('DELETE /users/me')).toEqual([{ confirm_email: 'Parent@Example.test' }]);
    expect(api.edge.signOuts).toBe(1);
  });

  test("ACC-04 the server's refusal is shown and the dialog stays", async ({ api, page }) => {
    api.fail('DELETE /users/me', 400, { code: 'confirmation_mismatch', msg: 'No' });
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Delete account' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByLabel('Your email').fill('parent@example.test');
    await dialog.getByRole('button', { name: 'Delete account' }).click();
    await expect(dialog.getByRole('alert')).toHaveText("The email doesn't match your account.");
    await expect(page).toHaveURL('/AccountSettings');
  });

  test('ACC-04 Cancel deletes nothing', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Delete account' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(api.callsTo('DELETE /users/me')).toHaveLength(0);
  });

  test('ACC-06 changing the sign-in email: a code to the new address, then verified', async ({
    api,
    page,
  }) => {
    await page.goto('/AccountSettings');
    await page.getByLabel('New email').fill(' new@example.test ');
    await page.getByRole('button', { name: 'Send a code' }).click();
    await expect(page.getByLabel('Code sent to new@example.test')).toBeVisible();
    expect(api.sent('POST /users/me/email')).toEqual([{ email: 'new@example.test' }]);
    await page.getByLabel('Code sent to new@example.test').fill('12345');
    await page.getByRole('button', { name: 'Change email' }).click();
    await expect(page.getByRole('alert')).toHaveText('Enter the 6-digit code from the email.');
    api.set('GET /users/me', { body: aUserAccount({ email: 'new-123456@example.test' }) });
    await page.getByLabel('Code sent to new@example.test').fill('123456');
    await page.getByRole('button', { name: 'Change email' }).click();
    await expect(page.getByText('You sign in as new-123456@example.test.')).toBeVisible();
    expect(api.sent('POST /users/me/email/verify')).toEqual([{ code: '123456' }]);
  });

  test('ACC-06 a wrong code and an email in use are told so', async ({ api, page }) => {
    api.fail('POST /users/me/email', 409, { code: 'email_in_use', msg: 'No' });
    await page.goto('/AccountSettings');
    await page.getByLabel('New email').fill('taken@example.test');
    await page.getByRole('button', { name: 'Send a code' }).click();
    await expect(page.getByRole('alert')).toHaveText('That email already has an account here.');
    api.set('POST /users/me/email', { status: 202, body: { status: 'code_sent' } });
    api.fail('POST /users/me/email/verify', 422, { code: 'invalid_code', msg: 'No' });
    await page.getByRole('button', { name: 'Send a code' }).click();
    await page.getByLabel('Code sent to taken@example.test').fill('000000');
    await page.getByRole('button', { name: 'Change email' }).click();
    await expect(page.getByRole('alert')).toHaveText(
      "That code isn't right. Check the email and try again.",
    );
  });

  test('ACC-07 Download my data saves the export as a JSON file', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download my data' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^superpower-export-\d{4}-\d{2}-\d{2}\.json$/);
    expect(api.callsTo('GET /users/me/export')).toHaveLength(1);
  });

  test("ACC-07 an export that can't be made says to try again", async ({ api, page }) => {
    api.fail('GET /users/me/export', 503, { code: 'export_unavailable', msg: 'No' });
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Download my data' }).click();
    await expect(
      page.getByText("Couldn't make the copy just now. Please try again in a minute."),
    ).toBeVisible();
  });

  test('ACC-08 withdrawing consent asks first, then brings back the first-run step', async ({
    api,
    page,
  }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: "Withdraw consent for my children's data" }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText('Withdraw consent?');
    api.set('GET /users/me', { body: aUserAccount({ onboarded: false, consents: [] }) });
    await confirm.getByRole('button', { name: 'Withdraw consent' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    expect(api.callsTo('DELETE /users/me/consents/child_data')).toHaveLength(1);
  });

  test('ACC-12 withdrawing the AI permission asks first, deletes nothing, then brings back the first-run step', async ({
    api,
    page,
  }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Withdraw permission to use AI' }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText("Your children's data is kept.");
    api.set('GET /users/me', { body: aUserAccount({ onboarded: false, consents: [] }) });
    await confirm.getByRole('button', { name: 'Withdraw permission' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome to Superpower' })).toBeVisible();
    expect(api.callsTo('DELETE /users/me/consents/ai_processing')).toHaveLength(1);
    expect(api.callsTo('DELETE /users/me/consents/child_data')).toHaveLength(0);
  });

  test('ACC-12 Cancel withdraws nothing', async ({ api, page }) => {
    await page.goto('/AccountSettings');
    await page.getByRole('button', { name: 'Withdraw permission to use AI' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alertdialog')).toBeHidden();
    expect(api.callsTo('DELETE /users/me/consents/ai_processing')).toHaveLength(0);
  });

  test('ACC-13 Account settings name who to write to and how soon they answer', async ({
    page,
  }) => {
    await page.goto('/AccountSettings');
    const section = page.getByRole('region', { name: 'Questions and complaints' });
    await expect(section).toContainText('Grievance Officer');
    await expect(section).toContainText('We answer within 30 days');
    await expect(section.getByRole('link', { name: 'grievance@example.com' })).toHaveAttribute(
      'href',
      'mailto:grievance@example.com',
    );
  });

  test('ACC-05 deleting a child: confirm, DELETE, gone from the menu', async ({ api, page }) => {
    api.use('twoChildren');
    await page.goto('/');
    await page.getByRole('button', { name: 'Your profile' }).click();
    await page
      .getByRole('dialog', { name: 'User profile' })
      .getByRole('button', { name: 'Delete Ben' })
      .click();
    api.set('GET /children', { body: [aChild()] });
    await page.getByRole('alertdialog').getByRole('button', { name: 'Yes, delete' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(api.callsTo('DELETE /children/{id}').map((c) => c.params['id'])).toEqual(['c-ben']);
    await page.getByRole('button', { name: 'Your profile' }).click();
    await expect(
      page.getByRole('dialog', { name: 'User profile' }).getByRole('button', { name: /^Ben/ }),
    ).toHaveCount(0);
  });
});
