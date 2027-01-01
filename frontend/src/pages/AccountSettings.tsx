import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { account, type Profile, type ProfilePatch } from '@/api/account';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import PageLoader from '@/components/shared/PageLoader';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import EmailSection from '@/components/account/EmailSection';
import ContactSection from '@/components/account/ContactSection';
import DataSection from '@/components/account/DataSection';
import DeleteAccountSection from '@/components/account/DeleteAccountSection';
import SecuritySection from '@/components/account/SecuritySection';
import { useAuth } from '@/lib/AuthContext';
import { httpErrorMessage } from '@/lib/apiError';

// Account settings, all through the users service: the profile (names and address, GET / PATCH
// /users/me/profile), the sign-in email, the data export and the consent to the children's
// data, "Sign out of all devices" (POST /users/me/signout-everywhere) and deleting the account
// (DELETE /users/me). Signing out afterwards is the edge's (lib/signIn.ts).

// The editable fields: the patch's.
type Field = keyof ProfilePatch;

const NAMES: { field: Field; label: string; autoComplete: string; required?: boolean }[] = [
  { field: 'first_name', label: 'First name', autoComplete: 'given-name', required: true },
  { field: 'middle_name', label: 'Middle name', autoComplete: 'additional-name' },
  { field: 'last_name', label: 'Last name', autoComplete: 'family-name' },
];
const ADDRESS: Field[] = ['address_line_one', 'address_line_two', 'address_line_three'];

type Draft = Record<Field, string>;

function draftOf(profile: Profile): Draft {
  return {
    first_name: profile.first_name,
    middle_name: profile.middle_name ?? '',
    last_name: profile.last_name ?? '',
    address_line_one: profile.address_line_one ?? '',
    address_line_two: profile.address_line_two ?? '',
    address_line_three: profile.address_line_three ?? '',
  };
}

/** Only what changed; an emptied optional field is cleared (null). */
function changesOf(draft: Draft, saved: Draft): ProfilePatch {
  const patch: ProfilePatch = {};
  for (const field of Object.keys(draft) as Field[]) {
    const value = draft[field].trim();
    if (value === saved[field].trim()) continue;
    patch[field] = field === 'first_name' ? value : value || null;
  }
  return patch;
}

export default function AccountSettings() {
  const { user, logout, checkAppState } = useAuth();
  const queryClient = useQueryClient();
  const {
    data: profile,
    isLoading,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['profile'],
    queryFn: () => account.profile.get(),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);

  useEffect(() => {
    if (profile) setDraft(draftOf(profile));
  }, [profile]);

  if (isLoading) return <PageLoader />;
  if (error || !profile) {
    return (
      <div className="flex flex-col items-center gap-4 p-6 text-center">
        <p className="text-error-strong">
          {httpErrorMessage(error, {
            fallback: 'Could not load your profile. Please try again.',
          })}
        </p>
        <Button variant="outline" onClick={() => void refetch()} disabled={isFetching}>
          {isFetching ? 'Trying…' : 'Try again'}
        </Button>
      </div>
    );
  }
  // The draft follows the profile in an effect: a render's gap, not an error.
  if (!draft) return <PageLoader />;

  const saved = draftOf(profile);
  const patch = changesOf(draft, saved);
  const changed = Object.keys(patch).length > 0;

  const onSave = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!draft.first_name.trim()) {
      toast.error('Please enter your first name.');
      return;
    }
    setSaving(true);
    try {
      const updated = await account.profile.update(patch);
      queryClient.setQueryData(['profile'], updated);
      await checkAppState({ withLoading: false }); // the header shows the new name
      toast.success('Profile saved.');
    } catch (e) {
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, { fallback: 'Could not save.' }),
      );
    } finally {
      setSaving(false);
    }
  };

  const onSignOutAll = async () => {
    setSigningOutAll(true);
    try {
      await account.signOutEverywhere();
      logout(); // this device too: the page leaves for the sign-out
    } catch (e) {
      setSigningOutAll(false);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, { fallback: 'Could not sign out.' }),
      );
    }
  };

  // The children (and everything cached about them) are being deleted: nothing cached but
  // the profile on this page may be shown again.
  const onWithdrawn = async () => {
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'profile' });
    await checkAppState({ withLoading: false });
  };

  const set = (field: Field) => (value: string) =>
    setDraft((current) => (current ? { ...current, [field]: value } : current));

  return (
    <div className="mx-auto w-full max-w-xl space-y-8 p-6">
      <header>
        <h1 className="text-2xl font-bold text-foreground">Account settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">{user?.email}</p>
      </header>

      <form
        onSubmit={(ev) => {
          void onSave(ev);
        }}
        className="space-y-4 rounded-2xl bg-card p-6 border-edge"
      >
        <h2 className="text-lg font-semibold text-foreground">Profile</h2>
        {NAMES.map(({ field, label, autoComplete, required }) => (
          <div key={field}>
            <Label htmlFor={`settings-${field}`} className="mb-1 block text-foreground">
              {label}
              {!required && <span className="text-muted-foreground"> (optional)</span>}
            </Label>
            <input
              id={`settings-${field}`}
              type="text"
              autoComplete={autoComplete}
              required={required}
              maxLength={100}
              value={draft[field]}
              onChange={(e) => set(field)(e.target.value)}
              className="form-input"
            />
          </div>
        ))}
        <fieldset className="space-y-2">
          <legend className="mb-3 text-sm text-foreground">
            Address <span className="text-muted-foreground">(optional)</span>
          </legend>
          {ADDRESS.map((field, index) => (
            <input
              key={field}
              aria-label={`Address line ${index + 1}`}
              type="text"
              autoComplete={`address-line${index + 1}`}
              maxLength={200}
              value={draft[field]}
              onChange={(e) => set(field)(e.target.value)}
              className="form-input"
            />
          ))}
        </fieldset>
        <Button type="submit" variant="action" disabled={!changed || saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </form>

      {user && (
        <EmailSection email={user.email} onChanged={() => checkAppState({ withLoading: false })} />
      )}

      <SecuritySection />

      <DataSection onWithdrawn={onWithdrawn} />

      <ContactSection />

      <section className="space-y-3 rounded-2xl bg-card p-6 border-edge">
        <h2 className="text-lg font-semibold text-foreground">Sign out of all devices</h2>
        <p className="text-sm text-muted-foreground">
          Ends every session of this account, on this device and any other. You'll sign in again
          here.
        </p>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" disabled={signingOutAll}>
              {signingOutAll ? 'Signing out…' : 'Sign out of all devices'}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Sign out of all devices?</AlertDialogTitle>
              <AlertDialogDescription>
                Every device signed in to this account, this one included, will need to sign in
                again.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => void onSignOutAll()}>
                Sign out everywhere
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </section>

      <DeleteAccountSection />
    </div>
  );
}
