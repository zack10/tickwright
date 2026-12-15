import { useState } from "react";

export type Person = { value: string; label: string };

/** Type a part of a name, pick from the matches: only listed people can be chosen. */
export const People = ({ people, chosen, onChange, label = "Search people" }: { people: Person[]; chosen: string[]; onChange: (chosen: string[]) => void; label?: string }) => {
  const [typed, setTyped] = useState("");
  const wanted = typed.trim().replace(/^@/, "").toLowerCase();
  const matches = wanted ? people.filter((person) => !chosen.includes(person.value) && `${person.label} ${person.value}`.toLowerCase().includes(wanted)) : [];
  return (
    <>
      <input type="text" aria-label={label} placeholder="Type a name" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
      <div className="choices">
        {matches.map((person) => (
          <button type="button" key={person.value} className="action" onClick={() => { onChange([...chosen, person.value]); setTyped(""); }}>
            {person.label === person.value ? `@${person.value}` : `${person.label} (@${person.value})`}
          </button>
        ))}
        {chosen.map((name) => (
          <button type="button" key={name} className="action primary" aria-label={`Remove ${name}`} onClick={() => onChange(chosen.filter((other) => other !== name))}>
            @{name} ×
          </button>
        ))}
      </div>
      {wanted && !matches.length && <p className="muted">No one else who can be chosen matches.</p>}
    </>
  );
};
