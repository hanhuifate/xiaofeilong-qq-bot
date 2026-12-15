


const isPlain = value => !!value && typeof value === 'object' && !Array.isArray(value);

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isSafeInteger(value)) return 'integer';
  if (typeof value === 'number' && Number.isFinite(value)) return 'number';
  return typeof value;
}

function typeMatches(type, value) {
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isPlain(value);
  if (type === 'null') return value === null;
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') return typeof value === 'string';
  return true;
}


export function schemaIssues(schema, value, path = '$', depth = 0, out = []) {
  if (depth > 32) { out.push(`${path}: 嵌套过深`); return out; }
  if (!schema || typeof schema !== 'object') return out;
  if (schema.const !== undefined && value !== schema.const) out.push(`${path}: 必须是 ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${path}: 不在允许值 ${JSON.stringify(schema.enum)} 内`);
  if (Array.isArray(schema.allOf)) for (const item of schema.allOf) schemaIssues(item, value, path, depth + 1, out);
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(item => schemaIssues(item, value, path, depth + 1, []).length === 0))
    out.push(`${path}: 不满足 anyOf 任一分支`);
  if (Array.isArray(schema.oneOf)) {
    const hits = schema.oneOf.filter(item => schemaIssues(item, value, path, depth + 1, []).length === 0).length;
    if (hits !== 1) out.push(`${path}: oneOf 命中 ${hits} 个分支（应恰好 1 个）`);
  }

  const type = schema.type || (schema.properties ? 'object' : undefined);
  if (type && !typeMatches(type, value)) {
    out.push(`${path}: 类型应为 ${type}，实际 ${typeOf(value)}`);
    return out;
  }

  if (type === 'object') {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) out.push(`${path}.${key}: 缺少必填字段`);
    for (const [key, item] of Object.entries(value)) {
      const sub = schema.properties?.[key];
      if (sub) schemaIssues(sub, item, `${path}.${key}`, depth + 1, out);
      else if (schema.additionalProperties === false) out.push(`${path}.${key}: 不允许的字段`);
    }
    return out;
  }

  if (type === 'array') {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) out.push(`${path}: 至少 ${schema.minItems} 项`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) out.push(`${path}: 最多 ${schema.maxItems} 项`);
    if (schema.uniqueItems === true && new Set(value.map(item => JSON.stringify(item))).size !== value.length)
      out.push(`${path}: 不允许重复项`);
    value.forEach((item, index) => schemaIssues(schema.items, item, `${path}[${index}]`, depth + 1, out));
    return out;
  }

  if (type === 'integer' || type === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) out.push(`${path}: 不能小于 ${schema.minimum}（实际 ${value}）`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) out.push(`${path}: 不能大于 ${schema.maximum}（实际 ${value}）`);
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) out.push(`${path}: 必须大于 ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) out.push(`${path}: 必须小于 ${schema.exclusiveMaximum}`);
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const ratio = value / schema.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) out.push(`${path}: 必须是 ${schema.multipleOf} 的整数倍`);
    }
    return out;
  }

  if (type === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) out.push(`${path}: 至少 ${schema.minLength} 个字符`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) out.push(`${path}: 最多 ${schema.maxLength} 个字符`);
    if (typeof schema.pattern === 'string') {
      let ok = true;
      try { ok = new RegExp(schema.pattern, 'u').test(value); } catch { ok = true; }
      if (!ok) out.push(`${path}: 不符合格式 ${schema.pattern}`);
    }
  }
  return out;
}


export function conforms(schema, value, depth = 0) {
  if (depth > 32) return false;
  return schemaIssues(schema, value, '$', depth, []).length === 0;
}

const clampNumber = (schema, value) => {
  let next = value;
  if (schema.type === 'integer') next = Math.round(next);
  if (typeof schema.minimum === 'number' && next < schema.minimum) next = schema.minimum;
  if (typeof schema.maximum === 'number' && next > schema.maximum) next = schema.maximum;
  if (typeof schema.exclusiveMinimum === 'number' && next <= schema.exclusiveMinimum) next = schema.exclusiveMinimum + (schema.type === 'integer' ? 1 : 1e-6);
  if (typeof schema.exclusiveMaximum === 'number' && next >= schema.exclusiveMaximum) next = schema.exclusiveMaximum - (schema.type === 'integer' ? 1 : 1e-6);
  return next;
};


export function normalizeToSchema(schema, value, path = '$', changes = [], depth = 0) {
  if (depth > 32 || !schema || typeof schema !== 'object') return value;
  const type = schema.type || (schema.properties ? 'object' : undefined);

  if (type === 'object') {
    if (!isPlain(value)) return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const sub = schema.properties?.[key];


      out[key] = sub ? normalizeToSchema(sub, item, `${path}.${key}`, changes, depth + 1) : item;
    }
    return out;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) return value;
    let items = value.map((item, index) => normalizeToSchema(schema.items, item, `${path}[${index}]`, changes, depth + 1));
    if (typeof schema.maxItems === 'number' && items.length > schema.maxItems) {
      changes.push(`${path}: 截断 ${items.length}→${schema.maxItems} 项`);
      items = items.slice(0, schema.maxItems);
    }
    return items;
  }

  if (type === 'integer' || type === 'number') {
    let number = value;
    if (typeof number === 'string' && number.trim() !== '' && Number.isFinite(Number(number))) number = Number(number);
    if (typeof number !== 'number' || !Number.isFinite(number)) return value;
    const next = clampNumber(schema, number);
    if (next !== number) changes.push(`${path}: ${number}→${next}（限制 ${schema.minimum ?? '-∞'}~${schema.maximum ?? '+∞'}）`);
    return next;
  }

  if (type === 'string') {
    let text = value;
    if (typeof text === 'number' || typeof text === 'boolean') { text = String(text); changes.push(`${path}: 转成字符串`); }
    if (typeof text !== 'string') return value;
    if (typeof schema.maxLength === 'number' && text.length > schema.maxLength) {
      changes.push(`${path}: 截断 ${text.length}→${schema.maxLength} 字`);
      text = text.slice(0, schema.maxLength);
    }
    return text;
  }

  return value;
}


export function coerceToSchema(schema, value) {
  const changes = [];
  const normalized = normalizeToSchema(schema, value, '$', changes);
  const issues = schemaIssues(schema, normalized);
  return { value: normalized, changes, issues, ok: issues.length === 0 };
}
