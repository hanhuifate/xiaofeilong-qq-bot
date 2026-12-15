


export const PROTECTED_KINDS = ['boundary', 'correction'];


export const importanceOf = value => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
};


export const scaleImportance = value => importanceOf(value) / 100;


export const scaleConfidence = value => importanceOf(value) / 100;


export const statusOf = (kind, importance) =>
  PROTECTED_KINDS.includes(kind) ? 'active' : (importanceOf(importance) < 5 ? 'weak' : 'active');


export const outOfScale = value => {
  const n = Number(value);
  return !Number.isFinite(n) || n < 0 || n > 100;
};
