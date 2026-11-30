import type { CanvasClient } from "./canvas.js";
import type { TimezoneResolver } from "./time.js";

/** Everything a Canvas tool needs. */
export interface ToolContext {
  client: CanvasClient;
  tz: TimezoneResolver;
  /** Term names whose courses are dropped from listings (EXCLUDE_TERMS). */
  excludeTerms: string[];
}
