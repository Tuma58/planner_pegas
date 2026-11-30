// Symbols survive internal object spreads but are omitted from JSON responses.
export const externalForecastStops = Symbol('externalForecastStops');

// Build the entire outbound payload here. Original prompts, display strings,
// history and database rows may contain financial or payroll information.
export function externalForecastPayload(reply) {
  const stops=reply?.[externalForecastStops];
  if (reply?.status!=='answered' || !Array.isArray(stops) || !stops.length) return null;
  const facts=[];
  for (const stop of stops) {
    if (stop===null) {
      facts.push({state:'unavailable'});
      continue;
    }
    if (!stop || !Number.isSafeInteger(stop.marginMinutes) || !Number.isFinite(stop.remainingKm) ||
        stop.remainingKm<0 || typeof stop.pastDeadline!=='boolean' || typeof stop.priorUnconfirmed!=='boolean') return null;
    facts.push({state:'estimated',marginMinutes:stop.marginMinutes,remainingKm:stop.remainingKm,
      pastDeadline:stop.pastDeadline,priorUnconfirmed:stop.priorUnconfirmed});
  }
  return {operation:'assess_unloading_forecast',stops:facts};
}
