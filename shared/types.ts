export interface PageInfo {
  width: number;
  height: number;
  rotation: number;
}
export interface SigningField {
  id: string;
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface SignaturePlacement extends SigningField {
  kind?: "signature";
  signatureId: string;
}
export interface TextPlacement extends SigningField {
  kind: "text";
  text: string;
  fontSize: number;
}
export type Placement = SignaturePlacement | TextPlacement;
export interface FrozenSignaturePlacement extends SigningField {
  kind?: "signature";
  imageKey: string;
}
export type FrozenPlacement = FrozenSignaturePlacement | TextPlacement;
export interface RecipientTextField extends SigningField {
  label: string;
  fontSize: number;
}
export interface RecipientTextValue {
  id: string;
  text: string;
}
// The existing JSON field stores additions without rewriting old invitations.
export interface StoredSigningField extends SigningField {
  textFields?: RecipientTextField[];
  textValues?: RecipientTextValue[];
}
export interface Signature {
  id: string;
  name: string;
  source: "drawn" | "uploaded";
  width: number;
  height: number;
  isDefault: boolean;
  createdAt: string;
}
export type SigningStatus =
  "ready" | "waiting" | "signed" | "revoked" | "declined" | "expired";
export interface Invitation {
  id: string;
  name: string;
  email: string;
  state: string;
  signingOrder: number;
  signingStatus: SigningStatus;
  canSign: boolean;
  expiresAt: string;
  signedAt: string | null;
  declinedAt: string | null;
  declineReason: string | null;
  /** When the owner continued without a signer who declined. */
  continuedWithoutAt: string | null;
  field: SigningField;
  textFields?: RecipientTextField[];
  url?: string;
}
export interface SigningRequest {
  name: string;
  /** The document owner's name, for "X will be told you declined". */
  senderName: string;
  documentName: string;
  declinedAt?: string | null;
  pages: PageInfo[];
  field: SigningField;
  textFields?: RecipientTextField[];
  state: string;
  completed: boolean;
  signingOrder: number;
  totalSigners: number;
  waitingForSigners: number;
  canSign: boolean;
  signingStatus: SigningStatus;
  revision: number;
}
export interface DocumentInfo {
  id: string;
  name: string;
  byteSize: number;
  pages: PageInfo[];
  placements: Placement[];
  status: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  invitations?: Invitation[];
  /** In the document list, for documents waiting for signatures. */
  signing?: SigningSummary;
}
export interface SigningSummary {
  /** Active (not revoked) signers who have signed. */
  signed: number;
  /** Active (not revoked) signers. */
  total: number;
  /**
   * Whose turn it is; expired when their link ran out and holds up the rest,
   * declined when they declined and the owner has not continued without them.
   */
  current?: { name: string; expired: boolean; declined?: boolean };
}
export interface ExportInfo {
  id: string;
  /** The version of the document that the PDF was made from. */
  revision: number;
  state: string;
  rasterize: boolean;
  error: string | null;
  sealPolicyId?: string;
  seal?: CertificateSeal | null;
  /** Whether the PDF shows a finished document that somebody signed. */
  signed?: boolean;
}
export interface CertificateSeal {
  profile: "PAdES-B-LT";
  signerFingerprint: string;
  timestamp: string;
  tsaFingerprint: string;
  validationCertificates: number;
  validationCrls: number;
}
