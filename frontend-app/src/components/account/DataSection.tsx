import React, { useState } from 'react';
import * as Sharing from 'expo-sharing';
import { Text, View } from 'react-native';
import { account } from '@/api/account';
import { ApiError } from '@/api/errors';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { httpErrorMessage } from '@/lib/apiError';
import { writeExport } from '@/lib/exportFile';
import { toast } from '@/lib/toast';

// "Your data", as the web's (frontend/src/components/account/DataSection.tsx): a copy of
// everything (`GET /users/me/export`, docs/cognito-auth-plan.md 4.6), and withdrawing consent to
// the children's data (`DELETE /users/me/consents/child_data`, 4.8), which deletes every child
// and brings back the first-run step, or the permission to use AI
// (`DELETE /users/me/consents/ai_processing`, docs/compliance.md C-05), which deletes nothing and
// brings back the first-run step too. The web downloads the copy as a file; here it's written
// to a .json file in the app's cache (lib/exportFile.ts, which removes it at the next export or
// sign-out) and the share sheet offers that file (save to Files, mail it, …). On the first-run
// step (`onWithdrawn` not given) only the copy: there's no consent to withdraw yet.

type Withdrawable = 'child_data' | 'ai_processing';

const WITHDRAWALS: Record<
  Withdrawable,
  {
    call: () => Promise<void>;
    explain: string;
    button: string;
    dialog: string;
    title: string;
    warning: string;
    action: string;
    done: string;
  }
> = {
  child_data: {
    call: () => account.withdrawChildData(),
    explain:
      "Withdrawing consent to the processing of your children's data deletes every child and all their data. Your account stays; to add a child again you'll be asked to consent again.",
    button: "Withdraw consent for my children's data",
    dialog: 'Confirm withdrawing consent',
    title: 'Withdraw consent?',
    warning:
      "Every child and all their answers, plans and progress are deleted. It can't be undone.",
    action: 'Withdraw consent',
    done: "Consent withdrawn. Your children's data is being deleted.",
  },
  ai_processing: {
    call: () => account.withdrawAiProcessing(),
    explain:
      "Superpower's guidance is written by AI. Withdrawing permission to use AI stops it at once; nothing is deleted, and the app asks for the permission again before you can use it.",
    button: 'Withdraw permission to use AI',
    dialog: 'Confirm withdrawing permission to use AI',
    title: 'Withdraw permission to use AI?',
    warning:
      "The app can't be used without it: you'll be taken back to the first step, where you can give it again. Your children's data is kept.",
    action: 'Withdraw permission',
    done: 'Permission withdrawn. Nothing more is sent to AI.',
  },
};

export default function DataSection({
  onWithdrawn,
}: {
  onWithdrawn?: () => Promise<void>;
}) {
  const [exporting, setExporting] = useState(false);
  const [confirming, setConfirming] = useState<Withdrawable | null>(null);
  // What the dialog shows: kept after it closes, so it stays mounted and is closed by `open`
  // (unmounting a presented Modal swallows the next touch on iOS).
  const [shown, setShown] = useState<Withdrawable>('child_data');
  const [withdrawing, setWithdrawing] = useState(false);

  const onExport = async () => {
    setExporting(true);
    try {
      const copy = await account.export();
      const file = writeExport(copy);
      await Sharing.shareAsync(file.uri, {
        mimeType: 'application/json',
        UTI: 'public.json',
        dialogTitle: file.name,
      });
    } catch (e) {
      console.error('Export failed:', e);
      // Only the API's errors have words for the person; a file or share-sheet failure's
      // message is the platform's, so it gets the fallback.
      toast.error(
        httpErrorMessage(e instanceof ApiError ? e : undefined, {
          fallback: "Couldn't make the copy. Please try again.",
          codeMessages: {
            export_unavailable:
              "Couldn't make the copy just now. Please try again in a minute.",
          },
          statusMessages: {
            429: 'You can download a copy 3 times an hour. Try again later.',
          },
        }),
      );
    } finally {
      setExporting(false);
    }
  };

  const onWithdraw = async (consent: Withdrawable) => {
    setWithdrawing(true);
    try {
      await WITHDRAWALS[consent].call();
      setConfirming(null);
      toast.success(WITHDRAWALS[consent].done);
      await onWithdrawn?.();
    } catch (e) {
      console.error('Withdrawal failed:', e);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: "Couldn't withdraw consent. Please try again.",
        }),
      );
    } finally {
      setWithdrawing(false);
    }
  };

  return (
    <View className="gap-3 rounded-2xl border border-edge bg-card p-6">
      <Text className="text-lg font-semibold text-foreground">Your data</Text>
      <Text className="text-sm text-muted-foreground">
        Download a copy of everything Superpower holds about you and your
        children, as one JSON file.
      </Text>
      <Button
        variant="outline"
        disabled={exporting}
        accessibilityLabel="Download my data"
        onPress={() => void onExport()}
      >
        {exporting ? 'Preparing…' : 'Download my data'}
      </Button>
      {onWithdrawn
        ? (Object.keys(WITHDRAWALS) as Withdrawable[]).map(consent => (
            <View key={consent} className="gap-3">
              <Text className="pt-3 text-sm text-muted-foreground">
                {WITHDRAWALS[consent].explain}
              </Text>
              <Button
                variant="outline"
                disabled={withdrawing}
                accessibilityLabel={WITHDRAWALS[consent].button}
                onPress={() => {
                  setShown(consent);
                  setConfirming(consent);
                }}
              >
                {withdrawing && confirming === consent
                  ? 'Withdrawing…'
                  : WITHDRAWALS[consent].button}
              </Button>
            </View>
          ))
        : null}

      {onWithdrawn ? (
        <Dialog
          open={confirming !== null}
          onOpenChange={open => !open && !withdrawing && setConfirming(null)}
        >
          <DialogContent
            hideClose
            accessibilityLabel={WITHDRAWALS[shown].dialog}
            className="max-w-sm rounded-2xl border border-edge-strong bg-surface-elevated p-8"
          >
            <View className="mb-7 gap-2">
              <Text
                accessibilityRole="header"
                className="text-center text-lg font-bold text-foreground"
              >
                {WITHDRAWALS[shown].title}
              </Text>
              <Text className="text-center text-sm leading-relaxed text-muted-foreground">
                {WITHDRAWALS[shown].warning}
              </Text>
            </View>
            {/* The web's AlertDialog footer at phone width: stacked, the action above Cancel. */}
            <View className="gap-3">
              <Button
                variant="destructive"
                className="h-11 rounded-xl"
                disabled={withdrawing}
                onPress={() => void onWithdraw(shown)}
              >
                {withdrawing ? 'Withdrawing…' : WITHDRAWALS[shown].action}
              </Button>
              <Button
                variant="outline"
                className="h-11 rounded-xl"
                disabled={withdrawing}
                onPress={() => setConfirming(null)}
              >
                Cancel
              </Button>
            </View>
          </DialogContent>
        </Dialog>
      ) : null}
    </View>
  );
}
