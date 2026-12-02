import { useEffect, useRef, useState } from "react";
import type { VariantRow, VariantSample, VariantSummary } from "./genomics";

/*
 * Relevant gene variants: one grouped bar chart (one group per variant, one
 * bar per sample, oldest lightest) with a change badge per variant, and a
 * table of the variants in the most recent sample. Only recorded variant
 * results are shown.
 */

// One violet ramp, light (oldest) to dark (newest): time reads as lightness.
const SAMPLE_RAMP = ["#c9bdf0", "#a593e3", "#8169d2", "#6249b6", "#47318f", "#2f1f66"];

const CHART_HEIGHT = 228;

const PLOT_TOP = 24;
const PLOT_BOTTOM = 150;
const AXIS_WIDTH = 36;
const MIN_GROUP_WIDTH = 96;

type Change = {
  direction: "up" | "down" | "same" | "single";
  /** Percentage points, latest minus previous. */
  points: number;
  previous?: number;
  latest?: number;
};

function sampleColors(samples: VariantSample[]): Map<string, string> {
  const colors = new Map<string, string>();
  samples.forEach((sample, index) => {
    const position =
      samples.length === 1
        ? SAMPLE_RAMP.length - 2
        : Math.round((index / (samples.length - 1)) * (SAMPLE_RAMP.length - 1));
    colors.set(sample.key, SAMPLE_RAMP[position] ?? SAMPLE_RAMP[0]!);
  });
  return colors;
}

/** VAF results of one variant in sample (time) order. */
function vafSeries(variant: VariantRow, samples: VariantSample[]) {
  return samples.flatMap((sample, slot) => {
    const vaf = variant.results[sample.key]?.vaf;
    return vaf === undefined ? [] : [{ sample, slot, vaf }];
  });
}

/** Latest result compared with the one before it. */
function variantChange(variant: VariantRow, samples: VariantSample[]): Change {
  const series = vafSeries(variant, samples);
  const latest = series.at(-1)?.vaf;
  const previous = series.at(-2)?.vaf;
  if (latest === undefined || previous === undefined) {
    return { direction: "single", points: 0, latest };
  }
  const points = Math.round((latest - previous) * 1000) / 10;
  return {
    direction: points > 0 ? "up" : points < 0 ? "down" : "same",
    points,
    previous,
    latest,
  };
}

function changeLabel(change: Change, unit = true): string {
  if (change.direction === "single") return "1 result";
  if (change.direction === "same") return "= no change";
  const arrow = change.direction === "up" ? "▲" : "▼";
  const sign = change.points > 0 ? "+" : "−";
  return `${arrow} ${sign}${Math.abs(change.points)}${unit ? " pts" : ""}`;
}

