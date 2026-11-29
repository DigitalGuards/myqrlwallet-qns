import { registrationName } from "@qns/sdk";

/** The label shown in the hero figure and in the examples. */
export const EXAMPLE_LABEL = "alice";

/**
 * What the visitor typed when it is a valid label, otherwise the example label. The field
 * value is already trimmed (see setName in App), so no second normalisation happens here.
 */
export function figureLabel(input: string): string {
  if (input === "") return EXAMPLE_LABEL;
  try {
    return registrationName(input).label;
  } catch {
    return EXAMPLE_LABEL;
  }
}

/** A made-up address of real length: Q plus 128 hex characters. */
const EXAMPLE_ADDRESS =
  "Q9f3c61a07be2d48a15c7e90b3d6f2a84c1e57b09d3a68f41c2e7b95a0d83f64" +
  "e1b7c52a9068d3f4e8a1b27c5d90f36a4e82b1c7d5f09a3e68b4c1d27f5a90e3b";

/**
 * Right-hand side of the hero: an address, a rule, and the name that replaces it. The name
 * follows the search field. It is decorative, so screen readers skip it and the field keeps
 * its own label. Long labels step down in size and wrap.
 */
export function HeroFigure({ label }: { label: string }) {
  const size = label.length > 16 ? " name-xl" : label.length > 9 ? " name-l" : "";
  return (
    <div className="hero-motif" aria-hidden="true">
      <p className="motif-address">{EXAMPLE_ADDRESS}</p>
      <span className="motif-rule" />
      <p className={`motif-name${size}`}>
        {label}
        <span>.qrl</span>
      </p>
    </div>
  );
}
