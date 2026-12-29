# Ordered signing

Signing requests follow the owner's ordered list, with a separate private link
for every person. The list can be rearranged before links are created. Creating
links fixes the order and the PDF.

The owner can copy every link immediately and see each person's status. Later
recipients see a waiting screen until earlier requests are signed or revoked.
The next recipient reviews a PDF containing the earlier signatures.

When SMTP is configured, the owner can have PaperSign email the first signer
while creating the links ("Email … the signing link now", on by default; the API
field is `sendEmail`). The email is sent after the links are committed and
recorded as `invitation_email_accepted` or `invitation_email_failed`; a failure
leaves the links in place and the owner can send it again with Email. The owner
is never emailed about their own turn. Otherwise invitation emails keep their
preview and explicit send step.

PaperSign then emails each recipient automatically once their turn opens, after
an earlier request is signed or revoked. The document history records whether
that email was sent (`turn_email_sent`) or failed (`turn_email_failed`); a
failure never undoes the signature or revocation that caused it.

With email configured, the worker also watches the current signer's link:

- Two days before it expires, the signer gets one reminder with the same link
  (`reminder_sent` or `reminder_failed`). Signers whose turn has not opened get
  none.
- When it expires, the owner gets one email with a button to the document,
  where they renew the link or revoke the request (`expiry_notice_sent` or
  `expiry_notice_failed`).
- A renewed link is emailed to its signer straight away
  (`invitation_email_accepted` with `sentWith: "invitation_reissued"`).

Each of these goes out once per link expiry, so a renewed link or an opened turn
can get its own reminder later. The owner gets none of them about their own
link. Links that had already expired when this was installed get no late
notice.

## Revoking the last request

Revoking a request skips that person. When it is the last one that is still
open and nobody has signed, the owner's own signature included, PaperSign
refuses with 409 and the link stays valid: a document is never completed without
a signature. Cancel the signing request instead.

## Declining

The signer whose turn it is can decline instead of signing ("I won't sign
this" under the signing form). Like signing, it needs the mailbox check and a
review of the current PDF. The reason is optional, at most 500 characters.

- The decline is kept as evidence with the reason (`signature_declined`), and
  the signer sees that they declined. It cannot be undone.
- The owner gets an email with the reason and a button to the document
  (`decline_email_sent` or `decline_email_failed`).
- Signing stops. Later signers keep waiting and get no reminders, and the
  owner cannot revoke other requests in the meantime. The owner chooses:
  **Cancel signing request**, or **Continue without** that signer
  (`declined_signer_skipped`). Continuing opens the next turn as a revocation
  does. When nobody is left, the document completes, unless nobody signed it:
  then the owner cancels it.

The API is `POST /api/sign/:token/decline` (`reviewId`, `revision`, `reason`)
and `POST /api/documents/:id/invitations/:invitationId/continue`.

## Signatures and downloads

- Newly uploaded PNGs automatically lose white and near-white backgrounds, with
  antialiased edges adjusted to avoid white halos. Preview and server processing
  use the same cleanup; all-white files are rejected.
- Delete removes the selected editable signature field from the document without
  deleting its saved account signature. Typing, dialogs and locked documents are
  protected from this shortcut.
- Recipient field width and height resize independently with the corner handle
  or Alt+arrow keys, within the page bounds. PNG signature placements keep their
  aspect ratio; recipient signature ink is fitted without distortion.
- Owners and invited signers can scroll through the entire PDF. Page navigation
  remains available. The viewer loads each PDF once and renders nearby pages with
  bounded canvas memory.
- A download is named `…-signed.pdf` only when somebody signed the document.
- **Advanced download** opens a modal containing **Rasterize the download**.
  The ordinary **Prepare download** action always preserves the PDF's original
  text and content, even after a previous rasterized export.

## Consistency and privacy

- The server assigns positive, unique positions from the submitted recipient list.
  Duplicate email addresses and field IDs are rejected.
- Document row locks serialize signing, revocation and export decisions. The
  signature endpoint rechecks eligibility after acquiring the lock.
- PDF previews and signature acceptance require the reviewed document revision.
  A concurrent change requires the recipient to review again and renew consent.
- Recipient metadata exposes only that person's position and the number of
  earlier unfinished requests, without other people's names, emails or links.
- Cumulative previews start with the frozen owner PDF and accepted signature
  copies. Removing a reusable account signature cannot alter that document.
- Each link expires seven days after that signer's turn opens, so time the
  earlier signers take does not count. The link stays the same; the history
  records the old and the new date as `invitation_extended`, and the turn email
  gives the new date. An expired current signer blocks the queue until the owner
  reissues or revokes that request.

## Migration

`drizzle/0002_serial_signing.sql` adds `invitation.signing_order`. Accepted
historical signatures are ordered first by signing time; remaining requests use
creation time and ID as a deterministic order. Tokens, signature files, document
content and existing consent records are preserved.

Releases from before this migration cannot create invitations afterwards. Going
back to one requires restoring the pre-migration database and files together
with that release.

`drizzle/0013_signing_reminders.sql` adds `invitation.reminder_sent_for` and
`invitation.expiry_notice_sent_for`: the expiry each email was sent for. It
marks links that had already expired as noticed. Earlier releases ignore both
columns.

`drizzle/0014_declining.sql` adds `invitation.declined_at`,
`invitation.decline_reason` and `invitation.continued_without_at`, and allows
`decline` evidence records. An earlier release does not know the `declined`
state: go back to one only before anyone has declined, or restore the database
from before this migration.
