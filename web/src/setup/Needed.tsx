/** Says why the button above is off: what the form still needs, by its fields' own names. Nothing when complete. */
export const Needed = ({ missing }: { missing: string[] }) => (missing.length ? <p className="muted">Still needed: {missing.join(", ")}.</p> : null);
