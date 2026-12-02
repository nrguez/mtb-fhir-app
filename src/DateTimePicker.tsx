import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

/**
 * Date and time field with a month calendar and a list of times.
 * The value uses the same local format as <input type="datetime-local">:
 * "YYYY-MM-DDTHH:mm" ("" when empty). With mode="date" there is no time list,
 * month and year can be picked directly, and the value is "YYYY-MM-DD".
 */

const TIME_STEP_MINUTES = 30;
const DEFAULT_TIME = "09:00";
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = Array.from({ length: 12 }, (_, month) =>
  new Intl.DateTimeFormat(undefined, { month: "long" }).format(new Date(2000, month, 1)),
);

const pad = (value: number) => String(value).padStart(2, "0");
const toDatePart = (date: Date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const toTimePart = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

function parseValue(value: string, dateOnly = false): { date: string; time: string } | null {
  if (dateOnly) {
    const day = /^(\d{4}-\d{2}-\d{2})$/.exec(value);
    return day ? { date: day[1]!, time: DEFAULT_TIME } : null;
  }
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(value);
  return match ? { date: match[1]!, time: match[2]! } : null;
}

function formatTime(time: string): string {
  const [hours, minutes] = time.split(":").map(Number);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    new Date(2000, 0, 1, hours, minutes),
  );
}

function formatValue(value: string, dateOnly = false): string {
  const parsed = parseValue(value, dateOnly);
  if (!parsed) return "";
  const date = new Date(`${parsed.date}T${parsed.time}`);
  return new Intl.DateTimeFormat(
    undefined,
    dateOnly ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" },
  ).format(date);
}

/** The 42 days (6 weeks, Sunday first) shown for a month. */
function calendarDays(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  const start = new Date(year, month, 1 - first.getDay());
  return Array.from(
    { length: 42 },
    (_, index) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + index),
  );
}

