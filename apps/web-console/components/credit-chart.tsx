'use client';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { chartLines, scaleTop, SERIES, type Point } from '../lib/chart';
import { money } from '../lib/words';

const HEIGHT = 200;
/** Room for the amounts on the left and the line's own width at the edges. */
const LEFT = 80;
const PAD = 8;

export function CreditChart({ points }: { points: Point[] }) {
  const [at, setAt] = useState<number>();
  // Drawn at the size it is shown, so that the labels stay readable on a narrow screen.
  const frame = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(640);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(120, entry!.contentRect.width - LEFT - PAD)));
    observer.observe(frame.current!);
    return () => observer.disconnect();
  }, []);
  const lines = chartLines(points, width, HEIGHT);
  const top = scaleTop(points);
  const last = points.length - 1;
  const shown = points[at ?? last]!;
  const x = (i: number) => (last ? (i * width) / last : width);

  const point = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setAt(Math.round(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * last));
  };

  return (
    <figure ref={frame}>
      {/* The legend carries the values, for the day under the pointer or else today. */}
      <figcaption className="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-sm">
        <span className="text-stone-500">{at === undefined ? 'Now' : shown.date}</span>
        {SERIES.map((series) => (
          <span key={series.key} className="flex items-center gap-1.5">
            <svg width="20" height="4" aria-hidden="true">
              <line x1="0" y1="2" x2="20" y2="2" stroke={series.color} strokeWidth="2" strokeDasharray={series.dash} />
            </svg>
            {series.label} <strong className="tabular-nums">{money(shown[series.key])}</strong>
          </span>
        ))}
      </figcaption>
      <svg
        viewBox={`${-LEFT} ${-PAD} ${width + LEFT + PAD} ${HEIGHT + PAD + 24}`}
        role="img"
        aria-label={`Available, held and owed credit over ${points.length} days`}
        className="w-full"
      >
        {[0, 0.5, 1].map((share) => (
          <g key={share}>
            <line x1="0" x2={width} y1={HEIGHT * (1 - share)} y2={HEIGHT * (1 - share)} stroke="#e7e5e4" />
            <text x="-8" y={HEIGHT * (1 - share) + 4} textAnchor="end" fontSize="12" fill="#57534e">
              {money(String(Math.round(top * share)))}
            </text>
          </g>
        ))}
        <text x="0" y={HEIGHT + 18} fontSize="12" fill="#57534e">{points[0]!.date}</text>
        <text x={width} y={HEIGHT + 18} fontSize="12" fill="#57534e" textAnchor="end">{points[last]!.date}</text>
        {at !== undefined && <line x1={x(at)} x2={x(at)} y1="0" y2={HEIGHT} stroke="#a8a29e" />}
        {lines.map((line) => {
          const series = SERIES.find((s) => s.key === line.key)!;
          return <path key={line.key} d={line.path} fill="none" stroke={series.color} strokeWidth="2" strokeDasharray={series.dash} strokeLinejoin="round" />;
        })}
        <rect x="0" y="0" width={width} height={HEIGHT} fill="transparent" onPointerMove={point} onPointerLeave={() => setAt(undefined)} />
      </svg>
    </figure>
  );
}
