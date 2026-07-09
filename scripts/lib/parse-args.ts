/** True when --confirm passed or BETA_CONFIRM=1|true|yes (Windows-friendly). */
export function isConfirmed(argv: string[] = process.argv.slice(2)): boolean {
  if (argv.includes('--confirm')) return true;
  const env = String(process.env.BETA_CONFIRM || '').trim().toLowerCase();
  return env === '1' || env === 'true' || env === 'yes';
}

/** True when --confirm passed or PROD_CONFIRM=1|true|yes (Windows-friendly). */
export function isProdConfirmed(argv: string[] = process.argv.slice(2)): boolean {
  if (argv.includes('--confirm')) return true;
  const env = String(process.env.PROD_CONFIRM || '').trim().toLowerCase();
  return env === '1' || env === 'true' || env === 'yes';
}

export function flag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

export function argValue(argv: string[], prefix: string, fallback: string): string {
  return argv.find((a) => a.startsWith(`${prefix}=`))?.split('=').slice(1).join('=') || fallback;
}
