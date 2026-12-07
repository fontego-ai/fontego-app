// The parts in beta (core's BETA_FEATURES) on this server: the page shows nothing of one that is off, and marks the
// ones that are on "(beta)" wherever they show. The server says which are on in the page (data-beta, read on every
// load); the admin settings change it in place, so turning one on or off shows without reloading, and so does an
// answer of the API that says one is off now.

import { BETA_MARK, type BetaFeature } from "../../core/src/beta.ts";
import { h } from "./dom.ts";

const on = new Set((document.getElementById("app")?.dataset.beta ?? "").split(/\s+/).filter(Boolean));

/** Whether a part in beta is on here */
export const betaOn = (feature: BetaFeature): boolean => on.has(feature);

/** After an admin turned one on or off, or the API said how it is now */
export function setBetaOn(feature: BetaFeature, value: boolean) {
  if (value) on.add(feature);
  else on.delete(feature);
}

/**
 * The mark after the name of a part in beta, wherever it shows: a space and the mark, so a name reads (and copies, and
 * is announced) "Extensions (beta)", and a line may break before the mark, never inside it.
 */
export function betaMark(): DocumentFragment {
  const mark = document.createDocumentFragment();
  mark.append(" ", h("span", { class: "beta-mark" }, BETA_MARK));
  return mark;
}
