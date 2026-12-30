import React, { useState } from 'react';
import { Share, Text, View } from 'react-native';
import { account } from '@/api/account';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { httpErrorMessage } from '@/lib/apiError';
import { toast } from '@/lib/toast';

// "Your data", as the web's (frontend/src/components/account/DataSection.tsx): a copy of
// everything (`GET /users/me/export`, docs/cognito-auth-plan.md 4.6), and withdrawing consent to
// the children's data (`DELETE /users/me/consents/child_data`, 4.8), which deletes every child
// and brings back the first-run step. The web downloads the copy as a file; here the share
// sheet offers it (save to Files, mail it, …).

export default function DataSection({
  onWithdrawn,
}: {
  onWithdrawn: () => Promise<void>;
}) {
  const [exporting, setExporting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);

  const onExport = async () => {
    setExporting(true);
    try {
      const copy = await account.export();
      await Share.share({
        title: `superpower-export-${new Date().toISOString().slice(0, 10)}.json`,
        message: JSON.stringify(copy, null, 2),
      });
    } catch (e) {
      console.error('Export failed:', e);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, {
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

  const onWithdraw = async () => {
    setWithdrawing(true);
    try {
      await account.withdrawChildData();
      setConfirming(false);
      toast.success(
        "Consent withdrawn. Your children's data is being deleted.",
      );
      await onWithdrawn();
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
      <Text className="pt-3 text-sm text-muted-foreground">
        Withdrawing consent to the processing of your children's data deletes
        every child and all their data. Your account stays; to add a child again
        you'll be asked to consent again.
      </Text>
      <Button
        variant="outline"
        disabled={withdrawing}
        accessibilityLabel="Withdraw consent for my children's data"
        onPress={() => setConfirming(true)}
      >
        {withdrawing
          ? 'Withdrawing…'
          : "Withdraw consent for my children's data"}
      </Button>

      <Dialog
        open={confirming}
        onOpenChange={open => !open && !withdrawing && setConfirming(false)}
      >
        <DialogContent
          hideClose
          accessibilityLabel="Confirm withdrawing consent"
          className="max-w-sm rounded-2xl border border-edge-strong bg-surface-elevated p-8"
        >
          <View className="mb-7 gap-2">
            <Text
              accessibilityRole="header"
              className="text-center text-lg font-bold text-foreground"
            >
              Withdraw consent?
            </Text>
            <Text className="text-center text-sm leading-relaxed text-muted-foreground">
              Every child and all their answers, plans and progress are deleted.
              It can't be undone.
            </Text>
          </View>
          {/* The web's AlertDialog footer at phone width: stacked, the action above Cancel. */}
          <View className="gap-3">
            <Button
              variant="destructive"
              className="h-11 rounded-xl"
              disabled={withdrawing}
              onPress={() => void onWithdraw()}
            >
              {withdrawing ? 'Withdrawing…' : 'Withdraw consent'}
            </Button>
            <Button
              variant="outline"
              className="h-11 rounded-xl"
              disabled={withdrawing}
              onPress={() => setConfirming(false)}
            >
              Cancel
            </Button>
          </View>
        </DialogContent>
      </Dialog>
    </View>
  );
}
