import { describe, it, expect } from 'vitest';
import { z } from 'zod';

import {
  SCHEMA_DIALECT,
  ETH_ADDRESS_PATTERN,
  EthereumAddressSchema,
  ChainIdSchema,
  ApiErrorSchema,
  WarningSchema,
  zodToJsonSchema,
  zodRef,
  registerSchema,
  getSchema,
  listSchemas,
} from '../lib/api/openapi/schemas';

describe('schema constants and hand-written fragments', () => {
  it('uses the jsonSchema dialect marker', () => {
    expect(SCHEMA_DIALECT).toBe('jsonSchema');
  });

  it('ETH_ADDRESS_PATTERN accepts only 0x-prefixed 20-byte hex addresses', () => {
    const re = new RegExp(ETH_ADDRESS_PATTERN);
    expect(ETH_ADDRESS_PATTERN).toBe('^0x[a-fA-F0-9]{40}$');
    expect(re.test('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2')).toBe(true);
    expect(re.test('0x' + 'a'.repeat(40))).toBe(true);
    expect(re.test('C02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2')).toBe(false); // no 0x
    expect(re.test('0x' + 'a'.repeat(39))).toBe(false);
    expect(re.test('0x' + 'a'.repeat(41))).toBe(false);
    expect(re.test('0x' + 'g'.repeat(40))).toBe(false);
  });

  it('EthereumAddressSchema is a string matching the address pattern, with valid examples', () => {
    expect(EthereumAddressSchema.type).toBe('string');
    expect(EthereumAddressSchema.pattern).toBe(ETH_ADDRESS_PATTERN);
    expect(typeof EthereumAddressSchema.description).toBe('string');
    const examples = EthereumAddressSchema.examples as string[];
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      expect(new RegExp(ETH_ADDRESS_PATTERN).test(example)).toBe(true);
    }
  });

  it('ChainIdSchema is a positive integer with default 1 and valid examples', () => {
    expect(ChainIdSchema.type).toBe('integer');
    expect(ChainIdSchema.minimum).toBe(1);
    expect(ChainIdSchema.default).toBe(1);
    expect(typeof ChainIdSchema.description).toBe('string');
    const examples = ChainIdSchema.examples as number[];
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      expect(Number.isInteger(example)).toBe(true);
      expect(example).toBeGreaterThanOrEqual(ChainIdSchema.minimum as number);
    }
  });

  it('ApiErrorSchema requires error and documents the optional fields', () => {
    expect(ApiErrorSchema.type).toBe('object');
    expect(ApiErrorSchema.required).toEqual(['error']);
    expect(ApiErrorSchema.additionalProperties).toBe(true);
    const props = ApiErrorSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(
      ['details', 'error', 'message', 'requestId', 'suggestion'],
    );
    expect(props.error.type).toBe('string');
    expect(props.message.type).toBe('string');
    expect(props.suggestion.type).toBe('string');
    expect(props.details.type).toBeUndefined();
    expect(props.requestId.pattern).toBe('^req_[A-Za-z0-9_]+$');
    const requestIdRe = new RegExp(String(props.requestId.pattern));
    expect(requestIdRe.test('req_abc123_XYZ')).toBe(true);
    expect(requestIdRe.test('abc123')).toBe(false);
  });

  it('WarningSchema requires type and message and enumerates severities', () => {
    expect(WarningSchema.type).toBe('object');
    expect(WarningSchema.required).toEqual(['type', 'message']);
    expect(WarningSchema.additionalProperties).toBe(true);
    const props = WarningSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.type.type).toBe('string');
    expect(props.message.type).toBe('string');
    expect(props.recommendation.type).toBe('string');
    expect(props.severity.enum).toEqual(['info', 'warning', 'error', 'critical']);
  });
});

