import { CSSProperties, ReactNode } from "react";
import { nearestStop } from "./repositories";

/** A number with a slider, marks to tap and a box for an exact value. Values are in the API's unit, the text in the page's. */
export const SliderField = ({ id, label, field, unit, decimal, text, placeholder, value, wrong, stops, marks, spoken, standard, tag, help, foot, onText, onPick }: {
  id: string;
  label: string;
  /** What the number box is called, with its unit. */
  field: string;
  unit: string;
  decimal?: boolean;
  text: string;
  placeholder?: string;
  value: number;
  wrong?: string;
  stops: number[];
  marks: Array<{ value: number; at: number }>;
  spoken: (value: number, short?: boolean) => string;
  /** The mark named "default", when there is one. */
  standard?: number;
  tag?: ReactNode;
  help?: ReactNode;
  foot?: ReactNode;
  onText: (text: string) => void;
  onPick: (value: number) => void;
}) => {
  const stop = nearestStop(stops, value);
  return (
    <div className="field">
      <div className="limithead">
        <div>
          <label htmlFor={id}>{label}</label>
          {tag}
        </div>
        <input id={id} type="text" inputMode={decimal ? "decimal" : "numeric"} autoComplete="off" placeholder={placeholder} aria-label={field} aria-invalid={!!wrong} aria-describedby={`${id}-help`} value={text} onChange={(event) => onText(event.target.value)} />
        <span className="muted">{unit}</span>
      </div>
      <input type="range" min={0} max={stops.length - 1} step={1} value={stop} aria-label={`${label}, slider`} aria-valuetext={spoken(value)} style={{ "--at": stop / (stops.length - 1) } as CSSProperties} onChange={(event) => onPick(stops[Number(event.target.value)])} />
      {/* Not in the tab order: the slider and the number box reach every value by keyboard. */}
      <div className="marks">
        {marks.map((mark) => (
          <button key={mark.value} type="button" tabIndex={-1} className={`${mark.at === 0 ? "start" : mark.at === 1 ? "end" : ""} ${mark.value === value && !wrong ? "on" : ""}`} aria-label={`Set ${label.toLowerCase()} to ${spoken(mark.value)}`} style={{ "--at": mark.at } as CSSProperties} onClick={() => onPick(mark.value)}>
            {spoken(mark.value, true)}
            {mark.value === standard && <small>default</small>}
          </button>
        ))}
      </div>
      <div className="limitfoot">
        <p id={`${id}-help`} className={wrong ? "wrong" : "muted"}>{wrong ?? help}</p>
        {foot}
      </div>
    </div>
  );
};
