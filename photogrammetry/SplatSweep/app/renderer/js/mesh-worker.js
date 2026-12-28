// SplatSweep - runs the mesh builder off the main thread.
importScripts('mesher.js');
self.onmessage = (e) => {
  try {
    const r = self.SSMesher.buildMesh(e.data.input, e.data.params, (p, msg) => self.postMessage({ type: 'progress', p, msg }));
    self.postMessage({ type: 'done', mesh: r }, [r.positions.buffer, r.colors.buffer, r.normals.buffer, r.indices.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
