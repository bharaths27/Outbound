// The basemap's full-detail buildings (zoom-14 tiles: real heights and OSM ids) for any view, also zoomed out.
// MapLibre itself only loads zoom-13 and lower tiles when zoomed out, and those merge buildings and drop heights
// and ids, which made the zoomed-out city flat and one color. Fetching the same zoom-14 tiles ourselves keeps every
// building the same shape and color at every zoom. The tiles are the ones the map already uses (browser-cached).
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import type { Map as MlMap, VectorTileSource } from "maplibre-gl";

export const DETAIL_Z = 14;
export type BuildingFeature = { id: number | string | undefined; properties: Record<string, unknown>; geometry: GeoJSON.Geometry };

export function lngLatToTile(lng: number, lat: number, z = DETAIL_Z): [number, number] {
  const n = 2 ** z;
  const x = ((lng + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return [Math.floor(x), Math.floor(y)];
}

/** Zoom-14 tiles inside the view's bounds, nearest to the center first, at most `radius` tiles from it each way. */
export function tilesForView(center: [number, number], bounds: [number, number, number, number], radius: number): [number, number][] {
  const [cx, cy] = lngLatToTile(center[0], center[1]);
  const [x0, y1] = lngLatToTile(bounds[0], bounds[1]);
  const [x1, y0] = lngLatToTile(bounds[2], bounds[3]);
  const out: [number, number][] = [];
  for (let x = Math.max(x0, cx - radius); x <= Math.min(x1, cx + radius); x++) {
    for (let y = Math.max(y0, cy - radius); y <= Math.min(y1, cy + radius); y++) out.push([x, y]);
  }
  return out.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
}

/** How far out (in zoom-14 tiles) to load buildings: wider when zoomed out, capped so it stays quick. */
export const tileRadius = (zoom: number) => (zoom >= 15 ? 3 : 4);

const MAX_CACHED = 160;

export class BuildingTiles {
  private cache = new Map<string, Promise<BuildingFeature[]>>();
  constructor(private map: MlMap, private source = "openmaptiles", private sourceLayer = "building") {}

  /** The vector tile URL template, once the basemap's TileJSON has loaded (null offline / for other sources). */
  template(): string | null {
    const src = this.map.getSource(this.source) as VectorTileSource | undefined;
    const t = src?.type === "vector" ? src.tiles?.[0] : undefined;
    return t ?? null;
  }

  async load(x: number, y: number): Promise<BuildingFeature[]> {
    const tpl = this.template();
    if (!tpl) return [];
    const key = `${x}/${y}`;
    let p = this.cache.get(key);
    if (!p) {
      const url = tpl.replace("{z}", String(DETAIL_Z)).replace("{x}", String(x)).replace("{y}", String(y));
      p = fetch(url)
        .then((r) => {
          if (r.status === 404 || r.status === 204) return null; // no tile there (open water, outside the data)
          return r.ok ? r.arrayBuffer() : Promise.reject(new Error(`tile ${key}: ${r.status}`));
        })
        .then((buf) => (buf ? decodeBuildings(buf, x, y, this.sourceLayer) : []))
        .catch((e) => {
          this.cache.delete(key); // try again next time
          console.warn("[buildings]", e);
          return [];
        });
      this.cache.set(key, p);
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    }
    return p;
  }
}

export function decodeBuildings(buf: ArrayBuffer, x: number, y: number, sourceLayer = "building"): BuildingFeature[] {
  const layer = new VectorTile(new PbfReader(new Uint8Array(buf))).layers[sourceLayer];
  if (!layer) return [];
  const box = tileBounds(x, y);
  const out: BuildingFeature[] = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    const geometry = clipToTile(f.toGeoJSON(x, y, DETAIL_Z).geometry, box);
    if (geometry) out.push({ id: f.id, properties: f.properties as Record<string, unknown>, geometry });
  }
  return out;
}

/** [west, south, east, north] of a zoom-14 tile. */
export function tileBounds(x: number, y: number, z = DETAIL_Z): [number, number, number, number] {
  const n = 2 ** z;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return [(x / n) * 360 - 180, lat(y + 1), ((x + 1) / n) * 360 - 180, lat(y)];
}

type Ring = [number, number][];

/** Cut one ring to an axis-aligned box (Sutherland-Hodgman); tile edges are straight lng/lat lines. */
export function clipRing(ring: Ring, [w, s, e, n]: [number, number, number, number]): Ring {
  let pts = ring.slice(0, ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? -1 : undefined);
  const edges: [(p: [number, number]) => boolean, (a: [number, number], b: [number, number]) => [number, number]][] = [
    [(p) => p[0] >= w, (a, b) => [w, a[1] + ((b[1] - a[1]) * (w - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= e, (a, b) => [e, a[1] + ((b[1] - a[1]) * (e - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= s, (a, b) => [a[0] + ((b[0] - a[0]) * (s - a[1])) / (b[1] - a[1]), s]],
    [(p) => p[1] <= n, (a, b) => [a[0] + ((b[0] - a[0]) * (n - a[1])) / (b[1] - a[1]), n]],
  ];
  for (const [inside, cut] of edges) {
    if (!pts.length) break;
    const next: Ring = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const ia = inside(a), ib = inside(b);
      if (ia) next.push(a);
      if (ia !== ib) next.push(cut(a, b));
    }
    pts = next;
  }
  return pts.length >= 3 ? [...pts, pts[0]] : [];
}

/** Tiles carry a margin of their neighbors' buildings; keep only this tile's part, so a building split over two
 *  tiles meets exactly at the seam instead of overlapping (which flickered and showed a wall across the building). */
export function clipToTile(g: GeoJSON.Geometry, box: [number, number, number, number]): GeoJSON.Geometry | null {
  const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : null;
  if (!polys) return null;
  const out: Ring[][] = [];
  for (const rings of polys as Ring[][]) {
    const outer = clipRing(rings[0] ?? [], box);
    if (outer.length < 4) continue;
    out.push([outer, ...rings.slice(1).map((r) => clipRing(r, box)).filter((r) => r.length >= 4)]);
  }
  if (!out.length) return null;
  return out.length === 1 ? { type: "Polygon", coordinates: out[0] } : { type: "MultiPolygon", coordinates: out };
}
