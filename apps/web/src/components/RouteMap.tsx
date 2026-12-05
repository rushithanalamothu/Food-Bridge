import { useEffect, useMemo, useRef } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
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

export type MapRoute = { from: string; to: string; tone?: MapTone; dashed?: boolean };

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

// OpenStreetMap's public tile server: free for light use with attribution and a Referer header.
// The app sends no Referer by default (Referrer-Policy: no-referrer), so tiles opt back in.
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';
const SINGLE_POINT_ZOOM = 15;

/** Icons are rendered once to SVG markup so Leaflet's plain-HTML markers can show them. */
const iconMarkupCache = new Map<MapPointKind, string>();
function iconMarkup(kind: MapPointKind): string {
  const Icon = KIND_ICON[kind];
  if (!Icon) return '';
  let markup = iconMarkupCache.get(kind);
  if (markup === undefined) {
    const host = document.createElement('div');
    const root = createRoot(host);
    flushSync(() =>
      root.render(<Icon size={18} color="#fff" strokeWidth={2.4} aria-hidden="true" />),
    );
    markup = host.innerHTML;
    root.unmount();
    iconMarkupCache.set(kind, markup);
  }
  return markup;
}

/**
 * Real street map (OpenStreetMap tiles via Leaflet) with FoodBridge markers. Route lines join
 * pickup and drop-off directly; they are not turn-by-turn driving directions.
 */
export function RouteMap({
  points,
  routes = [],
  height = 320,
  label,
  showCaption = true,
}: {
  points: MapPoint[];
  routes?: MapRoute[];
  height?: number;
  label: string;
  showCaption?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const overlayRef = useRef<L.LayerGroup | null>(null);
  const fittedRef = useRef('');

  const valid = useMemo(
    () =>
      points.filter((point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)),
    [points],
  );
  // Callers rebuild their arrays on every render; redraw only when the content changes.
  const drawKey = JSON.stringify([valid, routes]);
  const fitKey = JSON.stringify(valid.map((point) => [point.latitude, point.longitude]));

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const map = L.map(container, { scrollWheelZoom: false, attributionControl: false });
    L.control.attribution({ prefix: false }).addTo(map);
    L.tileLayer(TILE_URL, {
      maxZoom: 19,
      attribution: ATTRIBUTION,
      referrerPolicy: 'strict-origin-when-cross-origin',
    }).addTo(map);
    overlayRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;
    // Layouts resize the map (phone breakpoints, panels opening), so keep Leaflet's size current.
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => map.invalidateSize());
    observer?.observe(container);
    return () => {
      observer?.disconnect();
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
      fittedRef.current = '';
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const overlay = overlayRef.current;
    if (!map || !overlay) return;
    overlay.clearLayers();
    const byId = new Map(valid.map((point) => [point.id, point]));

    for (const route of routes) {
      const from = byId.get(route.from);
      const to = byId.get(route.to);
      if (!from || !to) continue;
      const line: L.LatLngExpression[] = [
        [from.latitude, from.longitude],
        [to.latitude, to.longitude],
      ];
      L.polyline(line, { color: '#fff', weight: 9, opacity: 0.9, interactive: false }).addTo(
        overlay,
      );
      L.polyline(line, {
        color: TONES[route.tone ?? 'brand'],
        weight: 5,
        lineCap: 'round',
        dashArray: route.dashed ? '2 10' : undefined,
        interactive: false,
      }).addTo(overlay);
    }

    for (const point of valid) {
      const color = TONES[point.tone ?? KIND_TONE[point.kind]];
      const size = point.kind === 'dot' ? 18 : 34;
      const marker = L.marker([point.latitude, point.longitude], {
        icon: L.divIcon({
          className: 'route-map-marker-host',
          html:
            `<span class="route-map-marker${point.kind === 'dot' ? ' route-map-marker--dot' : ''}" style="--marker-color:${color}">` +
            (point.pulse ? '<span class="route-map-pulse"></span>' : '') +
            iconMarkup(point.kind) +
            '</span>',
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
        }),
        keyboard: false,
        alt: point.label ?? '',
      }).addTo(overlay);
      if (point.label) {
        // Labels are user-entered names: pass a text node, never an HTML string.
        const text = document.createElement('span');
        text.textContent = point.label.length > 28 ? point.label.slice(0, 27) + '…' : point.label;
        marker.bindTooltip(text, {
          permanent: true,
          direction: 'right',
          offset: [size / 2, 0],
          className: 'route-map-label',
        });
      }
    }

    // Refit only when positions move, so live status updates do not undo the viewer's panning.
    if (valid.length && fittedRef.current !== fitKey) {
      fittedRef.current = fitKey;
      if (valid.length === 1) {
        map.setView([valid[0].latitude, valid[0].longitude], SINGLE_POINT_ZOOM);
      } else {
        map.fitBounds(L.latLngBounds(valid.map((point) => [point.latitude, point.longitude])), {
          padding: [48, 48],
          maxZoom: SINGLE_POINT_ZOOM,
        });
      }
    }
    // drawKey and fitKey capture the content of valid and routes.
  }, [drawKey, fitKey]);

  return (
    <figure className="route-map" style={{ height }} aria-label={label}>
      <div ref={containerRef} className="route-map-canvas" />
      {showCaption && routes.length > 0 && (
        <figcaption>Lines join stops directly · not driving directions</figcaption>
      )}
    </figure>
  );
}
