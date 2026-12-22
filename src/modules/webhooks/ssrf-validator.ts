import { BadRequestException } from '@nestjs/common';
import dns from 'node:dns/promises';
import net from 'node:net';

export interface SsrfValidationOptions {
  requireHttps?: boolean;
  allowLocalhostForTests?: boolean;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(normalized.slice(7));
  }

  if (net.isIPv4(normalized)) {
    const n = ipv4ToInt(normalized);
    const ranges: Array<[number, number]> = [
      [ipv4ToInt('0.0.0.0'), ipv4ToInt('0.255.255.255')],       // "This" network
      [ipv4ToInt('10.0.0.0'), ipv4ToInt('10.255.255.255')],     // RFC1918
      [ipv4ToInt('100.64.0.0'), ipv4ToInt('100.127.255.255')],  // CGNAT
      [ipv4ToInt('127.0.0.0'), ipv4ToInt('127.255.255.255')],   // Loopback
      [ipv4ToInt('169.254.0.0'), ipv4ToInt('169.254.255.255')], // Link-local / Cloud metadata
      [ipv4ToInt('172.16.0.0'), ipv4ToInt('172.31.255.255')],   // RFC1918
      [ipv4ToInt('192.168.0.0'), ipv4ToInt('192.168.255.255')], // RFC1918
      [ipv4ToInt('224.0.0.0'), ipv4ToInt('255.255.255.255')],   // Multicast & reserved
    ];
    return ranges.some(([start, end]) => n >= start && n <= end);
  }

  if (net.isIPv6(normalized)) {
    if (
      normalized === '::' ||
      normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb') ||
      normalized.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }

  return true;
}

export async function validateWebhookUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BadRequestException('Invalid webhook URL');
  }

  if (parsed.username || parsed.password) {
    throw new BadRequestException('Webhook URL must not contain credentials');
  }

  if (options.requireHttps) {
    if (parsed.protocol !== 'https:') {
      throw new BadRequestException('Webhook URL must use https:// in production');
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BadRequestException('Webhook URL must use http:// or https://');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new BadRequestException('Webhook URL hostname is required');
  }

  if (options.allowLocalhostForTests && (hostname === '127.0.0.1' || hostname === 'localhost')) {
    return parsed;
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new BadRequestException('Webhook URL hostname is not allowed');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new BadRequestException('Webhook URL cannot target private or reserved IP addresses');
    }
    return parsed;
  }

  const lookupFn =
    options.dnsLookup ??
    ((host: string) => dns.lookup(host, { all: true }));

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(hostname);
  } catch {
    throw new BadRequestException('Webhook URL hostname could not be resolved');
  }

  if (!addresses || addresses.length === 0) {
    throw new BadRequestException('Webhook URL hostname resolved to no addresses');
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new BadRequestException('Webhook URL resolved to a private or reserved IP address');
    }
  }

  return parsed;
}
