// The parts in beta (core's BETA_FEATURES): each has its instance setting, off until a server admin turns it on, and
// carries the mark "(beta)" wherever it shows. This says whether one is on here.

import { BETA_FEATURES, type BetaFeature } from "@fontego/core";
import type { Context } from "./context.ts";

/** Whether a part in beta is on in this instance: only when its setting says so, never by default. */
export const betaOn = (ctx: Pick<Context, "settings">, feature: BetaFeature): boolean => ctx.settings.get(BETA_FEATURES[feature].setting) === true;

/** The parts in beta that are on here, for the web app (it shows nothing of the others). */
export const betaOnList = (ctx: Pick<Context, "settings">): BetaFeature[] => (Object.keys(BETA_FEATURES) as BetaFeature[]).filter((f) => betaOn(ctx, f));
