import { type BotContainer } from '../bot/context.js';
import { type AlertEvalSummary, type MoveEvalSummary } from '../services/alerts.js';
import { type Quote } from '../services/market/types.js';

export interface AlertEvalJobResult {
  alerts: AlertEvalSummary;
  moves: MoveEvalSummary;
}

export async function runAlertEval(
  container: BotContainer,
  quotes: Record<string, Quote>,
): Promise<AlertEvalJobResult> {
  const alerts = container.alerts.evaluateAll(quotes);
  const moves = container.alerts.evaluateSignificantMoves(quotes);
  if (alerts.triggered > 0 || alerts.rearmed > 0 || moves.enqueued > 0) {
    container.events.info(
      'job.alertEval',
      `Evaluated ${alerts.evaluated} alert(s): ${alerts.triggered} triggered, ${alerts.rearmed} re-armed, ${moves.enqueued} move notice(s)`,
      { data: { ...alerts, movesEnqueued: moves.enqueued } },
    );
  }
  return { alerts, moves };
}
