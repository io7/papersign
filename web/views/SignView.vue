<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from "vue";
import { useRoute } from "vue-router";
import {
  Feather,
  Check,
  ChevronLeft,
  ChevronRight,
  PenLine,
  Clock3,
  Mail,
  RefreshCw,
  Download,
  ArrowRight,
  ShieldCheck,
  ZoomIn,
  ZoomOut,
} from "@lucide/vue";
import PdfStage from "../components/PdfStage.vue";
import PlacementBox from "../components/PlacementBox.vue";
import SignatureInput from "../components/SignatureInput.vue";
import { api, json, currentUser, errorMessage } from "../api";
import { setPageTitle } from "../page";
import { fitPdfText, normalizePdfText } from "../../shared/pdf-text";
import {
  defaultDateStyle,
  suggestFieldText,
  suggestionKind,
  type PlaceDateSettings,
} from "../../shared/place-date";
import type {
  RecipientTextField,
  Signature,
  SigningRequest,
} from "../../shared/types";
import type { SigningVerification } from "../../shared/signing-consent";
import type { EvidenceReceipt } from "../../shared/evidence";
const route = useRoute(),
  token = String(route.params.token);
const details = ref<
  SigningRequest & {
    verification: SigningVerification;
    recordVerification?: SigningVerification;
    consent: { version: string; text: string };
    canUseSavedSignature: boolean;
    canSaveSignature: boolean;
    placeDate?: PlaceDateSettings | null;
    cancelled?: boolean;
  }
>();
const completedRecord = ref<{
  state: "waiting" | "preparing" | "failed" | "ready" | "unavailable";
  outcome?: string;
  evidenceComplete?: boolean;
  timestamp?: {
    state:
      "available" | "failed" | "pending" | "not-configured" | "not-requested";
  };
  receipt?: EvidenceReceipt;
  participants?: Array<{ name: string; order: number; state: string }>;
}>();
const needsVerification = computed(() => {
  const request = details.value;
  return Boolean(
    request &&
    request.state !== "signed" &&
    request.signingStatus !== "waiting" &&
    request.canSign &&
    !request.verification?.verified,
  );
});
// The verification panel and the signing-record panel show their errors next
// to their own controls instead of at the top of the page.
const errorShownInPanel = computed(
  () => needsVerification.value || details.value?.state === "signed",
);
const verificationBase = computed(
  () =>
    `/sign/${token}${details.value?.state === "signed" ? "/record" : ""}/verification`,
);
// Account holders prove the invited address with their authenticator; the
// email code stays available as a fallback.
type VerifyMode = "account" | "authenticator" | "email";
const chosenMode = ref<VerifyMode>();
const verifyMode = computed<VerifyMode>(() => {
  const status = details.value?.verification;
  if (chosenMode.value) return chosenMode.value;
  if (status?.accountSession) return "account";
  if (status?.authenticatorAvailable) return "authenticator";
  return "email";
});
const verifyHeading = computed(() =>
  verifyMode.value === "email"
    ? "Verify your email to sign"
    : "Confirm it's you to sign",
);
const authenticatorCode = ref("");
function chooseMode(mode: VerifyMode) {
  chosenMode.value = mode;
  authenticatorCode.value = "";
  error.value = "";
}
const verificationCode = ref(""),
  codeSent = ref(false),
  resendSeconds = ref(0),
  pdfReady = ref(false),
  reviewId = ref(""),
  receipt = ref<{ id: string; hash: string }>();
let resendTimer: ReturnType<typeof setInterval> | undefined;
onBeforeUnmount(() => clearInterval(resendTimer));
const textValues = ref<Record<string, string>>({});
const textFields = computed(() => details.value?.textFields ?? []);
function textProblem(field: RecipientTextField, text: string) {
  try {
    const page = details.value?.pages[field.pageIndex];
    if (!page)
      throw new Error("This field's page is unavailable. Reload the request.");
    fitPdfText(
      text,
      field.fontSize,
      field.width * page.width,
      field.height * page.height,
    );
    return "";
  } catch (e) {
    const message = errorMessage(e);
    return message.includes("does not fit")
      ? "This text does not fit. Shorten it or ask the sender for a larger field."
      : message;
  }
}
const textFieldErrors = computed(() => {
  const errors: Record<string, string> = {};
  for (const field of textFields.value) {
    const problem = textProblem(field, textValues.value[field.id] ?? "");
    if (problem) errors[field.id] = problem;
  }
  return errors;
});
// Place-and-date fields start with the signer's saved place and today's date,
// and date fields with today's date. A suggestion only fills a field the
// signer has not typed in, and only when it fits the field.
const suggestions = ref<Record<string, string>>({});
const editedFields = new Set<string>();
function applySuggestions() {
  const fallback = defaultDateStyle(
    navigator.languages?.length ? navigator.languages : [navigator.language],
  );
  const today = new Date(),
    next: Record<string, string> = {};
  for (const field of textFields.value) {
    const text = suggestFieldText(
      field.label,
      details.value?.placeDate,
      today,
      fallback,
    );
    if (!text || textProblem(field, text)) continue;
    next[field.id] = text;
    const current = textValues.value[field.id] ?? "";
    if (
      !editedFields.has(field.id) &&
      (!current.trim() || current === suggestions.value[field.id])
    )
      textValues.value[field.id] = text;
  }
  suggestions.value = next;
}
function textEdited(id: string) {
  editedFields.add(id);
  consent.value = false;
}
// Account holders without a saved place learn where to save one.
function placeTip(field: RecipientTextField) {
  const kind = suggestionKind(field.label);
  return Boolean(
    details.value?.canUseSavedSignature &&
    !details.value.placeDate?.place &&
    (kind === "place-date" || kind === "place"),
  );
}
const textFieldsValid = computed(
  () => Object.keys(textFieldErrors.value).length === 0,
);
const signatures = ref<Signature[]>([]),
  selected = ref(""),
  signature = ref<{ png: string; source: "drawn" | "uploaded" } | null>(null),
  method = ref<"new" | "saved">("new");
