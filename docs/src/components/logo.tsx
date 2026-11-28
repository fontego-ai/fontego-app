// The logo (closed 2026-11-20): the symbol, a folder resting on three arches with the river below, and the wordmark,
// "Fontego" in Fraunces with the F's arm stretched over the name like a roof. The files are copies of the web's
// (fontego-app/web/src/brand.ts), one per theme: change them together.
import logoDark from "@/assets/logo-dark.svg";
import logoLight from "@/assets/logo-light.svg";

export function Logo() {
  return (
    <span className="fontego-brand">
      <img src={logoLight.src} alt="Fontego" width={120} height={25} className="dark:hidden" />
      <img src={logoDark.src} alt="Fontego" width={120} height={25} className="hidden dark:block" />
      <span className="fontego-docs">Docs</span>
    </span>
  );
}
