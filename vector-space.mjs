


export function decodeVector(buffer) {
  if (!buffer) return null;
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength % 4 !== 0) return null;
  const count = bytes.byteLength / 4;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}


function normalizeInPlace(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) return vector;
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}


function powerIteration(dim, k, { eachVector, count, iterations = 40, seed = 20261101 } = {}) {


  const rand = (() => {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
  })();

  const axes = [];

  for (let index = 0; index < k; index++) {
    let axis = new Float64Array(dim);
    for (let i = 0; i < dim; i++) axis[i] = rand() * 2 - 1;
    normalizeInPlace(axis);

    for (let step = 0; step < iterations; step++) {
      const next = new Float64Array(dim);

      eachVector((vector) => {
        let projection = 0;
        for (let i = 0; i < dim; i++) projection += vector[i] * axis[i];
        for (let i = 0; i < dim; i++) next[i] += projection * vector[i];
      });

      for (const previous of axes) {
        let dot = 0;
        for (let i = 0; i < dim; i++) dot += next[i] * previous[i];
        for (let i = 0; i < dim; i++) next[i] -= dot * previous[i];
      }
      normalizeInPlace(next);

      let delta = 0;
      for (let i = 0; i < dim; i++) delta += Math.abs(next[i] - axis[i]);
      axis = next;
      if (delta < 1e-7) break;
    }
    axes.push(axis);
  }
  return axes;
}


export function projectTo3D(points, { dimensions = null } = {}) {
  const usable = (points || []).filter(point => point?.vector?.length);
  if (!usable.length) return { points: [], explained: [], dimensions: 0, note: '没有可投影的向量。' };

  const dim = dimensions || usable[0].vector.length;
  const count = usable.length;

  const consistent = usable.filter(point => point.vector.length === dim);
  const dropped = count - consistent.length;


  const mean = new Float64Array(dim);
  for (const point of consistent) {
    for (let i = 0; i < dim; i++) mean[i] += point.vector[i];
  }
  for (let i = 0; i < dim; i++) mean[i] /= Math.max(1, consistent.length);
  const centred = consistent.map(point => {
    const vector = new Float32Array(dim);
    for (let i = 0; i < dim; i++) vector[i] = point.vector[i] - mean[i];
    return { ...point, vector };
  });

  const axes = powerIteration(dim, 3, {
    count: centred.length,
    eachVector: visit => { for (const point of centred) visit(point.vector); },
  });


  const projected = consistent.map((point, index) => {
    const vector = centred[index].vector;
    const coords = [0, 0, 0];
    for (let axisIndex = 0; axisIndex < 3; axisIndex++) {
      const axis = axes[axisIndex];
      let value = 0;
      for (let i = 0; i < dim; i++) value += vector[i] * axis[i];
      coords[axisIndex] = value;
    }
    return { ...point, x: coords[0], y: coords[1], z: coords[2] };
  });


  const variance = [0, 0, 0];
  for (const point of projected) {
    variance[0] += point.x * point.x;
    variance[1] += point.y * point.y;
    variance[2] += point.z * point.z;
  }
  for (let i = 0; i < 3; i++) variance[i] /= Math.max(1, projected.length);
  const totalAfterCentring = (() => {
    let total = 0;
    for (const point of centred) {
      for (let i = 0; i < dim; i++) total += point.vector[i] * point.vector[i];
    }
    return total / Math.max(1, centred.length);
  })();
  const axisVariance = variance.reduce((sum, value) => sum + value, 0);
  const explained = axisVariance > 0
    ? variance.map(value => Number((value / axisVariance).toFixed(4)))
    : [0, 0, 0];


  const retained = totalAfterCentring > 0
    ? Number(Math.max(0, Math.min(1, axisVariance / totalAfterCentring)).toFixed(4))
    : 0;


  let radius = 0;
  for (const point of projected) {
    const length = Math.hypot(point.x, point.y, point.z);
    if (length > radius) radius = length;
  }
  const scale = radius > 0 ? 1 / radius : 1;
  for (const point of projected) {
    point.x = Number((point.x * scale).toFixed(5));
    point.y = Number((point.y * scale).toFixed(5));
    point.z = Number((point.z * scale).toFixed(5));
  }

  return {
    points: projected,
    explained,
    retained,
    dimensions: dim,
    total: projected.length,
    ...(dropped ? { dropped, droppedNote: `${dropped} 条向量维度与其余不一致，未参与投影。` } : {}),
    centred: true,

    axisBalance: explained.length === 3 ? Number((Math.min(...explained) / Math.max(...explained)).toFixed(3)) : 0,
  };
}


