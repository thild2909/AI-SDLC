/** Pure helpers for work item pages (server- and client-safe). */

/**
 * Options whose meaning is "I'll provide the content" (e.g. "I will list the acceptance criteria", "Specific behaviour
 * (describe)", "Yes (list them with numbers)") are useless without text: the spec step then fails with BLOCKED_SPEC
 * ("no acceptance criteria could be derived") and the work item stalls. The answer form makes the text required for them.
 */
export function optionNeedsText(label: string | null | undefined): boolean {
  const l = (label ?? '').toLowerCase();
  return /^i will (list|describe|provide|write)\b/.test(l) || /\((describe|list[^)]*|name it|specify[^)]*)\)/.test(l);
}

/** Order-independent summary of clarification questions (id + status): changes whenever one is added or answered. */
export function questionsSignature(items: readonly { questionId: string; status: string }[]): string {
  return items.map((q) => `${q.questionId}:${q.status}`).sort().join(',');
}