const name = ref(""),
  consent = ref(false),
  saveToAccount = ref(false),
  busy = ref(false),
  loading = ref(true),
  error = ref(""),
  pageIndex = ref(0),
  pdfStage = ref<InstanceType<typeof PdfStage>>(),
  refreshNotice = ref("");
const pdfUrl = computed(
  () => `/api/sign/${token}/pdf?revision=${details.value?.revision}`,
);
const savedImage = (id: string) => `/api/sign/${token}/signatures/${id}/image`;
const preview = computed(() =>
  method.value === "saved" && selected.value
    ? savedImage(selected.value)
    : signature.value?.png,
);
// Saved signatures open with a session as the invited address, or once this
// request was verified with that account's authenticator. Loaded once; the
// drawing pad stays available if they cannot be loaded.
let savedSignaturesLoaded = false;
async function loadSavedSignatures() {
  if (
    savedSignaturesLoaded ||
    details.value?.state !== "pending" ||
    !details.value.canUseSavedSignature
  )
    return;
  savedSignaturesLoaded = true;
  try {
    signatures.value = await api(`/sign/${token}/signatures`);
  } catch {
    savedSignaturesLoaded = false;
    return;
  }
  selected.value = signatures.value[0]?.id ?? "";
  if (selected.value) method.value = "saved";
}
function jumpToPage(index: number) {
  pageIndex.value = index;
  pdfStage.value?.scrollToPage(index);
}
// The stage opens on the signer's field; zoom makes small print readable on
// a phone without zooming the whole page.
const ZOOM_STEPS = [1, 1.5, 2, 3];
const zoom = ref(1);
const signatureFocus = computed(() => {
  const field = details.value?.field;
  return field
    ? { pageIndex: field.pageIndex, y: field.y + field.height / 2 }
    : undefined;
});
function zoomBy(step: number) {
  const next = ZOOM_STEPS.indexOf(zoom.value) + step;
  if (next >= 0 && next < ZOOM_STEPS.length) zoom.value = ZOOM_STEPS[next];
}
let recordAccountTried = false;
async function load(resetIdentity = true) {
  details.value = await api(`/sign/${token}`);
  setPageTitle(`Sign ${details.value!.documentName}`);
  textValues.value = Object.fromEntries(
    (details.value?.textFields ?? []).map((field) => [
      field.id,
      textValues.value[field.id] ?? "",
    ]),
  );
  applySuggestions();
  consent.value = false;
  if (resetIdentity) {
    name.value = details.value!.name;
    pageIndex.value = details.value!.field.pageIndex;
  }
  // Signed in as this signer with the authenticator: that session opens the
  // signing record without an email code. Tried once per page; on failure the
  // email code below remains.
  const record = details.value?.recordVerification;
  if (
    details.value?.state === "signed" &&
    record?.accountSession &&
    !record.verified &&
    !recordAccountTried
  ) {
    recordAccountTried = true;
    try {
      await api(`/sign/${token}/record/verification/account`, {
        method: "POST",
        body: json({ revision: details.value.revision }),
      });
      details.value = await api(`/sign/${token}`);
    } catch {
      /* the email code stays available */
    }
  }
  if (
    details.value?.state === "signed" &&
    details.value.recordVerification?.verified
  )
    completedRecord.value = await api(`/sign/${token}/record`);
  await loadSavedSignatures();
}
// The final PDF and its independent timestamp are prepared in the background.
// While either is on its way the page asks again by itself: every 2 seconds
// at first, then less often, and it hands back to "Check again" after ten
// minutes. It pauses while the tab is hidden.
const RECORD_POLL_LIMIT = 10 * 60_000;
const recordPollStopped = ref(false);
let recordPollTimer: ReturnType<typeof setTimeout> | undefined,
  recordPollStarted = 0;
