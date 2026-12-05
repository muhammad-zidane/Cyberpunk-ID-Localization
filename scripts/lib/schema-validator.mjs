/**
 * Pure Node.js fail-closed JSON Schema Draft 2020-12 subset validator.
 *
 * Explicitly Supported Keywords:
 *   $schema, $id, title, description, type, enum, const, required,
 *   properties, additionalProperties, items, minItems, maxItems,
 *   minLength, maxLength, pattern, minimum, maximum, minProperties,
 *   oneOf, anyOf, $defs, $ref (local "#/$defs/<name>" only)
 *
 * Unsupported keywords (e.g. if/then/else, allOf, not, dependentRequired,
 * patternProperties, format, external $ref) throw an explicit error instead
 * of being silently ignored.
 */

export const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  '$schema',
  '$id',
  'title',
  'description',
  'type',
  'enum',
  'const',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'minProperties',
  'oneOf',
  'anyOf',
  '$defs',
  '$ref',
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function resolveLocalRef(refStr, rootSchema, ptr) {
  if (typeof refStr !== 'string' || !refStr.startsWith('#/$defs/')) {
    throw new Error(`Unsupported or non-local $ref "${refStr}" at ${ptr} (only #/$defs/<name> is supported)`);
  }
  const defName = refStr.slice('#/$defs/'.length);
  if (!defName || defName.includes('/') || !isPlainObject(rootSchema?.$defs?.[defName])) {
    throw new Error(`Unresolved local $ref "${refStr}" at ${ptr}`);
  }
  return rootSchema.$defs[defName];
}

/**
 * Recursively asserts that a schema uses ONLY explicitly supported Draft 2020-12 keywords.
 * Throws immediately on any unsupported keyword or unresolvable $ref.
 */
export function assertSchemaSupported(schema, rootSchema = schema, ptr = '#') {
  if (!isPlainObject(schema)) {
    throw new Error(`Schema node at ${ptr} must be a plain object`);
  }

  for (const kw of Object.keys(schema)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(kw)) {
      throw new Error(`Unsupported JSON Schema keyword "${kw}" at ${ptr}`);
    }
  }

  if (schema.$ref !== undefined) {
    resolveLocalRef(schema.$ref, rootSchema, ptr);
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      throw new Error(`"properties" at ${ptr} must be an object`);
    }
    for (const [propName, sub] of Object.entries(schema.properties)) {
      assertSchemaSupported(sub, rootSchema, `${ptr}.properties.${propName}`);
    }
  }

  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    assertSchemaSupported(schema.additionalProperties, rootSchema, `${ptr}.additionalProperties`);
  }

  if (schema.items !== undefined) {
    assertSchemaSupported(schema.items, rootSchema, `${ptr}.items`);
  }

  if (schema.oneOf !== undefined) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) {
      throw new Error(`"oneOf" at ${ptr} must be a non-empty array`);
    }
    schema.oneOf.forEach((sub, idx) => assertSchemaSupported(sub, rootSchema, `${ptr}.oneOf[${idx}]`));
  }

  if (schema.anyOf !== undefined) {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      throw new Error(`"anyOf" at ${ptr} must be a non-empty array`);
    }
    schema.anyOf.forEach((sub, idx) => assertSchemaSupported(sub, rootSchema, `${ptr}.anyOf[${idx}]`));
  }

  if (schema.$defs !== undefined) {
    if (!isPlainObject(schema.$defs)) {
      throw new Error(`"$defs" at ${ptr} must be an object`);
    }
    for (const [defName, sub] of Object.entries(schema.$defs)) {
      assertSchemaSupported(sub, rootSchema, `${ptr}.$defs.${defName}`);
    }
  }
}

function matchesSingleType(typeName, value) {
  switch (typeName) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      throw new Error(`Unsupported JSON Schema type "${typeName}"`);
  }
}

function validateNode(schema, value, rootSchema, instancePath, errors, activeRefs) {
  if (schema.$ref !== undefined) {
    const refKey = `${instancePath}::${schema.$ref}`;
    if (activeRefs.has(refKey)) {
      throw new Error(`Cyclic $ref detected at ${refKey}`);
    }
    const target = resolveLocalRef(schema.$ref, rootSchema, instancePath);
    activeRefs.add(refKey);
    validateNode(target, value, rootSchema, instancePath, errors, activeRefs);
    activeRefs.delete(refKey);
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((t) => matchesSingleType(t, value))) {
      errors.push(`${instancePath}: expected type ${allowedTypes.join('|')}`);
      return;
    }
  }

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${instancePath}: expected const ${JSON.stringify(schema.const)}`);
  }

  if (schema.enum !== undefined && !schema.enum.some((item) => deepEqual(value, item))) {
    errors.push(`${instancePath}: value not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${instancePath}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${instancePath}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${instancePath}: does not match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${instancePath}: value ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${instancePath}: value ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${instancePath}: items ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${instancePath}: items ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        validateNode(schema.items, value[i], rootSchema, `${instancePath}[${i}]`, errors, activeRefs);
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      errors.push(`${instancePath}: properties ${keys.length} < minProperties ${schema.minProperties}`);
    }
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req)) {
          errors.push(`${instancePath}: missing required property "${req}"`);
        }
      }
    }
    const props = schema.properties ?? {};
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validateNode(props[key], value[key], rootSchema, `${instancePath}.${key}`, errors, activeRefs);
      } else if (schema.additionalProperties === false) {
        errors.push(`${instancePath}: unexpected additional property "${key}"`);
      } else if (isPlainObject(schema.additionalProperties)) {
        validateNode(
          schema.additionalProperties,
          value[key],
          rootSchema,
          `${instancePath}.${key}`,
          errors,
          activeRefs
        );
      }
    }
  }

  if (schema.oneOf !== undefined) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      const branchErrors = [];
      validateNode(branch, value, rootSchema, instancePath, branchErrors, activeRefs);
      if (branchErrors.length === 0) matches++;
    }
    if (matches !== 1) {
      errors.push(`${instancePath}: expected exactly 1 oneOf branch match, got ${matches}`);
    }
  }

  if (schema.anyOf !== undefined) {
    let matches = 0;
    for (const branch of schema.anyOf) {
      const branchErrors = [];
      validateNode(branch, value, rootSchema, instancePath, branchErrors, activeRefs);
      if (branchErrors.length === 0) matches++;
    }
    if (matches === 0) {
      errors.push(`${instancePath}: expected at least 1 anyOf branch match`);
    }
  }
}

const VALIDATED_SCHEMA_CACHE = new WeakSet();

/**
 * Validates a value against a JSON Schema using the supported Draft 2020-12 subset.
 */
export function validateAgainstSchema(schema, value) {
  if (!VALIDATED_SCHEMA_CACHE.has(schema)) {
    assertSchemaSupported(schema, schema, '#');
    VALIDATED_SCHEMA_CACHE.add(schema);
  }
  const errors = [];
  validateNode(schema, value, schema, '$', errors, new Set());
  return {
    passed: errors.length === 0,
    errors,
  };
}
