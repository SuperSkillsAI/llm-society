// Tile baking: turns a set of source THREE meshes + a world-space box into tiled navmesh
// tile buffers, using recast-navigation's own per-tile generator. Pure w.r.t. the live NavMesh
// (callers decide whether to persist the buffers, add them to a NavMesh, or both) so this is
// reusable for the offline bake tool, the lazy-bake-on-load path, and live rebuildArea.
import * as THREE from 'three';
import { VerticesArray, TrianglesArray, RecastChunkyTriMesh } from 'recast-navigation';
import { generateTileNavMeshData } from 'recast-navigation/generators';
import { extractTrianglesFromMeshes } from './geometry.js';
import { tileRangeForBox, tileBounds } from './region.js';

// Extra slack (metres) when gathering source triangles beyond the unit/tile box, so edge tiles
// still see geometry just outside their nominal box (recast itself also expands by borderSize
// internally when rasterizing; this just makes sure our triangle soup covers that expansion).
export const GEOMETRY_PAD = 3;

// box: [x0,y0,z0,x1,y1,z1] world space. geometryMeshes: THREE.Mesh[] (world-space, boundsTree optional).
// tiles: optional explicit [{tx,ty}] list; defaults to every tile overlapping `box` per the grid.
// Returns { tiles: [{tx,ty,data:Buffer}], triCount, vertCount } — data buffers are plain Node
// Buffers copied out of wasm memory, safe to keep/persist after this call returns.
export function bakeUnitTiles({ box, grid, geometryMeshes, tiles }) {
  // Source triangles must cover every tile we generate (plus slack), NOT just the unit box: an
  // owned border tile sticks out past the unit box by up to a tile, and clipping the soup to
  // the box left terrain/neighbour triangles missing there (holes in the road strip). Y spans
  // the grid, same as the tile bounds recast is given.
  const tileList = tiles ?? listTiles(grid, box);
  const queryBox = new THREE.Box3().makeEmpty();
  for (const { tx, ty } of tileList) {
    const { bmin, bmax } = tileBounds(grid, tx, ty);
    queryBox.expandByPoint(new THREE.Vector3(bmin[0] - GEOMETRY_PAD, bmin[1] - GEOMETRY_PAD, bmin[2] - GEOMETRY_PAD));
    queryBox.expandByPoint(new THREE.Vector3(bmax[0] + GEOMETRY_PAD, bmax[1] + GEOMETRY_PAD, bmax[2] + GEOMETRY_PAD));
  }
  if (queryBox.isEmpty()) return { tiles: [], triCount: 0, vertCount: 0 };
  const { positions, indices } = extractTrianglesFromMeshes(geometryMeshes, queryBox);
  const triCount = indices.length / 3;
  const result = { tiles: [], triCount, vertCount: positions.length / 3 };
  // tiles === [] (as opposed to undefined/omitted) means the caller already determined this
  // unit owns none of its own tile range (e.g. a neighbour claimed every overlapping tile) --
  // nothing to generate, so skip building the chunky mesh at all.
  if (triCount === 0 || (tiles && tiles.length === 0)) return result;

  const verticesArray = new VerticesArray();
  verticesArray.copy(positions);
  const trianglesArray = new TrianglesArray();
  trianglesArray.copy(indices);
  const chunkyTriMesh = new RecastChunkyTriMesh();
  chunkyTriMesh.init(verticesArray, trianglesArray, triCount, Math.min(256, Math.max(16, triCount)));

  for (const { tx, ty } of tileList) {
    const { bmin, bmax } = tileBounds(grid, tx, ty);
    const tile = { x: tx, y: ty, bmin, bmax };
    const r = generateTileNavMeshData(verticesArray, trianglesArray, grid.config, chunkyTriMesh, tile, { buildBvTree: true }, false);
    if (r.success && r.data) {
      const buf = Buffer.from(r.data.toTypedArray()); // copies out of wasm heap
      r.data.destroy();
      result.tiles.push({ tx, ty, data: buf });
    }
  }

  verticesArray.destroy();
  trianglesArray.destroy();
  return result;
}

function listTiles(grid, box) {
  const range = tileRangeForBox(grid, box);
  const list = [];
  for (let ty = range.ty0; ty <= range.ty1; ty++) {
    for (let tx = range.tx0; tx <= range.tx1; tx++) list.push({ tx, ty });
  }
  return list;
}
