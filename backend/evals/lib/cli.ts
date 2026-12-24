export interface CliParseSpec {
  booleans: readonly string[];
  values: readonly string[];
}

export interface ParsedCli {
  flags: Map<string, string[] | true>;
  positionals: string[];
  errors: string[];
}

/**
 * Minimal dependency-free `--flag value` / `--flag=value` parser shared by the
 * eval CLIs. Rejects unknown flags and missing values instead of guessing.
 */
export function parseCliArgs(argv: string[], spec: CliParseSpec): ParsedCli {
  const booleans = new Set(spec.booleans);
  const values = new Set(spec.values);
  const flags = new Map<string, string[] | true>();
  const positionals: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === '-h') {
      flags.set('help', true);
      continue;
    }
    if (!raw.startsWith('--')) {
      positionals.push(raw);
      continue;
    }
    const eq = raw.indexOf('=');
    const name = (eq >= 0 ? raw.slice(2, eq) : raw.slice(2)).trim();
    const inlineValue = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (!name) {
      errors.push(`invalid argument "${raw}"`);
      continue;
    }
    if (booleans.has(name)) {
      if (inlineValue !== undefined) {
        errors.push(`--${name} does not take a value`);
        continue;
      }
      flags.set(name, true);
      continue;
    }
    if (values.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          errors.push(`--${name} requires a value`);
          continue;
        }
        value = next;
        i += 1;
      }
      const existing = flags.get(name);
      if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        flags.set(name, [value]);
      }
      continue;
    }
    errors.push(`unknown flag --${name}`);
  }

  return { flags, positionals, errors };
}

export function cliGetAll(parsed: ParsedCli, name: string): string[] {
  const value = parsed.flags.get(name);
  return Array.isArray(value) ? value : [];
}

export function cliGetOne(parsed: ParsedCli, name: string): string | undefined {
  const value = parsed.flags.get(name);
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value[value.length - 1];
}

export function cliGetBool(parsed: ParsedCli, name: string): boolean {
  return parsed.flags.get(name) === true;
}

export function splitCommaTokens(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    for (const part of value.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

const INTEGER_FLAG_RE = /^-?\d+$/;

export function parseIntFlag(
  parsed: ParsedCli,
  name: string,
  options: { fallback: number; min: number; max: number }
): { value: number; error?: string } {
  const raw = cliGetOne(parsed, name);
  if (raw === undefined) return { value: options.fallback };
  if (!INTEGER_FLAG_RE.test(raw.trim())) {
    return {
      value: options.fallback,
      error: `--${name} must be an integer (got "${raw}")`,
    };
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < options.min || value > options.max) {
    return {
      value: options.fallback,
      error: `--${name} must be between ${options.min} and ${options.max} (got "${raw}")`,
    };
  }
  return { value };
}
