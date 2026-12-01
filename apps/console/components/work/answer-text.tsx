/** Answer text for a clarification question: optional, or required when the chosen option means "I'll provide it". */
export function AnswerText({ needsText, disabled }: { needsText: boolean; disabled?: boolean }) {
  return (
    <label className="flex flex-col gap-1">
      <span>{needsText ? <>Your answer <span className="font-semibold text-amber-700 dark:text-amber-300">(required for this option)</span></> : 'Free-text answer (optional)'}</span>
      <textarea name="answer" rows={needsText ? 4 : 2} required={needsText} disabled={disabled} aria-required={needsText}
        placeholder={needsText ? 'e.g. Given … When … Then … (one per line)' : undefined} />
    </label>
  );
}
