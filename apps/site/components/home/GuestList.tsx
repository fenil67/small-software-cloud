import { PEOPLE } from "./steps";

/** The "Who can open it" list from the dashboard. With `onChange` the buttons work and move the people in the 3D scene. */
export default function GuestList({ inside, onChange }: { inside: readonly boolean[]; onChange?: (person: number) => void }) {
  return (
    <div className="guests">
      <p className="guests-title">Who can open it</p>
      <ul>
        {PEOPLE.map((name, i) => (
          <li key={name} hidden={!onChange && !inside[i]}>
            <span className="guests-face" data-in={inside[i]} aria-hidden="true">
              {name[0]}
            </span>
            <span className="guests-name">
              {name.toLowerCase()}@example.com
              {onChange && <span>{inside[i] ? "On the list" : "Gets the sign-in page"}</span>}
            </span>
            {onChange ? (
              <button type="button" onClick={() => onChange(i)}>
                {inside[i] ? "Remove" : "Add"}
                <span className="sr-only"> {name}</span>
              </button>
            ) : (
              <span className="guests-note">Added</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
