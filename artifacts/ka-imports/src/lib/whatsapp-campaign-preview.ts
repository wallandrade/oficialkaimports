export type CampaignPreviewContact = { phone: string; name: string | null };

export function isCurrentPreviewRequest(seq: number, currentSeq: number): boolean {
  return seq === currentSeq;
}

export function campaignScheduleBlocked(preview: { valid: number } | null): boolean {
  return !preview || preview.valid < 1;
}

export function campaignContactsMatch(
  left: CampaignPreviewContact[],
  right: CampaignPreviewContact[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item.phone === right[index]?.phone && (item.name || null) === (right[index]?.name || null));
}