describe('zodToJsonSchema — primitives', () => {
  it('converts strings, including length/regex/format checks', () => {
    expect(zodToJsonSchema(z.string())).toEqual({ type: 'string' });

    expect(
      zodToJsonSchema(z.string().min(2).max(8).regex(/^[a-z]+$/)),
    ).toEqual({
      type: 'string',
      minLength: 2,
      maxLength: 8,
      pattern: '^[a-z]+$',
    });

    const formats: Array<[z.ZodString, string]> = [
      [z.string().email(), 'email'],
      [z.string().url(), 'uri'],
      [z.string().uuid(), 'uuid'],
      [z.string().cuid(), 'cuid'],
    ];
    for (const [schema, format] of formats) {
      expect(zodToJsonSchema(schema)).toEqual({ type: 'string', format });
    }
  });

  it('converts numbers with inclusive/exclusive bounds, int and multipleOf', () => {
    expect(zodToJsonSchema(z.number())).toEqual({ type: 'number' });

    expect(zodToJsonSchema(z.number().int().min(1).max(10).multipleOf(2))).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 10,
      multipleOf: 2,
    } as Record<string, unknown>);

    expect(zodToJsonSchema(z.number().gt(0).lt(5))).toEqual({
      type: 'number',
      exclusiveMinimum: 0,
      exclusiveMaximum: 5,
    });

    expect(zodToJsonSchema(z.number().gte(0).lte(1))).toEqual({
      type: 'number',
      minimum: 0,
      maximum: 1,
    });
  });

  it('converts booleans, null, literals and dates', () => {
    expect(zodToJsonSchema(z.boolean())).toEqual({ type: 'boolean' });
    expect(zodToJsonSchema(z.null())).toEqual({ type: 'null' });
    expect(zodToJsonSchema(z.literal(42))).toEqual({ const: 42 });
    expect(zodToJsonSchema(z.date())).toEqual({ type: 'string', format: 'date-time' });
  });

  it('models bigint as a decimal string with an explicit note', () => {
    const out = zodToJsonSchema(z.bigint());
    expect(out.type).toBe('string');
    expect(out.pattern).toBe('^-?[0-9]+$');
    expect(String(out.description)).toContain('bigint');
    const re = new RegExp(String(out.pattern));
    expect(re.test('12345678901234567890')).toBe(true);
    expect(re.test('-42')).toBe(true);
    expect(re.test('1.5')).toBe(false);
  });

  it('maps any/unknown to an empty schema', () => {
    expect(zodToJsonSchema(z.any())).toEqual({});
    expect(zodToJsonSchema(z.unknown())).toEqual({});
  });

  it('converts enums (z.enum and string native enum) to string enums', () => {
    expect(zodToJsonSchema(z.enum(['a', 'b']))).toEqual({
      type: 'string',
      enum: ['a', 'b'],
    });

    const Color = { Red: 'red', Blue: 'blue' } as const;
    expect(zodToJsonSchema(z.nativeEnum(Color))).toEqual({
      type: 'string',
      enum: ['red', 'blue'],
    });
  });
});

describe('zodToJsonSchema — containers', () => {
  it('converts arrays with optional min/max length', () => {
    expect(zodToJsonSchema(z.array(z.string()))).toEqual({
      type: 'array',
      items: { type: 'string' },
    });
    expect(zodToJsonSchema(z.array(z.string()).min(1).max(3))).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 3,
    });
  });

  it('converts objects: required/optional/default/nullable properties and additionalProperties', () => {
    const schema = z.object({
      a: z.string(),
      b: z.number().optional(),
      c: z.string().default('d'),
      d: z.number().nullable(),
    });

    expect(zodToJsonSchema(schema)).toEqual({
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'number' },
        c: { type: 'string', default: 'd' },
        d: { type: 'number', nullable: true },
      },
      required: ['a', 'd'],
      additionalProperties: false,
    });

    expect(zodToJsonSchema(z.object({ a: z.string() }).passthrough())).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
      additionalProperties: true,
    });

    expect(zodToJsonSchema(z.object({ a: z.string() }).strict())).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
      additionalProperties: false,
    });
  });

  it('omits required when every property is optional or has a default', () => {
    const out = zodToJsonSchema(
      z.object({ a: z.string().optional(), b: z.number().default(1) }),
    );
    expect(out.required).toBeUndefined();
    expect(out.additionalProperties).toBe(false);
    expect(out.properties).toEqual({
      a: { type: 'string' },
      b: { type: 'number', default: 1 },
    });
  });

  it('converts records, tuples, unions, discriminated unions and intersections', () => {
    expect(zodToJsonSchema(z.record(z.number()))).toEqual({
      type: 'object',
      additionalProperties: { type: 'number' },
    });

    expect(zodToJsonSchema(z.tuple([z.string(), z.number()]))).toEqual({
      type: 'array',
      items: [{ type: 'string' }, { type: 'number' }],
      minItems: 2,
      maxItems: 2,
    });

    expect(zodToJsonSchema(z.union([z.string(), z.number()]))).toEqual({
      oneOf: [{ type: 'string' }, { type: 'number' }],
    });

    expect(
      zodToJsonSchema(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('a'), n: z.number() }),
          z.object({ kind: z.literal('b') }),
        ]),
      ),
    ).toEqual({
      oneOf: [
        {
          type: 'object',
          properties: { kind: { const: 'a' }, n: { type: 'number' } },
          required: ['kind', 'n'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { kind: { const: 'b' } },
          required: ['kind'],
          additionalProperties: false,
        },
      ],
    });

    expect(
      zodToJsonSchema(
        z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
      ),
    ).toEqual({
      allOf: [
        {
          type: 'object',
          properties: { a: { type: 'string' } },
          required: ['a'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { b: { type: 'number' } },
          required: ['b'],
          additionalProperties: false,
        },
      ],
    });
  });

  it('converts lazy and effects (transform/refine) wrappers through to their inner schema', () => {
    expect(zodToJsonSchema(z.lazy(() => z.string()))).toEqual({ type: 'string' });
    expect(zodToJsonSchema(z.string().transform((s) => s.length))).toEqual({
      type: 'string',
    });
    expect(zodToJsonSchema(z.string().refine((s) => s.length > 0))).toEqual({
      type: 'string',
    });
  });
});

