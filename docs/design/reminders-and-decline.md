# Reminders and declining to sign

Design note, December 2026. Christian Zachariasen accepted all three
decisions at the end on 14 December 2026. The first part of decision 1 (the
seven days start when a turn opens) is in #8; the rest is not built yet.

## How it works today

- Every signer's link lasts seven days from the moment the owner sends the
  request. The clock does not restart when a signer's turn opens.
- Signing is serial. A pending signer whose link has expired holds up everyone
  after them until the owner renews the link or revokes the request.
- The owner can copy a link, email it, renew it once it has expired (a new
  seven-day link; the old one stops working) or revoke the request.
- Nobody gets a reminder. The owner is not told when a link expires.
- A signer who does not want to sign can only ignore the email. The owner
  learns nothing until the link expires.

The first point causes the worst case. With three signers, if the first takes
six days, the second has one day left when their turn opens, and the third
signer's link can expire before their turn ever comes.

## Reminders

1. **Start the seven days when the turn opens.** When a signer's turn opens,
   their link gets a new expiry seven days ahead. The link itself stays the
   same. The turn email already gives the expiry date. The history records
   `invitation_extended` with the old and the new date.
2. **One reminder, two days before expiry.** If the current signer has not
   signed when two days are left, PaperSign emails them once: "Reminder:
   Alex Morgan is waiting for your signature on Lease renewal.pdf", with the
   same link and the expiry date. No reminder goes to signers whose turn has
   not opened yet, and none when email is off.
3. **Tell the owner when a link expires.** "Jordan Lee's signing link for
   Lease renewal.pdf has expired", with a button to the document. There the
   owner renews or revokes, as today. Renewing a link also emails the new link
   to the signer when email is on (today the owner has to send it separately).

The worker's existing ten-second check finds due reminders and expiries. Each
email is recorded in the document history (`reminder_sent`, `expiry_notice_sent`)
and never sent twice. None of this touches the evidence record.

There is no per-document switch to turn reminders off in the first version.

## Declining to sign

The signing page gets a quiet "I won't sign this" link next to the sign
button.

- **Who can decline.** Only the signer whose turn it is, after the same
  mailbox check as for signing. A forwarded link alone cannot decline for
  someone.
- **What they give.** An optional reason, up to 500 characters, and a
  confirmation step: "Alex Morgan will be told you declined. You cannot undo
  this."
- **What happens.** The request becomes `declined`. The document stops: later
  turns do not open. The owner gets an email: "Jordan Lee declined to sign
  Lease renewal.pdf", with the reason. The document list says "Jordan Lee
  declined".
- **What the owner can do.** Cancel the signing request, as today, or choose
  "Continue without Jordan Lee", which opens the next turn the way a
  revocation does. If nobody is left, the document completes.

## In the evidence record

A decline is kept as evidence in the same way as an acceptance: who declined,
how they proved their mailbox, which revision and PDF hash they were shown,
when, and the reason in their own words. It is part of the signed manifest.

What people read:

- `report.txt`: `Declined to sign: Jordan Lee <jordan@example.invalid> at
2026-12-14T09:12:44Z. Reason: "The rent figure on page 2 is wrong."`
  (beside the existing `Did not sign (revoked): …` lines).
- The signer's record page, when the owner continued without them:
  "Signing finished without everyone. Only the people listed as signed below
  signed this document." Each person shows Signed, Declined or Revoked.
- When the owner cancels after a decline, the outcome stays `cancelled` and
  the decline is listed with the reason.

Outcome values in the manifest: `all-signed`, `owner-signed`, `cancelled` and
`completed-with-revocations` keep their meaning. A new `completed-with-declines`
covers a document completed after one or more declines (also when some
requests were revoked). Records with a decline use format
`papersign-evidence-v2`, so a verifier from an older archive refuses them
with a clear message instead of a mismatch. Existing records do not change.

## Decisions

Accepted as written on 14 December 2026.

1. Reminders as above: the seven days start when a turn opens, one reminder
   two days before expiry, the owner told when a link expires, and a renewed
   link emailed automatically.
2. Declining as above: mailbox check first, optional reason, the document
   stops, and the owner chooses between cancel and continue without them.
3. Evidence as above: a decline record with the signer's reason inside the
   signed manifest, the new outcome `completed-with-declines`, and format v2
   only for records with a decline.
