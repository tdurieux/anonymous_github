/** Claim fields written by the owner access-alert lifecycle (select: false). */
export interface OwnerAlertClaim {
  accessAlertGeneration?: string;
  accessAlertClaimedAt?: Date;
  accessAlertAttemptId?: string;
  accessAlertClaimRevision?: number;
}
