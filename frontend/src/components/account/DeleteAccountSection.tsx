import { useState } from 'react';
import { account } from '@/api/account';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useAuth } from '@/lib/AuthContext';
import { httpErrorMessage } from '@/lib/apiError';

// "Delete account" (`DELETE /users/me`, docs/cognito-auth-plan.md 4.9), in account settings and
// on the first-run step: erasure mustn't wait for the step, or for consent given again.

export default function DeleteAccountSection() {
  const { user, logout } = useAuth();
  // Deleting the account: the dialog, the email typed to confirm it, and the request.
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);

  // The users service checks the email too (400 confirmation_mismatch); this only keeps the
  // button off until it matches.
  const emailMatches =
    !!user?.email && confirmEmail.trim().toLowerCase() === user.email.trim().toLowerCase();
  const onDeleteAccount = async () => {
    setDeleteError('');
    setDeleting(true);
    try {
      await account.deleteAccount(confirmEmail.trim());
      logout(); // the page leaves for the sign-out
    } catch (e) {
      setDeleting(false);
      setDeleteError(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: 'Could not delete the account. Please try again.',
          codeMessages: { confirmation_mismatch: "The email doesn't match your account." },
        }),
      );
    }
  };

  return (
    <section className="space-y-3 rounded-2xl bg-card p-6 border-edge">
      <h2 className="text-lg font-semibold text-foreground">Delete account</h2>
      <p className="text-sm text-muted-foreground">
        Deletes this account and everything in it: your children, their answers, plans and progress.
        It can&apos;t be undone.
      </p>
      <AlertDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (deleting) return;
          setDeleteOpen(open);
          setConfirmEmail('');
          setDeleteError('');
        }}
      >
        <AlertDialogTrigger asChild>
          <Button variant="outline">Delete account</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your account?</AlertDialogTitle>
            <AlertDialogDescription>
              Everything goes: your children, their answers, plans and progress. Type your email to
              confirm.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div>
            <Label htmlFor="settings-delete-email" className="mb-1 block text-foreground">
              Your email
            </Label>
            <input
              id="settings-delete-email"
              type="email"
              autoComplete="off"
              value={confirmEmail}
              onChange={(e) => {
                setConfirmEmail(e.target.value);
                setDeleteError('');
              }}
              className="form-input"
            />
            {deleteError && (
              <p role="alert" className="mt-2 text-sm text-error-strong">
                {deleteError}
              </p>
            )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={!emailMatches || deleting}
              onClick={() => void onDeleteAccount()}
            >
              {deleting ? 'Deleting…' : 'Delete account'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
