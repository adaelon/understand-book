import type { PresentationRef } from './generated/PresentationRef';
import type { OuterOutcome } from './generated/OuterOutcome';

export function deliveredPage(turn: { pending: boolean; error?: string; outcome: OuterOutcome | null }): PresentationRef | undefined {
  if (turn.pending || turn.error || !turn.outcome || turn.outcome.incomplete || turn.outcome.warning) return;
  return turn.outcome.answer_view?.parts.find(part => part.kind === 'presentation');
}

export interface PresentationWorkspace {
  turnId: string;
  reference: PresentationRef;
  suspended?: boolean;
}

export function presentationKey(turnId: string, reference: PresentationRef): string {
  return `${turnId}:${reference.presentation_id}:${reference.revision}`;
}