function formatDate(value?: string): string {
  if (!value) return "Date not recorded";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

function formatVaf(vaf: number): string {
  return `${Math.round(vaf * 1000) / 10}%`;
}

function shortClass(classification?: string): string | undefined {
  if (!classification) return undefined;
  const match = /class\s*([1-5])/i.exec(classification);
  return match ? `Class ${match[1]}` : classification;
}

function Swatch({ sample, color }: { sample: VariantSample; color?: string }) {
  return (
    <svg className="vp-swatch" viewBox="0 0 14 14" aria-hidden="true">
      <rect x="1" y="1" width="12" height="12" rx="3" fill={color} />
      {sample.liquid && (
        <rect x="1" y="1" width="12" height="12" rx="3" fill="url(#vp-hatch)" />
      )}
    </svg>
  );
}

type Tooltip = {
  x: number;
  y: number;
  variant: VariantRow;
  sample: VariantSample;
  vaf: number;
};

function VariantChart({
  variants,
  samples,
  colors,
}: {
  variants: VariantRow[];
  samples: VariantSample[];
  colors: Map<string, string>;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(520);
  const [tooltip, setTooltip] = useState<Tooltip | null>(null);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setFrameWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const charted = variants.filter((variant) => vafSeries(variant, samples).length);
  if (!charted.length) {
    return (
      <p className="vp-empty">
        No allele frequencies are recorded, so there is nothing to plot.
      </p>
    );
  }

  const maxVaf = Math.max(
    ...charted.flatMap((variant) => vafSeries(variant, samples).map((item) => item.vaf)),
  );
  const top = Math.min(1, Math.max(0.2, Math.ceil(maxVaf / 0.2) * 0.2));
  const step = top <= 0.4 ? 0.1 : 0.2;
  const ticks: number[] = [];
  for (let value = 0; value <= top + 1e-9; value += step) ticks.push(value);

  const width = Math.max(frameWidth, AXIS_WIDTH + charted.length * MIN_GROUP_WIDTH);
  const groupWidth = (width - AXIS_WIDTH) / charted.length;
  const slots = samples.length;
  const barWidth = Math.max(6, Math.min(26, (groupWidth - 18) / slots - 2));
  const groupInner = slots * barWidth + (slots - 1) * 2;
  const y = (value: number) => PLOT_BOTTOM - (value / top) * (PLOT_BOTTOM - PLOT_TOP);

  return (
    <div className="vp-chart-frame" ref={frameRef}>
      <svg
        className="vp-chart"
        width={width}
        height={CHART_HEIGHT}
        role="img"
        aria-label="Variant allele frequency per variant across samples over time"
      >
        <defs>
          <pattern
            id="vp-hatch"
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="5" stroke="#fff" strokeWidth="1.6" strokeOpacity="0.75" />
          </pattern>
        </defs>
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              className={tick === 0 ? "vp-baseline" : "vp-gridline"}
              x1={AXIS_WIDTH}
              x2={width}
              y1={y(tick)}
              y2={y(tick)}
            />
            <text className="vp-axis-label" x={AXIS_WIDTH - 6} y={y(tick) + 3} textAnchor="end">
              {Math.round(tick * 100)}%
            </text>
          </g>
        ))}
        {charted.map((variant, groupIndex) => {
          const groupLeft = AXIS_WIDTH + groupIndex * groupWidth;
          const barsLeft = groupLeft + (groupWidth - groupInner) / 2;
          const center = groupLeft + groupWidth / 2;
          const series = vafSeries(variant, samples);
          const change = variantChange(variant, samples);

          return (
            <g key={variant.key}>
              {series.map(({ sample, slot, vaf }) => {
                const x = barsLeft + slot * (barWidth + 2);
                const barTop = y(vaf);
                const height = Math.max(1, PLOT_BOTTOM - barTop);
                const radius = Math.min(4, barWidth / 2, height);
                const path = `M${x},${PLOT_BOTTOM}V${barTop + radius}Q${x},${barTop} ${x + radius},${barTop}H${x + barWidth - radius}Q${x + barWidth},${barTop} ${x + barWidth},${barTop + radius}V${PLOT_BOTTOM}Z`;
                const show = (clientX: number, clientY: number) => {
                  const box = frameRef.current?.getBoundingClientRect();
                  if (!box) return;
                  setTooltip({
                    x: clientX - box.left + (frameRef.current?.scrollLeft ?? 0),
                    y: clientY - box.top,
                    variant,
                    sample,
                    vaf,
                  });
                };
                return (
                  <g
                    key={sample.key}
                    className="vp-bar"
                    tabIndex={0}
                    aria-label={`${variant.label}, ${formatDate(sample.date)} ${sample.type}: ${formatVaf(vaf)}`}
                    onMouseMove={(event) => show(event.clientX, event.clientY)}
                    onMouseLeave={() => setTooltip(null)}
                    onFocus={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      show(rect.left + rect.width / 2, rect.top);
                    }}
                    onBlur={() => setTooltip(null)}
                  >
                    {/* Hit target wider and taller than the bar. */}
                    <rect x={x - 1} y={PLOT_TOP} width={barWidth + 2} height={PLOT_BOTTOM - PLOT_TOP} fill="transparent" />
                    <path d={path} fill={colors.get(sample.key)} />
                    {sample.liquid && <path d={path} fill="url(#vp-hatch)" />}
                  </g>
                );
              })}

              {series.map(({ slot, vaf, sample }) => (
                <text
                  key={`label-${sample.key}`}
                  className="vp-value"
                  x={barsLeft + slot * (barWidth + 2) + barWidth / 2}
                  y={y(vaf) - 6}
                  textAnchor="middle"
                >
                  {Math.round(vaf * 100)}%
                </text>
              ))}

              <text className="vp-gene" x={center} y={PLOT_BOTTOM + 16} textAnchor="middle">
                {variant.gene ?? variant.label}
              </text>
              {variant.protein && (
                <text className="vp-protein" x={center} y={PLOT_BOTTOM + 29} textAnchor="middle">
                  {variant.protein}
                </text>
              )}
              {variant.classification && (
                <text
                  className={`vp-class${(variant.classRank ?? 0) >= 4 ? " is-strong" : ""}`}
                  x={center}
                  y={PLOT_BOTTOM + 42}
                  textAnchor="middle"
                >
                  {shortClass(variant.classification)}
                </text>
              )}
              <text
                className={`vp-change vp-change--${change.direction}`}
                x={center}
                y={PLOT_BOTTOM + 58}
                textAnchor="middle"
              >
                {changeLabel(change)}
              </text>
            </g>
          );
        })}
      </svg>
      {tooltip && (
        <div
          className="vp-tooltip"
          style={{ left: tooltip.x, top: tooltip.y }}
          role="status"
        >
          <strong>{tooltip.variant.label}</strong>
          <span>
            VAF {formatVaf(tooltip.vaf)} · {formatDate(tooltip.sample.date)}
          </span>
          <span>{tooltip.sample.type}</span>
          {tooltip.variant.classification && <span>{tooltip.variant.classification}</span>}
        </div>
      )}
    </div>
  );
}

