import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { account } from '@/api/account';
import FormInput from '@/components/auth/FormInput';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/lib/AuthContext';
import { httpErrorMessage } from '@/lib/apiError';
import { toast } from '@/lib/toast';

// "Delete account" (`DELETE /users/me`, docs/cognito-auth-plan.md 4.9), as the web's
// (frontend/src/components/account/DeleteAccountSection.tsx): in account settings and on the
// first-run step, since erasure mustn't wait for the step or for consent given again.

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
    !!user?.email &&
    confirmEmail.trim().toLowerCase() === user.email.trim().toLowerCase();
  const closeDelete = () => {
    if (deleting) return;
    setDeleteOpen(false);
    setConfirmEmail('');
    setDeleteError('');
  };
  const onDeleteAccount = async () => {
    setDeleteError('');
    setDeleting(true);
    try {
      await account.deleteAccount(confirmEmail.trim());
      setDeleteOpen(false);
      toast.success('Your account is being deleted.');
      await logout();
    } catch (e) {
      setDeleting(false);
      setDeleteError(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: 'Could not delete the account. Please try again.',
          codeMessages: {
            confirmation_mismatch: "The email doesn't match your account.",
          },
        }),
      );
    }
  };

  return (
    <>
      <View className="gap-3 rounded-2xl border border-edge bg-card p-6">
        <Text className="text-lg font-semibold text-foreground">
          Delete account
        </Text>
        <Text className="text-sm text-muted-foreground">
          Deletes this account and everything in it: your children, their
          answers, plans and progress. It can't be undone.
        </Text>
        <Button
          variant="outline"
          accessibilityLabel="Delete account"
          onPress={() => setDeleteOpen(true)}
        >
          Delete account
        </Button>
      </View>

      <Dialog open={deleteOpen} onOpenChange={open => !open && closeDelete()}>
        <DialogContent
          hideClose
          accessibilityLabel="Confirm deleting the account"
          className="max-w-sm rounded-2xl border border-edge-strong bg-surface-elevated p-8"
        >
          <View className="mb-5 gap-2">
            <Text
              accessibilityRole="header"
              className="text-center text-lg font-bold text-foreground"
            >
              Delete your account?
            </Text>
            <Text className="text-center text-sm leading-relaxed text-muted-foreground">
              Everything goes: your children, their answers, plans and progress.
              Type your email to confirm.
            </Text>
          </View>
          <Label
            nativeID="settings-delete-email"
            className="mb-1 text-foreground"
          >
            Your email
          </Label>
          <FormInput
            accessibilityLabel="Your email"
            accessibilityLabelledBy="settings-delete-email"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            value={confirmEmail}
            onChangeText={value => {
              setConfirmEmail(value);
              setDeleteError('');
            }}
          />
          {deleteError ? (
            <Text
              accessibilityRole="alert"
              className="mt-2 text-sm text-error-strong"
            >
              {deleteError}
            </Text>
          ) : null}
          <View className="mt-6 flex-row gap-3">
            <Button
              variant="destructive"
              className="h-11 flex-1 rounded-xl"
              disabled={!emailMatches || deleting}
              onPress={() => void onDeleteAccount()}
            >
              {deleting ? 'Deleting…' : 'Delete account'}
            </Button>
            <Button
              variant="outline"
              className="h-11 flex-1 rounded-xl"
              disabled={deleting}
              onPress={closeDelete}
            >
              Cancel
            </Button>
          </View>
        </DialogContent>
      </Dialog>
    </>
  );
}