const recordPending = computed(() => {
  const record = completedRecord.value;
  if (record?.state === "preparing") return true;
  return record?.state === "ready" && record.timestamp?.state === "pending";
});
const recordAnnouncement = computed(() => {
  if (completedRecord.value?.state === "preparing")
    return recordPollStopped.value
      ? "Generating the final PDF is taking longer than usual."
      : "Generating the final PDF.";
  if (completedRecord.value?.state === "ready")
    return "The final PDF is ready.";
  return "";
});
const timestampNote = computed(() => {
  switch (completedRecord.value?.timestamp?.state) {
    case undefined:
      return "";
    case "available":
      return "An independent timestamp is included in the signing evidence.";
    case "pending":
      return recordPollStopped.value
        ? "An independent timestamp is being requested. Check again before saving the evidence package."
        : "An independent timestamp is being requested. This page updates when it arrives.";
    case "failed":
      return "The independent timestamp could not be obtained. This record currently contains PaperSign's recorded times only.";
    default:
      return "Independent timestamping is not configured. This record contains PaperSign's recorded times only.";
  }
});
function recordPollDelay(elapsed: number) {
  if (elapsed < 30_000) return 2_000;
  if (elapsed < 2 * 60_000) return 5_000;
  return 15_000;
}
function scheduleRecordPoll() {
  clearTimeout(recordPollTimer);
  recordPollTimer = undefined;
  if (!recordPending.value || recordPollStopped.value) return;
  if (!recordPollStarted) recordPollStarted = Date.now();
  const elapsed = Date.now() - recordPollStarted;
  if (elapsed >= RECORD_POLL_LIMIT) {
    recordPollStopped.value = true;
    return;
  }
  recordPollTimer = setTimeout(pollRecord, recordPollDelay(elapsed));
}
async function pollRecord() {
  recordPollTimer = undefined;
  // A hidden tab waits; becoming visible asks again at once.
  if (document.hidden) return;
  try {
    completedRecord.value = await api(`/sign/${token}/record`);
  } catch (e) {
    error.value = errorMessage(e);
    recordPollStopped.value = true;
    return;
  }
  scheduleRecordPoll();
}
function resumeRecordPoll() {
  if (
    !document.hidden &&
    recordPending.value &&
    !recordPollStopped.value &&
    !recordPollTimer
  )
    void pollRecord();
}
async function checkRecordAgain() {
  recordPollStopped.value = false;
  recordPollStarted = 0;
  await checkAgain();
  scheduleRecordPoll();
}
watch(recordPending, (pending) => {
  if (pending) scheduleRecordPoll();
  else {
    clearTimeout(recordPollTimer);
    recordPollTimer = undefined;
    recordPollStarted = 0;
  }
});
document.addEventListener("visibilitychange", resumeRecordPoll);
onBeforeUnmount(() => {
  clearTimeout(recordPollTimer);
  document.removeEventListener("visibilitychange", resumeRecordPoll);
});
async function checkAgain() {
  busy.value = true;
  error.value = "";
  refreshNotice.value = "";
  try {
    await load();
    if (details.value?.signingStatus === "waiting")
      refreshNotice.value =
        "It is not your turn yet. Check again after the earlier signers have finished.";
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  try {
    await load();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loading.value = false;
  }
});
watch([name, signature, selected, method], () => {
  consent.value = false;
});
function reviewState(state: {
  url: string;
  ready: boolean;
  reviewId?: string;
}) {
  if (state.url !== pdfUrl.value) return;
  pdfReady.value = state.ready && Boolean(state.reviewId);
  reviewId.value = state.reviewId ?? "";
  if (!pdfReady.value) consent.value = false;
}
async function sendCode() {
  if (!details.value) return;
  busy.value = true;
  error.value = "";
  try {
    const response = await api<{ resendAfterSeconds: number }>(
      `${verificationBase.value}/send`,
      { method: "POST", body: json({ revision: details.value.revision }) },
    );
    codeSent.value = true;
    verificationCode.value = "";
    resendSeconds.value = response.resendAfterSeconds;
    clearInterval(resendTimer);
    resendTimer = setInterval(() => {
      if (resendSeconds.value > 0) resendSeconds.value--;
      else clearInterval(resendTimer);
    }, 1000);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
async function verifyCode() {
  if (!details.value) return;
  busy.value = true;
  error.value = "";
  try {
    await api(`${verificationBase.value}/confirm`, {
      method: "POST",
      body: json({
        revision: details.value.revision,
        code: verificationCode.value,
      }),
    });
    verificationCode.value = "";
    await load(false);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
async function verifyWith(proof: "account" | "authenticator") {
  if (!details.value) return;
  busy.value = true;
  error.value = "";
  const body: { revision: number; code?: string } = {
    revision: details.value.revision,
  };
  if (proof === "authenticator") body.code = authenticatorCode.value;
  try {
    await api(`/sign/${token}/verification/${proof}`, {
      method: "POST",
      body: json(body),
    });
    authenticatorCode.value = "";
    await load(false);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
function downloadReceipt() {
  if (!receipt.value || !details.value) return;
  const bytes = new Blob(
    [
      JSON.stringify(
        {
          format: "papersign-acceptance-receipt-v1",
          documentName: details.value.documentName,
          acceptanceId: receipt.value.id,
          acceptanceHash: receipt.value.hash,
        },
        null,
        2,
      ),
    ],
    { type: "application/json" },
  );
  const url = URL.createObjectURL(bytes),
    link = document.createElement("a");
  link.href = url;
  link.download = "papersign-acceptance-receipt.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function participantLabel(state: string) {
  if (state === "signed") return "Signed";
  if (state === "declined") return "Declined";
  return "Revoked";
}
// Declining: a quiet link under the signing form opens this dialog.
const declineDialog = ref<HTMLDialogElement>(),
  declineReason = ref(""),
  declineError = ref("");
function openDecline() {
  declineError.value = "";
  declineDialog.value?.showModal();
}
function closeDecline() {
  declineDialog.value?.close();
}
async function decline() {
  if (!details.value?.canSign || !reviewId.value || busy.value) return;
  busy.value = true;
  declineError.value = "";
  try {
    await api(`/sign/${token}/decline`, {
      method: "POST",
      body: json({
        reviewId: reviewId.value,
        revision: details.value.revision,
        reason: declineReason.value.trim() || undefined,
      }),
    });
    closeDecline();
    await load();
  } catch (e) {
    declineError.value = errorMessage(e);
    await load(false).catch(() => {});
  } finally {
    busy.value = false;
  }
}
async function sign() {
  if (
    !details.value?.canSign ||
    !details.value.verification?.verified ||
    !pdfReady.value ||
    !reviewId.value ||
    !consent.value ||
    !textFieldsValid.value
  )
    return;
  busy.value = true;
  error.value = "";
  try {
    const submittedText = textFields.value.map((field) => ({
      id: field.id,
      text: normalizePdfText(textValues.value[field.id] ?? ""),
    }));
    let signatureId = method.value === "saved" ? selected.value : undefined;
    if (
      !signatureId &&
      saveToAccount.value &&
      details.value.canSaveSignature &&
      signature.value
    ) {
      const saved = await api<Signature>("/signatures", {
        method: "POST",
        body: json({ name: "My signature", ...signature.value }),
      });
      signatureId = saved.id;
      signatures.value.push(saved);
      selected.value = saved.id;
      method.value = "saved";
    }
    const result = await api<{
      acceptanceReceiptId: string;
      acceptanceReceiptHash: string;
    }>(`/sign/${token}`, {
      method: "POST",
      body: json({
        name: name.value,
        consent: consent.value,
        consentVersion: details.value.consent.version,
        reviewId: reviewId.value,
        revision: details.value.revision,
        textValues: submittedText,
        ...(signatureId ? { signatureId } : { png: signature.value?.png }),
      }),
    });
    receipt.value = {
      id: result.acceptanceReceiptId,
      hash: result.acceptanceReceiptHash,
    };
    // The signing code's resend wait does not apply to the record code: the
    // server limits each purpose separately.
    codeSent.value = false;
    resendSeconds.value = 0;
    clearInterval(resendTimer);
    await load();
  } catch (e) {
    error.value = errorMessage(e);
    consent.value = false;
    // A request may have changed while the signer was reviewing it.
    // Refresh the document and require consent to that current version.
    await load(false).catch(() => {});
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="sign-page">
    <header class="sign-header">
      <RouterLink to="/" class="brand"
        ><Feather :size="26" /><span
          >PaperSign<span class="brand-dot">.</span></span
        ></RouterLink
      ><RouterLink
        v-if="!currentUser && !signatures.length"
        :to="{ path: '/login', query: { next: route.fullPath } }"
        class="text-button"
        >Sign in to use saved signatures</RouterLink
      ><span v-else-if="currentUser" class="muted">{{ currentUser.name }}</span>
    </header>
    <p v-if="loading" class="loading" role="status">
      Opening your signing request…
    </p>
    <p v-if="error && !errorShownInPanel" class="notice error" role="alert">
      {{ error }}
    </p>
    <template v-if="details"
      ><div v-if="details.state === 'signed'" class="sign-complete sign-signed">
        <span class="completion-icon"><Check :size="30" /></span>
        <h1>Your signature is in place.</h1>
        <p class="signed-document">{{ details.documentName }}</p>
        <p class="signed-status">
          {{
            details.cancelled
              ? "This signing request was cancelled. Your accepted signature remains in its preserved signing record."
              : details.completed
                ? "Signing has finished. You can get the final PDF and its signing record below."
                : "The next person can now sign. Keep this link to get the final PDF once signing has finished."
          }}
        </p>
        <button
          v-if="receipt"
          class="button secondary signed-receipt"
          @click="downloadReceipt"
        >
          <Download :size="17" />Save my acceptance receipt
        </button>
        <section
          class="record-access panel"
          aria-labelledby="record-access-heading"
        >
          <h2 id="record-access-heading">Your signing record</h2>
          <p class="sr-only" role="status">{{ recordAnnouncement }}</p>
          <template v-if="!details.recordVerification?.verified">
            <p>
              Verify
              <strong>{{ details.recordVerification?.emailHint }}</strong> again
              to access the completed PDF. This access remains available after
              the signing invitation expires.
            </p>
            <p
              v-if="!details.recordVerification?.deliveryAvailable"
              class="notice error"
              role="alert"
            >
              Email verification is unavailable. Ask the sender to contact the
              PaperSign administrator.
            </p>
            <template v-else>
              <p v-if="error" class="notice error" role="alert">
                {{ error }}
              </p>
              <form v-if="codeSent" @submit.prevent="verifyCode">
                <label class="field" for="record-email-code"
                  >Email verification code
                  <input
                    id="record-email-code"
                    v-model="verificationCode"
                    class="code-input"
                    type="text"
                    inputmode="numeric"
                    autocomplete="one-time-code"
                    pattern="[0-9]{6}"
                    minlength="6"
                    maxlength="6"
                    required
                    :disabled="busy"
                  />
                </label>
                <p class="hint">
                  Enter the six-digit code in this browser within 10 minutes.
                </p>
                <button
                  class="button primary full"
                  :disabled="busy || !/^\d{6}$/.test(verificationCode)"
                >
                  {{ busy ? "Verifying…" : "Open signing record" }}
                </button>
              </form>
              <button
                :class="
                  codeSent ? 'text-button resend' : 'button primary full send'
                "
                :disabled="busy || resendSeconds > 0"
                @click="sendCode"
              >
                {{
                  resendSeconds > 0
                    ? `Send another code in ${resendSeconds}s`
                    : codeSent
                      ? "Send another code"
                      : busy
                        ? "Sending code…"
                        : "Send verification code"
                }}
              </button>
            </template>
          </template>
          <template v-else-if="completedRecord?.state === 'ready'">
            <p v-if="completedRecord.outcome === 'cancelled'" class="notice">
              The sender cancelled this signing request. The record preserves
              signatures accepted before cancellation. It is not a fully signed
              agreement.
            </p>
            <p
              v-else-if="completedRecord.outcome === 'completed-with-declines'"
              class="notice"
            >
              Signing finished without everyone. Only the people listed as
              signed below signed this document.
            </p>
            <p
              v-else-if="
                completedRecord.outcome === 'completed-with-revocations'
              "
              class="notice"
            >
              Signing finished with revoked requests. Only the people listed as
              signed below signed this document.
            </p>
            <p v-else>All requested signatures are complete.</p>
            <p v-if="completedRecord.evidenceComplete === false" class="notice">
              This document includes signatures added before PaperSign preserved
              signing evidence. You can download the final PDF, but a complete
              signing record cannot be created for those earlier signatures.
            </p>
            <ul class="record-participants">
              <li
                v-for="participant in completedRecord.participants"
                :key="participant.order"
              >
                <span>{{ participant.name }}</span
                ><span>{{ participantLabel(participant.state) }}</span>
              </li>
            </ul>
            <div class="record-downloads">
              <a
                class="button primary full"
                :href="`/api/sign/${token}/record/pdf`"
                ><Download :size="17" />Download final PDF</a
              >
              <a
                v-if="
                  completedRecord.evidenceComplete && completedRecord.receipt
                "
                class="button secondary"
                :href="`/api/sign/${token}/record/evidence`"
                >Download signing evidence</a
              >
              <a
                v-if="
                  completedRecord.evidenceComplete && completedRecord.receipt
                "
                class="text-button"
                :href="`/api/sign/${token}/record/receipt`"
                >Save verification receipt</a
              >
            </div>
            <p
              v-if="completedRecord.evidenceComplete && completedRecord.receipt"
              class="hint"
            >
              Keep the receipt separately from the evidence download. It lets
              you check later that the preserved record is the same one.
            </p>
            <p v-if="timestampNote" class="hint" role="status">
              {{ timestampNote }}
            </p>
            <button
              v-if="
                completedRecord.timestamp?.state === 'pending' &&
                recordPollStopped
              "
              class="text-button"
              :disabled="busy"
              @click="checkRecordAgain"
            >
              {{ busy ? "Checking…" : "Check timestamp status" }}
            </button>
          </template>
          <template v-else-if="completedRecord?.state === 'preparing'">
            <div v-if="!recordPollStopped" class="record-preparing">
              <span class="record-spinner" aria-hidden="true"></span>
              <div>
                <p class="record-preparing-title">Generating the final PDF…</p>
                <p class="record-preparing-hint">
                  This page updates by itself when it is ready.
                </p>
              </div>
            </div>
            <template v-else>
              <p>
                Generating the final PDF is taking longer than usual. Check
                again in a few minutes.
              </p>
              <button
                class="button secondary full check"
                :disabled="busy"
                @click="checkRecordAgain"
              >
                <RefreshCw :size="17" />{{ busy ? "Checking…" : "Check again" }}
              </button>
            </template>
          </template>
          <template v-else>
            <p role="status">
              {{
                completedRecord?.state === "unavailable"
                  ? "This document has no preserved completion record. Ask the sender for its existing PDF download."
                  : completedRecord?.state === "failed"
                    ? "The final PDF could not be prepared. Ask the sender to retry preparing it."
                    : completedRecord?.state === "waiting"
                      ? "Other signing requests are still open. The final PDF will be available when signing finishes."
                      : "The final PDF and signing record are being prepared."
              }}
            </p>
            <button
              class="button secondary full check"
              :disabled="busy"
              @click="checkAgain"
            >
              <RefreshCw :size="17" />{{ busy ? "Checking…" : "Check again" }}
            </button>
          </template>
          <p
            v-if="error && details.recordVerification?.verified"
            class="notice error"
            role="alert"
          >
            {{ error }}
          </p>
        </section>
        <RouterLink
          v-if="currentUser"
          class="text-button signed-exit"
          to="/documents"
          >Go to my documents<ArrowRight :size="16"
        /></RouterLink>
        <RouterLink v-else class="text-button signed-exit" to="/register"
          >Create an account for next time<ArrowRight :size="16"
        /></RouterLink>
      </div>
      <div v-else-if="details.state === 'declined'" class="sign-complete">
        <h1>You declined to sign</h1>
        <p>{{ details.documentName }}</p>
        <p>
          {{ details.senderName }} has been told. Contact them if you change
          your mind.
        </p>
      </div>
      <div
        v-else-if="details.signingStatus === 'waiting'"
        class="sign-complete sign-waiting"
      >
        <span class="completion-icon waiting-icon"><Clock3 :size="30" /></span>
        <h1>Waiting for your turn</h1>
        <p class="waiting-document">{{ details.documentName }}</p>
        <p class="signing-position">
          Signer {{ details.signingOrder }} of {{ details.totalSigners }}
        </p>
        <p>
          {{
            details.waitingForSigners === 1
              ? "One person needs"
              : `${details.waitingForSigners} people need`
          }}
          to sign before you. Keep this private link; you can review the
          document with their signatures and add yours when it is your turn.
        </p>
        <button class="button primary" :disabled="busy" @click="checkAgain">
          <RefreshCw :size="17" />{{ busy ? "Checking…" : "Check again" }}
        </button>
        <p v-if="refreshNotice" class="hint" role="status">
          {{ refreshNotice }}
        </p>
      </div>
      <div v-else-if="!details.canSign" class="sign-complete">
        <h1>
          {{
            details.signingStatus === "expired"
              ? "This signing link has expired"
              : "This signing link was revoked"
          }}
        </h1>
        <p>{{ details.documentName }}</p>
        <p>Contact the sender if you still need to sign this document.</p>
      </div>
      <section
        v-else-if="needsVerification"
        class="sign-verification panel"
        aria-labelledby="verify-email-heading"
      >
        <span class="completion-icon"
          ><Mail v-if="verifyMode === 'email'" :size="28" /><ShieldCheck
            v-else
            :size="28"
        /></span>
        <h1 id="verify-email-heading">{{ verifyHeading }}</h1>
        <p class="verify-document">{{ details.documentName }}</p>
        <template v-if="verifyMode === 'account'">
          <p class="verify-intro">
            You are signed in to PaperSign as
            <strong>{{
              currentUser?.email || details.verification?.emailHint
            }}</strong
            >, the address this request was sent to.
          </p>
          <p v-if="error" class="notice error" role="alert">{{ error }}</p>
          <button
            class="button primary full"
            :disabled="busy"
            @click="verifyWith('account')"
          >
            {{ busy ? "Opening…" : "Continue to the document" }}
          </button>
          <button
            class="text-button verify-switch"
            :disabled="busy"
            @click="chooseMode('email')"
          >
            Use an email code instead
          </button>
        </template>
        <template v-else-if="verifyMode === 'authenticator'">
          <p class="verify-intro">
            Signing as <strong>{{ details.name }}</strong> ({{
              details.verification?.emailHint
            }}). This account has two-step verification. Enter the code from
            your authenticator app to open the document.
          </p>
          <p v-if="error" class="notice error" role="alert">{{ error }}</p>
          <form @submit.prevent="verifyWith('authenticator')">
            <label class="field" for="signer-authenticator-code"
              >Authenticator code
              <input
                id="signer-authenticator-code"
                v-model="authenticatorCode"
                class="code-input"
                type="text"
                inputmode="numeric"
                autocomplete="one-time-code"
                pattern="[0-9]{6}"
                minlength="6"
                maxlength="6"
                required
                :disabled="busy"
                aria-describedby="signer-authenticator-help"
              />
            </label>
            <p id="signer-authenticator-help" class="hint">
              Use the six-digit PaperSign code. Each code works once.
            </p>
            <button
              class="button primary full"
              :disabled="busy || !/^\d{6}$/.test(authenticatorCode)"
            >
              {{ busy ? "Verifying…" : "Verify and open document" }}
            </button>
          </form>
          <button
            class="text-button verify-switch"
            :disabled="busy"
            @click="chooseMode('email')"
          >
            Email me a code instead
          </button>
        </template>
        <template v-else>
          <p class="verify-intro">
            {{ codeSent ? "We sent" : "We will send" }} a one-time code to
            <strong>{{ details.verification?.emailHint }}</strong
            >. Enter it here to open the document and add your signature.
          </p>
          <p
            v-if="!details.verification?.deliveryAvailable"
            class="notice error"
            role="alert"
          >
            Email verification is unavailable. Ask the sender to contact the
            PaperSign administrator.
          </p>
          <template v-else>
            <p v-if="error" class="notice error" role="alert">{{ error }}</p>
            <form v-if="codeSent" @submit.prevent="verifyCode">
              <label class="field" for="signer-code"
                >Email verification code
                <input
                  id="signer-code"
                  v-model="verificationCode"
                  class="code-input"
                  type="text"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  pattern="[0-9]{6}"
                  minlength="6"
                  maxlength="6"
                  required
                  :disabled="busy"
                  aria-describedby="signer-code-help"
                />
              </label>
              <p id="signer-code-help" class="hint">
                The six-digit code expires in 10 minutes. Keep this browser tab
                open and check your spam folder if needed.
              </p>
              <button
                class="button primary full"
                :disabled="busy || !/^\d{6}$/.test(verificationCode)"
              >
                {{ busy ? "Verifying…" : "Verify and open document" }}
              </button>
            </form>
            <button
              :class="codeSent ? 'text-button resend' : 'button primary full'"
              :disabled="busy || resendSeconds > 0"
              @click="sendCode"
            >
              {{
                resendSeconds > 0
                  ? `Send another code in ${resendSeconds}s`
                  : codeSent
                    ? "Send another code"
                    : busy
                      ? "Sending code…"
                      : "Send verification code"
              }}
            </button>
          </template>
          <button
            v-if="details.verification?.authenticatorAvailable"
            class="text-button verify-switch"
            :disabled="busy"
            @click="chooseMode('authenticator')"
          >
            Use my authenticator app instead
          </button>
        </template>
        <div v-if="verifyMode !== 'account'" class="hint verify-footnote">
          <p>Never share your code with anyone, including the sender.</p>
          <p>Not you? Ask the sender for your own signing link.</p>
        </div>
      </section>
      <template v-else
        ><div class="sign-title">
          <h1>Review and sign</h1>
          <p>{{ details.documentName }}</p>
          <p class="signing-position">
            Signer {{ details.signingOrder }} of {{ details.totalSigners
            }}<template v-if="details.signingOrder > 1">
              · Earlier signatures are included in this PDF.</template
            >
          </p>
          <a
            class="text-button"
            :href="pdfUrl"
            target="_blank"
            rel="noopener noreferrer"
            >Open PDF in a new tab</a
          >
        </div>
        <div class="sign-layout">
          <section class="document-workspace" aria-label="Document to sign">
            <div class="page-controls">
              <button
                class="icon-button"
                aria-label="Previous page"
                :disabled="pageIndex === 0"
                @click="jumpToPage(pageIndex - 1)"
              >
                <ChevronLeft :size="20" /></button
              ><label
                >Page
                <select
                  :value="pageIndex"
                  aria-label="PDF page"
                  @change="
                    jumpToPage(
                      Number(($event.target as HTMLSelectElement).value),
                    )
                  "
                >
                  <option
                    v-for="(_, index) in details.pages"
                    :key="index"
                    :value="index"
                  >
                    {{ index + 1 }}
                  </option>
                </select>
                of {{ details.pages.length }}</label
              ><button
                class="icon-button"
                aria-label="Next page"
                :disabled="pageIndex === details.pages.length - 1"
                @click="jumpToPage(pageIndex + 1)"
              >
                <ChevronRight :size="20" /></button
              ><button
                v-if="pageIndex !== details.field.pageIndex"
                class="text-button"
                @click="jumpToPage(details.field.pageIndex)"
              >
                Go to signature
              </button>
              <span class="zoom-controls" role="group" aria-label="Zoom"
                ><button
                  class="icon-button"
                  aria-label="Zoom out"
                  :disabled="zoom === ZOOM_STEPS[0]"
                  @click="zoomBy(-1)"
                >
                  <ZoomOut :size="20" /></button
                ><output aria-live="polite">{{ zoom * 100 }}%</output
                ><button
                  class="icon-button"
                  aria-label="Zoom in"
                  :disabled="zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1]"
                  @click="zoomBy(1)"
                >
                  <ZoomIn :size="20" /></button
              ></span>
            </div>
            <PdfStage
              ref="pdfStage"
              :url="pdfUrl"
              :pages="details.pages"
              :focus="signatureFocus"
              :zoom="zoom"
              @review-state="reviewState"
              v-model:page-index="pageIndex"
              v-slot="{ pageIndex: visiblePageIndex }"
              ><PlacementBox
                v-if="visiblePageIndex === details.field.pageIndex"
                :field="details.field"
                :image="preview"
                :label="details.name" /><PlacementBox
                v-for="field in textFields.filter(
                  (field) => field.pageIndex === visiblePageIndex,
                )"
                :key="field.id"
                :field="field"
                :text="
                  textValues[field.id]?.trim()
                    ? textValues[field.id]
                    : undefined
                "
                :font-size="field.fontSize"
                :page="details.pages[field.pageIndex]"
                :text-field="true"
                :label="field.label"
            /></PdfStage>
          </section>
          <section class="guest-signature-panel panel">
            <h2>Your signature</h2>
            <p class="muted">
              Review the document, then apply your signature to the highlighted
              field.
            </p>
            <div v-if="signatures.length" class="segmented">
              <button
                :class="{ selected: method === 'saved' }"
                :aria-pressed="method === 'saved'"
                @click="method = 'saved'"
              >
                Saved signature</button
              ><button
                :class="{ selected: method === 'new' }"
                :aria-pressed="method === 'new'"
                @click="method = 'new'"
              >
                New signature
              </button>
            </div>
            <div v-if="method === 'saved'" class="signature-choices">
              <button
                v-for="s in signatures"
                :key="s.id"
                class="signature-choice"
                :class="{ chosen: selected === s.id }"
                :aria-pressed="selected === s.id"
                @click="selected = s.id"
              >
                <img :src="savedImage(s.id)" :alt="s.name" /><span>{{
                  s.name
                }}</span>
              </button>
            </div>
            <SignatureInput v-else @change="signature = $event" />
            <form @submit.prevent="sign">
              <section
                v-if="textFields.length"
                class="guest-text-fields"
                aria-labelledby="guest-text-fields-heading"
              >
                <h3 id="guest-text-fields-heading">Complete these fields</h3>
                <p class="hint">
                  All fields are required. Your entries appear on the PDF.
                </p>
                <div
                  v-for="field in textFields"
                  :key="field.id"
                  class="guest-text-field"
                >
                  <label class="field" :for="`text-field-${field.id}`">
                    {{ field.label }}
                    <input
                      :id="`text-field-${field.id}`"
                      v-model="textValues[field.id]"
                      required
                      maxlength="200"
                      :disabled="busy"
                      :aria-invalid="
                        Boolean(
                          textValues[field.id] && textFieldErrors[field.id],
                        )
                      "
                      :aria-describedby="
                        textValues[field.id] && textFieldErrors[field.id]
                          ? `text-field-error-${field.id}`
                          : suggestions[field.id] &&
                              textValues[field.id] === suggestions[field.id]
                            ? `text-field-suggested-${field.id}`
                            : undefined
                      "
                      @input="textEdited(field.id)"
                    />
                  </label>
                  <p
                    v-if="textValues[field.id] && textFieldErrors[field.id]"
                    :id="`text-field-error-${field.id}`"
                    class="hint field-error"
                    role="alert"
                  >
                    {{ textFieldErrors[field.id] }}
                  </p>
                  <p
                    v-else-if="
                      suggestions[field.id] &&
                      textValues[field.id] === suggestions[field.id]
                    "
                    :id="`text-field-suggested-${field.id}`"
                    class="hint"
                  >
                    Suggested by PaperSign. Change it if needed.
                  </p>
                  <p
                    v-else-if="!textValues[field.id] && placeTip(field)"
                    class="hint"
                  >
                    Save your place on the Signatures page, and PaperSign fills
                    this in next time.
                  </p>
                  <button
                    type="button"
                    class="text-button"
                    :aria-label="`Show ${field.label} on page ${field.pageIndex + 1}`"
                    @click="jumpToPage(field.pageIndex)"
                  >
                    Show on page {{ field.pageIndex + 1 }}
                  </button>
                </div>
              </section>
              <label class="field"
                >Your full name<input
                  v-model="name"
                  required
                  maxlength="100"
                  autocomplete="name" /></label
              ><label
                v-if="details.canSaveSignature && method === 'new'"
                class="checkbox"
                ><input v-model="saveToAccount" type="checkbox" />Save this
                signature to my account</label
              >
              <p class="hint">
                Your signature and acceptance time will be recorded. When
                signing has finished, the sender and everyone who signed can
                download the signing record. It holds the name, email address,
                signature and signing time of each signer.
              </p>
              <label class="checkbox consent"
                ><input
                  v-model="consent"
                  type="checkbox"
                  required
                  :disabled="!pdfReady || busy"
                />{{ details.consent.text }}</label
              ><button
                class="button primary full"
                :disabled="
                  busy ||
                  !pdfReady ||
                  !consent ||
                  !textFieldsValid ||
                  (method === 'new' ? !signature : !selected)
                "
              >
                <PenLine :size="18" />{{
                  busy ? "Applying signature…" : "Agree and sign"
                }}
              </button>
              <p v-if="!pdfReady" class="hint" role="status">
                Signing becomes available once this document has opened
                successfully. If the viewer reports an error, reload the page.
              </p>
              <button
                type="button"
                class="text-button decline-link"
                :disabled="busy || !pdfReady"
                @click="openDecline"
              >
                I won't sign this
              </button>
            </form>
          </section>
          <dialog
            ref="declineDialog"
            class="decline-dialog panel"
            aria-labelledby="decline-heading"
          >
            <h2 id="decline-heading">Decline to sign?</h2>
            <p class="muted">
              {{ details.senderName }} will be told you declined. You cannot
              undo this.
            </p>
            <form @submit.prevent="decline">
              <label for="decline-reason">Reason (optional)</label>
              <textarea
                id="decline-reason"
                v-model="declineReason"
                maxlength="500"
                rows="3"
              ></textarea>
              <p class="hint">
                {{ details.senderName }} sees your reason. It is also kept in
                the signing record, which everyone who signs can download.
              </p>
              <p v-if="declineError" class="notice error" role="alert">
                {{ declineError }}
              </p>
              <div class="form-actions">
                <button
                  type="button"
                  class="button secondary"
                  @click="closeDecline"
                >
                  Go back</button
                ><button class="button primary" :disabled="busy">
                  {{ busy ? "Declining…" : "Decline to sign" }}
                </button>
              </div>
            </form>
          </dialog>
        </div></template
      ></template
    >
  </div>
</template>
<style scoped>
.decline-link {
  display: flex;
  margin: 14px auto 0;
  color: var(--muted);
  font-weight: 500;
}
dialog.decline-dialog {
  width: 460px;
  max-width: calc(100vw - 28px);
  color: var(--ink);
}
.decline-dialog::backdrop {
  background: #15372c73;
}
.decline-dialog > .muted {
  margin-top: 8px;
}
.decline-dialog form {
  margin-top: 20px;
}
.decline-dialog textarea {
  width: 100%;
  margin-top: 6px;
  resize: vertical;
}
.decline-dialog .form-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 18px;
}
.sign-verification {
  max-width: 500px;
  margin: 64px auto 0;
  padding: 44px 40px 30px;
  text-align: center;
}
.sign-verification .completion-icon {
  margin-bottom: 20px;
}
.sign-verification h1 {
  font-size: 28px;
}
.sign-verification p {
  overflow-wrap: anywhere;
  text-wrap: balance;
}
.verify-document {
  margin-top: 10px;
  font-size: 16px;
  font-weight: 570;
}
.verify-intro {
  margin-top: 14px;
  color: var(--muted);
}
.verify-intro strong {
  color: var(--ink);
  font-weight: 570;
}
.sign-verification .notice {
  margin: 24px 0 0;
  text-align: start;
}
.sign-verification form {
  margin-top: 28px;
  text-align: start;
}
.sign-verification .field {
  margin-bottom: 0;
}
.sign-verification form .hint {
  margin: 8px 0 24px;
  text-wrap: pretty;
}
.sign-verification > .button {
  margin-top: 30px;
}
.resend,
.verify-switch {
  display: flex;
  width: fit-content;
  margin: 14px auto 0;
  font-variant-numeric: tabular-nums;
}
.verify-footnote {
  max-width: none;
  margin-top: 30px;
  padding-top: 18px;
  border-top: 1px solid var(--line);
}
.verify-footnote p {
  margin: 0;
}
.verify-footnote p + p {
  margin-top: 4px;
}
input.code-input {
  min-height: 52px;
  font-size: 22px;
  letter-spacing: 0.3em;
  text-align: center;
  font-variant-numeric: tabular-nums;
  /* Balance the trailing letter spacing so the digits sit centred. */
  padding-inline-start: calc(12px + 0.3em);
}
.sign-signed {
  margin-block: 64px 72px;
}
.sign-signed .completion-icon {
  margin-bottom: 20px;
}
.sign-signed p {
  overflow-wrap: anywhere;
}
.signed-document {
  margin: 12px 0 0;
  color: var(--ink);
  font-size: 16px;
  font-weight: 570;
  text-wrap: balance;
}
.sign-signed .signed-status {
  max-width: 540px;
  margin: 8px auto 0;
  text-wrap: balance;
}
.sign-signed .signed-receipt {
  display: flex;
  width: fit-content;
  margin: 24px auto 0;
}
.record-access {
  max-width: 500px;
  margin: 36px auto 0;
  padding: 30px 34px 32px;
  text-align: start;
}
.record-access p {
  margin: 8px 0 0;
  text-wrap: pretty;
}
.record-access p strong {
  color: var(--ink);
  font-weight: 570;
}
.record-access .notice {
  margin: 18px 0 0;
}
.record-access form {
  margin-top: 22px;
}
.record-access .field {
  margin-bottom: 0;
}
.record-access form .hint {
  margin: 8px 0 20px;
}
.record-access .send,
.record-access .check {
  margin-top: 22px;
}
.record-access .hint {
  margin-top: 14px;
}
.record-access > .text-button {
  margin-top: 10px;
}
.record-preparing {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 18px;
  padding: 18px 20px;
  background: var(--soft);
  border-radius: var(--radius);
}
.record-access .record-preparing p {
  margin: 0;
}
.record-preparing-title {
  color: var(--ink);
  font-weight: 570;
}
.record-preparing-hint {
  color: var(--muted);
  font-size: 14px;
}
.record-spinner {
  flex: none;
  width: 28px;
  height: 28px;
  border: 3px solid #cfdfd1;
  border-top-color: var(--green);
  border-radius: 50%;
  animation: record-spin 0.9s linear infinite;
}
@keyframes record-spin {
  to {
    transform: rotate(360deg);
  }
}
/* Slower rather than still, so it never looks frozen. */
@media (prefers-reduced-motion: reduce) {
  .record-spinner {
    animation-duration: 2.4s;
  }
}
.signed-exit {
  display: flex;
  width: fit-content;
  margin: 28px auto 0;
}
.record-participants {
  list-style: none;
  padding: 0;
  margin: 18px 0 0;
  border-top: 1px solid var(--line);
}
.record-participants li {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding-block: 10px;
  border-bottom: 1px solid var(--line);
}
.record-participants li span:first-child {
  overflow-wrap: anywhere;
}
.record-downloads {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 18px;
  margin-top: 22px;
}
.record-downloads .button {
  margin: 0;
}
.record-downloads .secondary {
  flex: 1 1 auto;
}
/* Centred when it wraps onto its own line on narrow screens. */
.record-downloads .text-button {
  margin-inline: auto;
}
@media (max-width: 680px) {
  .sign-verification {
    margin-top: 8px;
    padding: 32px 22px 24px;
  }
  .sign-verification .completion-icon {
    width: 56px;
    height: 56px;
    margin-bottom: 18px;
  }
  .sign-verification h1 {
    font-size: 25px;
  }
  .sign-signed {
    margin-top: 24px;
  }
  .sign-signed .completion-icon {
    width: 56px;
    height: 56px;
    margin-bottom: 18px;
  }
  .sign-signed h1 {
    font-size: 27px;
  }
  .record-access {
    margin-top: 28px;
    padding: 24px 20px;
  }
}
</style>
