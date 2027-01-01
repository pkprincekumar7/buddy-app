// Who parents write to with a question or a complaint about their data, and how soon they
// hear back: India's DPDP Rules 9 (a published contact person) and 14 (a published grievance
// response period of at most 90 days), and GDPR Art. 12(3) (one month), docs/compliance.md
// C-35. Shown in Account settings. Copied verbatim to frontend-app/src/lib/contact.ts.
//
// The owner fills in the real address before the first invitation: example.com is reserved
// and reaches no one. Keep the privacy notice (C-06) saying the same.
export const GRIEVANCE_CONTACT = {
  role: 'Grievance Officer',
  email: 'grievance@example.com',
} as const;

// Days to answer a grievance or a rights request: the shortest any market sets (GDPR's one
// month; India's at most 90).
export const GRIEVANCE_RESPONSE_DAYS = 30;
