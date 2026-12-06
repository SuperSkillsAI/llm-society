// Builds a collision BVH off the main thread so streaming a zone never stalls the frame.
import { BufferGeometry, BufferAttribute } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

self.onmessage = ({ data: { id, position, index } }) => {
  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(position, 3));
  geom.setIndex(new BufferAttribute(index, 1));
  const bvh = new MeshBVH(geom, { maxLeafTris: 10 });
  const s = MeshBVH.serialize(bvh, { cloneBuffers: false });
  const transfer = [position.buffer, ...s.roots];
  if (s.index.buffer !== position.buffer) transfer.push(s.index.buffer);
  if (s.indirectBuffer) transfer.push(s.indirectBuffer.buffer);
  self.postMessage({ id, position, serialized: s }, [...new Set(transfer)]);
};
