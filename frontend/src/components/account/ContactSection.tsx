import { GRIEVANCE_CONTACT, GRIEVANCE_RESPONSE_DAYS } from '@/lib/contact';

// "Questions and complaints": the published contact person and grievance period
// (docs/compliance.md C-35). Read-only; the values are in lib/contact.ts.
export default function ContactSection() {
  return (
    <section
      aria-labelledby="account-contact"
      className="space-y-3 rounded-2xl bg-card p-6 border-edge"
    >
      <h2 id="account-contact" className="text-lg font-semibold text-foreground">
        Questions and complaints
      </h2>
      <p className="text-sm text-muted-foreground">
        For a question or a complaint about your data or your child's, or to use any of your rights,
        write to our {GRIEVANCE_CONTACT.role} at{' '}
        <a
          href={`mailto:${GRIEVANCE_CONTACT.email}`}
          className="text-foreground underline underline-offset-2"
        >
          {GRIEVANCE_CONTACT.email}
        </a>{' '}
        from the email you signed in with.
      </p>
      <p className="text-sm text-muted-foreground">
        We answer within {GRIEVANCE_RESPONSE_DAYS} days. If you're not satisfied with the answer,
        you can complain to the data protection authority where you live.
      </p>
    </section>
  );
}
