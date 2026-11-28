// Reading what a query carries, the same way in every operation.

/** A flag in the query is on with "1" or "true" (core's schemas take it as text). */
export const isOn = (v: string | undefined) => v === "1" || v === "true";