describe('zodToJsonSchema — wrappers, defaults and descriptions', () => {
  it('unwraps optional and sets nullable: true for nullable', () => {
    expect(zodToJsonSchema(z.string().optional())).toEqual({ type: 'string' });
    expect(zodToJsonSchema(z.string().nullable())).toEqual({
      type: 'string',
      nullable: true,
    });
    expect(zodToJsonSchema(z.string().nullable().optional())).toEqual({
      type: 'string',
      nullable: true,
    });
  });

  it('captures default values from ZodDefault', () => {
    expect(zodToJsonSchema(z.number().default(7))).toEqual({
      type: 'number',
      default: 7,
    });
    expect(zodToJsonSchema(z.string().default('x'))).toEqual({
      type: 'string',
      default: 'x',
    });
    // Default wrapping an optional: convertCore falls through to innerType.
    expect(zodToJsonSchema(z.string().optional().default('x'))).toEqual({
      type: 'string',
      default: 'x',
    });
  });

  it('unwraps ZodCatch to the inner schema', () => {
    expect(zodToJsonSchema(z.string().catch('fallback'))).toMatchObject({
      type: 'string',
    });
    expect(zodToJsonSchema(z.number().catch(0))).toMatchObject({ type: 'number' });
  });

  it('carries descriptions from the schema and optional/nullable wrappers', () => {
    expect(zodToJsonSchema(z.string().describe('A label'))).toEqual({
      type: 'string',
      description: 'A label',
    });
    expect(zodToJsonSchema(z.string().describe('inner').optional().describe('outer'))).toEqual({
      type: 'string',
      description: 'outer inner',
    });
    expect(zodToJsonSchema(z.string().nullable().describe('maybe a string'))).toEqual({
      type: 'string',
      nullable: true,
      description: 'maybe a string',
    });
    expect(zodToJsonSchema(z.string().optional().describe('optional label'))).toEqual({
      type: 'string',
      description: 'optional label',
    });
  });
});

describe('zodToJsonSchema — unsupported node types', () => {
  it('throws a helpful error naming the unsupported zod node type', () => {
    const cases: Array<[string, z.ZodTypeAny]> = [
      ['ZodNaN', z.nan()],
      ['ZodUndefined', z.undefined()],
      ['ZodNever', z.never()],
      ['ZodMap', z.map(z.string(), z.number())],
      ['ZodSet', z.set(z.string())],
      ['ZodFunction', z.function() as unknown as z.ZodTypeAny],
      ['ZodPromise', z.promise(z.string())],
      ['ZodSymbol', z.symbol()],
      ['ZodVoid', z.void()],
      ['ZodBranded', z.string().brand<'Branded'>()],
    ];

    for (const [typeName, schema] of cases) {
      expect(() => zodToJsonSchema(schema)).toThrow(
        `zodToJsonSchema: unsupported zod node type "${typeName}"`,
      );
    }
  });

  it('reports the exact converter error text including the extension hint', () => {
    expect(() => zodToJsonSchema(z.nan())).toThrow(
      /unsupported zod node type "ZodNaN" — extend the converter/,
    );
  });
});

describe('zodRef and schema registry', () => {
  it('zodRef converts, registers and returns a $ref pointer', () => {
    const ref = zodRef('CoveragePing', z.object({ ping: z.literal('pong') }));

    expect(ref).toEqual({ $ref: '#/components/schemas/CoveragePing' });
    expect(getSchema('CoveragePing')).toEqual({
      type: 'object',
      properties: { ping: { const: 'pong' } },
      required: ['ping'],
      additionalProperties: false,
    });
    expect(listSchemas().CoveragePing).toEqual(getSchema('CoveragePing'));
  });

  it('registerSchema overwrites existing entries and listSchemas returns a snapshot', () => {
    registerSchema('CoverageManual', { type: 'string', description: 'v1' });
    expect(getSchema('CoverageManual')).toEqual({
      type: 'string',
      description: 'v1',
    });

    registerSchema('CoverageManual', { type: 'number' });
    expect(getSchema('CoverageManual')).toEqual({ type: 'number' });

    const snapshot = listSchemas();
    expect(snapshot.CoverageManual).toEqual({ type: 'number' });

    registerSchema('CoverageAfterSnapshot', { type: 'boolean' });
    expect(snapshot.CoverageAfterSnapshot).toBeUndefined();
    expect(getSchema('CoverageAfterSnapshot')).toEqual({ type: 'boolean' });
    expect(listSchemas().CoverageAfterSnapshot).toEqual({ type: 'boolean' });
  });

  it('returns undefined for an unregistered schema name', () => {
    expect(getSchema('CoverageDefinitelyMissing')).toBeUndefined();
  });
});
