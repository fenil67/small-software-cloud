/** Three made-up apps on small screens. The names and texts below them say what they are, so the screens are hidden from screen readers. */
const stock = [["Oat milk", 12, 60], ["Espresso beans", 4, 20], ["Paper cups", 340, 85], ["Lids", 310, 78], ["Napkins", 90, 45]] as const;
const project = [["First sketches", "Done"], ["Colors and type", "Done"], ["Home page", "This week"], ["Photos", "Next"]] as const;
const trip = [["Fri", "Flight lands 2:20 pm", "Dinner near the harbor"], ["Sat", "Market in the morning", "Boat at 3 pm"], ["Sun", "Late breakfast", "Train home 5:05 pm"]] as const;

const apps = [
  {
    name: "Stock count",
    who: "For a café. The owner and four people on shift use it every morning.",
    screen: (
      <>
        <p className="screen-title">Stock count</p>
        <p className="screen-note">Friday morning</p>
        <div className="screen-rows">
          {stock.map(([item, count, level]) => (
            <div key={item} className="screen-row">
              <p>{item} <b>{count}</b></p>
              <span style={{ width: `${level}%` }} />
            </div>
          ))}
        </div>
        <p className="screen-button">Save count</p>
      </>
    ),
  },
  {
    name: "Project page",
    who: "For a designer. Two people at the client open it to see where things stand.",
    screen: (
      <>
        <p className="screen-title">Your new website</p>
        <p className="screen-note">Two of four steps done</p>
        <div className="screen-rows">
          {project.map(([part, state]) => (
            <div key={part} className="screen-row">
              <p>{part} <b>{state}</b></p>
              {state === "Done" && <span style={{ width: "100%" }} />}
              {state === "This week" && <span style={{ width: "40%" }} />}
            </div>
          ))}
        </div>
        <p className="screen-button">Leave a comment</p>
      </>
    ),
  },
  {
    name: "Trip planner",
    who: "For a family. Six relatives add flights and meals, and nobody installs anything.",
    screen: (
      <>
        <p className="screen-title">Three days away</p>
        <p className="screen-note">Six people</p>
        <div className="screen-rows">
          {trip.map(([day, ...plans]) => (
            <div key={day} className="screen-row">
              <p><b>{day}</b></p>
              {plans.map((plan) => <p key={plan}>{plan}</p>)}
            </div>
          ))}
        </div>
        <p className="screen-button">Add something</p>
      </>
    ),
  },
];

export default function ExampleApps() {
  return (
    <ul className="examples">
      {apps.map(({ name, who, screen }) => (
        <li key={name}>
          <div className="screen" aria-hidden="true">{screen}</div>
          <h3 className="mt-7 text-xl font-semibold text-fg">{name}</h3>
          <p className="mt-2 text-fg-2 leading-relaxed">{who}</p>
        </li>
      ))}
    </ul>
  );
}