export function nearestNeighbours(points, targetKey, { limit = 8 } = {}) {


  const matches = point => keyOf(point) === String(targetKey) || String(point.id ?? point.subject_id ?? '') === String(targetKey);
  const target = (points || []).find(matches);
  if (!target?.vector?.length) return [];
  const scored = [];
  for (const point of points) {
    if (matches(point) || !point.vector?.length) continue;
    if (point.vector.length !== target.vector.length) continue;
    const similarity = cosineOf(target.vector, point.vector);
    scored.push({ key: keyOf(point), id: point.id, kind: point.kind, chat: point.chat, label: point.label || '',
      similarity: Number(similarity.toFixed(4)) });
  }
  return scored.sort((x, y) => y.similarity - x.similarity).slice(0, Math.max(1, limit));
}


export function keyOf(point) {
  return `${point?.kind ?? ''}|${point?.chat ?? ''}|${point?.id ?? point?.subject_id ?? ''}|${point?.segment ?? 0}`;
}


function cosineOf(a, b) {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}


export function buildEdges(points, { perNode = 3, minSimilarity = 0.5, limit = 3000 } = {}) {
  const usable = (points || []).filter(point => point?.vector?.length);
  if (usable.length < 2) return [];
  const dim = usable[0].vector.length;
  const n = usable.length;
  const seen = new Map();

  for (let i = 0; i < n; i++) {
    const a = usable[i];
    if (a.vector.length !== dim) continue;
    const best = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const b = usable[j];
      if (b.vector.length !== dim) continue
      const similarity = cosineOf(a.vector, b.vector);
      if (similarity < minSimilarity) continue;

      if (best.length < perNode) { best.push({ j, similarity }); continue; }
      let weakest = 0;
      for (let k = 1; k < best.length; k++) if (best[k].similarity < best[weakest].similarity) weakest = k;
      if (similarity > best[weakest].similarity) best[weakest] = { j, similarity };
    }
    for (const { j, similarity } of best) {
      const lo = Math.min(i, j), hi = Math.max(i, j);
      const dedupe = `${lo}|${hi}`;
      const existing = seen.get(dedupe);
      if (existing === undefined || similarity > existing) seen.set(dedupe, similarity);
    }
  }

  return [...seen.entries()]
    .map(([pair, similarity]) => {
      const [lo, hi] = pair.split('|').map(Number);
      return { a: keyOf(usable[lo]), b: keyOf(usable[hi]), i: lo, j: hi, similarity: Number(similarity.toFixed(4)) };
    })
    .sort((x, y) => y.similarity - x.similarity)
    .slice(0, Math.max(0, limit));
}


export function buildSpatialEdges(points, { perNode = 2, limit = 4000 } = {}) {
  const usable = (points || []).filter(point =>
    Number.isFinite(point?.x) && Number.isFinite(point?.y) && Number.isFinite(point?.z));
  const n = usable.length;
  if (n < 2) return [];


  const cell = Math.max(1e-6, Math.cbrt(6 / n) * 0.28);
  const buckets = new Map();
  const bucketKey = (ix, iy, iz) => `${ix},${iy},${iz}`;
  const cellOf = v => Math.floor(v / cell);
  usable.forEach((p, index) => {
    const key = bucketKey(cellOf(p.x), cellOf(p.y), cellOf(p.z));
    const list = buckets.get(key);
    if (list) list.push(index); else buckets.set(key, [index]);
  });

  const seen = new Map();
  for (let i = 0; i < n; i++) {
    const a = usable[i];
    const ix = cellOf(a.x), iy = cellOf(a.y), iz = cellOf(a.z);
    const best = [];

    for (const reach of [1, 2]) {
      for (let dx = -reach; dx <= reach; dx++) {
        for (let dy = -reach; dy <= reach; dy++) {
          for (let dz = -reach; dz <= reach; dz++) {
            const list = buckets.get(bucketKey(ix + dx, iy + dy, iz + dz));
            if (!list) continue;
            for (const j of list) {
              if (j === i) continue;
              const b = usable[j];
              const distance = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
              if (best.length < perNode) { best.push({ j, distance }); continue; }
              let worst = 0;
              for (let k = 1; k < best.length; k++) if (best[k].distance > best[worst].distance) worst = k;
              if (distance < best[worst].distance) best[worst] = { j, distance };
            }
          }
        }
      }
      if (best.length >= perNode) break;
    }
    for (const { j, distance } of best) {
      const lo = Math.min(i, j), hi = Math.max(i, j);
      const dedupe = `${lo}|${hi}`;
      const existing = seen.get(dedupe);
      if (existing === undefined || distance < existing) seen.set(dedupe, distance);
    }
  }

  return [...seen.entries()]
    .map(([pair, distance]) => {
      const [lo, hi] = pair.split('|').map(Number);
      return { a: keyOf(usable[lo]), b: keyOf(usable[hi]), distance: Number(distance.toFixed(4)) };
    })
    .sort((x, y) => x.distance - y.distance)
    .slice(0, Math.max(0, limit));
}