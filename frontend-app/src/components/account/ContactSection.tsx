import React from 'react';
import { Linking, Text, View } from 'react-native';
import { GRIEVANCE_CONTACT, GRIEVANCE_RESPONSE_DAYS } from '@/lib/contact';
import { toast } from '@/lib/toast';

// "Questions and complaints", as the web's (frontend/src/components/account/ContactSection.tsx):
// the published contact person and grievance period (docs/compliance.md C-35). Read-only; the
// values are in lib/contact.ts.
export default function ContactSection() {
  const onEmail = () => {
    Linking.openURL(`mailto:${GRIEVANCE_CONTACT.email}`).catch((e: unknown) => {
      console.error('Opening the mail app failed:', e);
      toast.error(
        `Couldn't open your mail app. Write to ${GRIEVANCE_CONTACT.email}.`,
      );
    });
  };

  return (
    <View className="gap-3 rounded-2xl border border-edge bg-card p-6">
      <Text
        accessibilityRole="header"
        className="text-lg font-semibold text-foreground"
      >
        Questions and complaints
      </Text>
      <Text className="text-sm text-muted-foreground">
        For a question or a complaint about your data or your child's, or to use
        any of your rights, write to our {GRIEVANCE_CONTACT.role} at{' '}
        <Text
          accessibilityRole="link"
          accessibilityLabel={`Email ${GRIEVANCE_CONTACT.email}`}
          onPress={onEmail}
          className="text-foreground underline"
        >
          {GRIEVANCE_CONTACT.email}
        </Text>{' '}
        from the email you signed in with.
      </Text>
      <Text className="text-sm text-muted-foreground">
        We answer within {GRIEVANCE_RESPONSE_DAYS} days. If you're not satisfied
        with the answer, you can complain to the data protection authority where
        you live.
      </Text>
    </View>
  );
}