export function DateTimePicker({
  value,
  onChange,
  label,
  mode = "datetime",
  min,
  max,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Accessible name of the field, e.g. "Date and time". */
  label: string;
  /** "date": calendar only, value "YYYY-MM-DD". */
  mode?: "datetime" | "date";
  /** Earliest and latest selectable day, "YYYY-MM-DD". */
  min?: string;
  max?: string;
}) {
  const dateOnly = mode === "date";
  const parsed = parseValue(value, dateOnly);
  const [open, setOpen] = useState(false);
  const initial = parsed ? new Date(`${parsed.date}T00:00`) : new Date();
  const [view, setView] = useState({ year: initial.getFullYear(), month: initial.getMonth() });
  const rootRef = useRef<HTMLDivElement>(null);
  const timeListRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<CSSProperties>({ visibility: "hidden" });

  // Float above any scrolling container (e.g. a popup form): fixed to the
  // viewport, below the field, or above it when there is no room below.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const field = rootRef.current?.getBoundingClientRect();
      const popover = popoverRef.current;
      if (!field || !popover) return;
      const height = popover.offsetHeight;
      const width = popover.offsetWidth;
      const below = window.innerHeight - field.bottom - 6;
      const top =
        below >= height || field.top - 6 < height
          ? Math.max(8, Math.min(field.bottom + 6, window.innerHeight - height - 8))
          : field.top - 6 - height;
      const left = Math.max(8, Math.min(field.left, window.innerWidth - width - 8));
      setPlacement({ position: "fixed", top, left });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, mode]);
  useEffect(() => {
    if (!open) setPlacement({ visibility: "hidden" });
  }, [open]);

  // Close on a click outside or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // Opening shows the selected month.
  useEffect(() => {
    if (!open) return;
    const base = parsed ? new Date(`${parsed.date}T00:00`) : new Date();
    setView({ year: base.getFullYear(), month: base.getMonth() });
  }, [open]);

  // Keep the selected time (or the default time) visible in the list.
  const focusTime = parsed?.time ?? DEFAULT_TIME;
  useEffect(() => {
    if (!open) return;
    window.requestAnimationFrame(() => {
      const list = timeListRef.current;
      const item = list?.querySelector<HTMLElement>(`[data-time="${focusTime}"]`);
      if (!list || !item) return;
      const visible =
        item.offsetTop >= list.scrollTop &&
        item.offsetTop + item.offsetHeight <= list.scrollTop + list.clientHeight;
      if (!visible) list.scrollTop = item.offsetTop - list.clientHeight / 2 + item.offsetHeight / 2;
    });
  }, [open, focusTime]);

  const todayPart = toDatePart(new Date());
  const times = Array.from({ length: (24 * 60) / TIME_STEP_MINUTES }, (_, index) => {
    const minutes = index * TIME_STEP_MINUTES;
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  });
  // A recorded time off the 30-minute grid is still listed, in order.
  if (parsed && !times.includes(parsed.time)) {
    times.push(parsed.time);
    times.sort();
  }

  const setDate = (date: string) =>
    onChange(dateOnly ? date : `${date}T${parsed?.time ?? DEFAULT_TIME}`);
  const outOfRange = (part: string) => Boolean((min && part < min) || (max && part > max));
  const firstYear = Number((min ?? "1900").slice(0, 4));
  const lastYear = Number((max ?? `${new Date().getFullYear() + 10}`).slice(0, 4));
  const years = Array.from({ length: lastYear - firstYear + 1 }, (_, index) => lastYear - index);
  if (!years.includes(view.year)) years.push(view.year);
  const setTime = (time: string) => onChange(`${parsed?.date ?? todayPart}T${time}`);
  const monthLabel = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(
    new Date(view.year, view.month, 1),
  );
  const shiftMonth = (delta: number) =>
    setView(({ year, month }) => {
      const date = new Date(year, month + delta, 1);
      return { year: date.getFullYear(), month: date.getMonth() };
    });

  return (
    <div className="dtp" ref={rootRef}>
      <button
        type="button"
        className="dtp-field"
        aria-label={`${label}: ${formatValue(value, dateOnly) || "not set"}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className={value ? undefined : "dtp-placeholder"}>
          {formatValue(value, dateOnly) || (dateOnly ? "Select date" : "Select date and time")}
        </span>
        <svg className="dtp-icon" viewBox="0 0 20 20" aria-hidden="true">
          <rect x="2.5" y="4" width="15" height="13.5" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M2.5 8h15M6.5 2.5v3M13.5 2.5v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>

      {open && (
        <div
          className="dtp-popover"
          role="dialog"
          aria-label={label}
          ref={popoverRef}
          style={placement}
        >
          <div className="dtp-body">
            <div className="dtp-calendar">
              <div className="dtp-month">
                <button type="button" className="dtp-nav" aria-label="Previous month" onClick={() => shiftMonth(-1)}>
                  ‹
                </button>
                {dateOnly ? (
                  <span className="dtp-month-selects">
                    <select
                      aria-label="Month"
                      value={view.month}
                      onChange={(event) => {
                        const month = Number(event.currentTarget.value);
                        setView((current) => ({ ...current, month }));
                      }}
                    >
                      {MONTHS.map((name, month) => (
                        <option key={name} value={month}>{name}</option>
                      ))}
                    </select>
                    <select
                      aria-label="Year"
                      value={view.year}
                      onChange={(event) => {
                        const year = Number(event.currentTarget.value);
                        setView((current) => ({ ...current, year }));
                      }}
                    >
                      {years.map((year) => (
                        <option key={year} value={year}>{year}</option>
                      ))}
                    </select>
                  </span>
                ) : (
                  <strong>{monthLabel}</strong>
                )}
                <button type="button" className="dtp-nav" aria-label="Next month" onClick={() => shiftMonth(1)}>
                  ›
                </button>
              </div>
              <div className="dtp-grid" role="grid">
                {WEEKDAYS.map((day) => (
                  <span key={day} className="dtp-weekday" role="columnheader">
                    {day}
                  </span>
                ))}
                {calendarDays(view.year, view.month).map((day) => {
                  const part = toDatePart(day);
                  const classes = [
                    "dtp-day",
                    day.getMonth() !== view.month && "dtp-day--outside",
                    part === todayPart && "dtp-day--today",
                    part === parsed?.date && "dtp-day--selected",
                  ].filter(Boolean);
                  const disabled = outOfRange(part);
                  return (
                    <button
                      key={part}
                      type="button"
                      className={classes.join(" ")}
                      aria-pressed={part === parsed?.date}
                      disabled={disabled}
                      aria-label={new Intl.DateTimeFormat(undefined, { dateStyle: "full" }).format(day)}
                      onClick={() => {
                        setDate(part);
                        if (day.getMonth() !== view.month) {
                          setView({ year: day.getFullYear(), month: day.getMonth() });
                        }
                      }}
                    >
                      {day.getDate()}
                    </button>
                  );
                })}
              </div>
            </div>

            {!dateOnly && (
            <div className="dtp-times">
              <strong className="dtp-times-title">Time</strong>
              <div className="dtp-time-list" ref={timeListRef} role="listbox" aria-label="Time">
                {times.map((time) => (
                  <button
                    key={time}
                    type="button"
                    role="option"
                    data-time={time}
                    aria-selected={time === parsed?.time}
                    className={time === parsed?.time ? "dtp-time dtp-time--selected" : "dtp-time"}
                    onClick={() => setTime(time)}
                  >
                    {formatTime(time)}
                  </button>
                ))}
              </div>
            </div>
            )}
          </div>

          <div className="dtp-footer">
            {!dateOnly && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setDate(todayPart);
                const now = new Date();
                setView({ year: now.getFullYear(), month: now.getMonth() });
              }}
            >
              Today
            </button>
            )}
            {!dateOnly && (
            <button type="button" className="secondary-button" onClick={() => setTime(toTimePart(new Date()))}>
              Time now
            </button>
            )}
            <button type="button" className="primary-button dtp-done" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
