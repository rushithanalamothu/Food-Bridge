import { useId } from 'react';
import { House, Navigation, Store, type LucideIcon } from 'lucide-react';

export type MapPointKind = 'pickup' | 'dropoff' | 'driver' | 'dot';
export type MapTone = 'brand' | 'ink' | 'info' | 'warning' | 'danger' | 'violet' | 'muted';

export type MapPoint = {
  id: string;
  latitude: number;
  longitude: number;
  kind: MapPointKind;
  label?: string;
  tone?: MapTone;
  /** Draws a soft ring around the marker, for something that needs attention. */
  pulse?: boolean;
};

const TONES: Record<MapTone, string> = {
  brand: '#048a5b',
  ink: '#161616',
  info: '#175cd3',
  warning: '#dc6803',
  danger: '#d92d20',
  violet: '#6941c6',
  muted: '#8c8c86',
};
const KIND_ICON: Partial<Record<MapPointKind, LucideIcon>> = {
  pickup: Store,
  dropoff: House,
  driver: Navigation,
};
const KIND_TONE: Record<MapPointKind, MapTone> = {
  pickup: 'ink',
  dropoff: 'brand',
  driver: 'info',
  dot: 'brand',
};

const WIDTH = 640;
const VIEW_HEIGHT = 360;

/**
 * Plots real coordinates on a neutral city-block backdrop. FoodBridge has no map-tile provider,
 * so the backdrop is decorative: marker positions are true relative to each other, but the blocks
 * are not real streets. The caption says so.
 */
export function RouteMap({
  points,
  routes = [],
  height = 320,
  label,
  showCaption = true,
}: {
  points: MapPoint[];
  routes?: { from: string; to: string; tone?: MapTone; dashed?: boolean }[];
  height?: number;
  label: string;
  showCaption?: boolean;
}) {
  const patternId = useId().replace(/:/g, '');
  const valid = points.filter(
    (point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude),
  );
  const viewHeight = VIEW_HEIGHT;
  const projected = project(valid, WIDTH, viewHeight);
  const byId = new Map(projected.map((point) => [point.id, point]));

  return (
    <figure className="route-map" style={{ height }}>
      <svg
        viewBox={`0 0 ${WIDTH} ${viewHeight}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={label}
      >
        <defs>
          <pattern id={patternId} width="46" height="46" patternUnits="userSpaceOnUse">
            <rect width="46" height="46" fill="#f1f1ec" />
            <rect x="5" y="5" width="36" height="36" rx="5" fill="#e8e8e1" />
          </pattern>
        </defs>
        <rect x="-2000" y="-2000" width="4640" height="4360" fill={`url(#${patternId})`} />
        <path
          d={`M-2000 ${viewHeight * 0.62} L${WIDTH + 2000} ${viewHeight * 0.62}`}
          stroke="#fff6d8"
          strokeWidth="10"
        />
        <path
          d={`M${WIDTH * 0.43} -2000 L${WIDTH * 0.43} ${viewHeight + 2000}`}
          stroke="#fff6d8"
          strokeWidth="10"
        />
        {routes.map((route) => {
          const from = byId.get(route.from);
          const to = byId.get(route.to);
          if (!from || !to) return null;
          const midX = (from.x + to.x) / 2;
          const midY = (from.y + to.y) / 2 - Math.min(60, Math.abs(from.x - to.x) * 0.18);
          const d = `M${from.x} ${from.y} Q${midX} ${midY} ${to.x} ${to.y}`;
          return (
            <g key={`${route.from}-${route.to}`}>
              <path d={d} fill="none" stroke="#fff" strokeWidth="11" strokeLinecap="round" />
              <path
                d={d}
                fill="none"
                stroke={TONES[route.tone ?? 'brand']}
                strokeWidth="6"
                strokeLinecap="round"
                strokeDasharray={route.dashed ? '2 12' : undefined}
              />
            </g>
          );
        })}
        {projected.map((point) => {
          const color = TONES[point.tone ?? KIND_TONE[point.kind]];
          const Icon = KIND_ICON[point.kind];
          const radius = point.kind === 'dot' ? 9 : 17;
          return (
            <g key={point.id}>
              {point.pulse && (
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={radius + 9}
                  fill={color}
                  opacity="0.18"
                  className="route-map-pulse"
                />
              )}
              <circle
                cx={point.x}
                cy={point.y}
                r={radius}
                fill={color}
                stroke="#fff"
                strokeWidth="3.5"
              />
              {Icon && (
                <Icon
                  x={point.x - 9}
                  y={point.y - 9}
                  width={18}
                  height={18}
                  color="#fff"
                  strokeWidth={2.4}
                  aria-hidden="true"
                />
              )}
              {point.label && (
                <MapLabel x={point.x} y={point.y} offset={radius} text={point.label} />
              )}
            </g>
          );
        })}
      </svg>
      {showCaption && <figcaption>Approximate positions · not a street map</figcaption>}
    </figure>
  );
}

function MapLabel({ x, y, offset, text }: { x: number; y: number; offset: number; text: string }) {
  const shown = text.length > 28 ? text.slice(0, 27) + '…' : text;
  const width = shown.length * 7.4 + 22;
  const left = x + offset + 6 + width > WIDTH ? x - offset - 6 - width : x + offset + 6;
  return (
    <g transform={`translate(${left} ${y - 13})`}>
      <rect width={width} height="26" rx="13" fill="#fff" className="route-map-label" />
      <text x="11" y="17.5" fontSize="13" fontWeight="700" fill="#171717">
        {shown}
      </text>
    </g>
  );
}

/** Equirectangular projection fitted into the view with padding, keeping the aspect ratio. */
function project(points: MapPoint[], width: number, height: number) {
  if (!points.length) return [];
  const toXY = (point: MapPoint) => ({
    x: point.longitude * Math.cos((point.latitude * Math.PI) / 180),
    y: -point.latitude,
  });
  const raw = points.map((point) => ({ point, ...toXY(point) }));
  let minX = Math.min(...raw.map((p) => p.x));
  let maxX = Math.max(...raw.map((p) => p.x));
  let minY = Math.min(...raw.map((p) => p.y));
  let maxY = Math.max(...raw.map((p) => p.y));
  // A single place, or places on top of each other, still get a sensible neighbourhood view.
  const minSpan = 0.012;
  if (maxX - minX < minSpan) {
    const mid = (minX + maxX) / 2;
    minX = mid - minSpan / 2;
    maxX = mid + minSpan / 2;
  }
  if (maxY - minY < minSpan) {
    const mid = (minY + maxY) / 2;
    minY = mid - minSpan / 2;
    maxY = mid + minSpan / 2;
  }
  const padX = width * 0.16;
  const padY = height * 0.2;
  const scale = Math.min((width - 2 * padX) / (maxX - minX), (height - 2 * padY) / (maxY - minY));
  const offsetX = (width - (maxX - minX) * scale) / 2;
  const offsetY = (height - (maxY - minY) * scale) / 2;
  return raw.map(({ point, x, y }) => ({
    ...point,
    x: offsetX + (x - minX) * scale,
    y: offsetY + (y - minY) * scale,
  }));
}