export function VariantsPanel({
  summary,
  loading,
  error,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  summary: VariantSummary;
  loading: boolean;
  error: string;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const { samples, variants } = summary;
  const colors = sampleColors(samples);
  // Variants with a result in the most recent sample, highest class first.
  const latestSample = samples.at(-1);
  const discuss = latestSample
    ? variants.filter((variant) => variant.results[latestSample.key])
    : [];

  return (
    <section className="tl-card vp" aria-label="Relevant gene variants">
      <div className="tl-card-heading">
        <div>
          <h2>Relevant gene variants</h2>
          {loading && <p>Loading variant results…</p>}
        </div>
      </div>

      {error && <p className="vp-error" role="alert">{error}</p>}

      {!loading && !error && !variants.length && (
        <p className="vp-empty">No genetic variant results recorded for this patient.</p>
      )}

      {samples.length > 0 && (
        <ul className="vp-legend" aria-label="Samples, oldest first">
          {samples.map((sample) => (
            <li key={sample.key}>
              <Swatch sample={sample} color={colors.get(sample.key)} />
              <span>
                <strong>{formatDate(sample.date)}</strong> · {sample.type}
                {sample.liquid ? " (blood)" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}

      {variants.length > 0 && (
        <VariantChart variants={variants} samples={samples} colors={colors} />
      )}

      {discuss.length > 0 && latestSample && (
        <section className="vp-discuss" aria-labelledby="vp-discuss-title">
          <div className="vp-discuss-heading">
            <div>
              <h3 id="vp-discuss-title">Variants from most recent sample</h3>
              <p>
                {formatDate(latestSample.date)} · {latestSample.type}
              </p>
            </div>
          </div>
          <div className="vp-table-frame">
            <table className="vp-table">
              <thead>
                <tr>
                  <th scope="col">Gene</th>
                  <th scope="col">Protein change</th>
                  <th scope="col">Consequence</th>
                  <th scope="col">Classification</th>
                  <th scope="col" className="vp-vaf">VAF</th>
                </tr>
              </thead>
              <tbody>
                {discuss.map((variant) => {
                  const result = variant.results[latestSample.key];
                  return (
                    <tr key={variant.key}>
                      <th scope="row">{variant.gene ?? variant.label}</th>
                      <td>{variant.protein ?? "—"}</td>
                      <td>{variant.consequence ?? "—"}</td>
                      <td>
                        {variant.classification ? (
                          <span
                            className={`vp-class-badge${(variant.classRank ?? 0) >= 4 ? " is-strong" : ""}`}
                          >
                            {variant.classification}
                          </span>
                        ) : (
                          "Not recorded"
                        )}
                      </td>
                      <td className="vp-vaf">
                        {result?.vaf !== undefined
                          ? `${Math.round(result.vaf * 1000) / 10}%`
                          : result?.presence ?? "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {hasMore && (
        <button
          type="button"
          className="secondary-button vp-more"
          onClick={onLoadMore}
          disabled={loadingMore}
        >
          {loadingMore ? "Loading…" : "Load more variant results"}
        </button>
      )}
    </section>
  );
}
